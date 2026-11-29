/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { mkdir } from "node:fs/promises";
import path from "node:path";
import { setInterval, clearInterval } from "node:timers";
import { createHash } from "node:crypto";
import { type MatrixClient, SimpleFsStorageProvider, RustSdkCryptoStorageProvider } from "matrix-bot-sdk";
import type { AgentStore, Agent } from "./store.ts";
import { FirecrackerMachine } from "./FirecrackerMachine.ts";
import { ConversationUsage } from "./conversationUsage.ts";
import { finalPiAnswer, PiConversation } from "./pi.ts";
import { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { RoomSharing } from "./RoomSharing.ts";
import type { SharedMessage } from "./roomSharingTypes.ts";

/** Settings kept exclusively in the trusted service. */
export interface AgentConfig {
    homeserver: string;
    serverName: string;
    adminToken: string;
    stateDir: string;
    model: string;
}

/** Provision and run the private Matrix device and Pi conversation of each agent. */
export class AgentManager {
    private readonly provisioning = new Map<string, Promise<void>>();
    private readonly running = new Map<string, Promise<MatrixClient>>();
    private readonly conversations = new Map<string, PiConversation>();
    private readonly executing = new Map<string, string>();
    private readonly openConversation = new Map<string, () => Promise<PiConversation>>();
    private readonly sharing = new Map<string, RoomSharing>();
    private readonly draining = new Map<string, Promise<void>>();
    private closing = false;

    private readonly config: AgentConfig;
    public readonly store: AgentStore;
    private readonly retry: ReturnType<typeof setInterval>;

    public constructor(config: AgentConfig, store: AgentStore) {
        this.config = config;
        this.store = store;
        this.retry = setInterval(() => {
            for (const [id, work] of this.running) {
                void work
                    .then(async (bot) => {
                        await Promise.all([this.drain(this.store.get(id)!, bot), this.sharing.get(id)?.tick()]);
                    })
                    .catch(() => undefined);
            }
        }, 5000);
        this.retry.unref();
    }

    public async matrixRequest(
        path: string,
        token: string,
        method: "GET" | "POST" | "PUT",
        body?: unknown,
    ): Promise<unknown> {
        const options: RequestInit = {
            method,
            headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
            signal: AbortSignal.timeout(20_000),
        };
        if (method !== "GET" && body !== undefined) options.body = JSON.stringify(body);
        const response = await fetch(`${this.config.homeserver}${path}`, options);
        if (!response.ok) throw new Error(`matrix_${response.status}`);
        return response.json();
    }

    private prepareMachine(id: string, machine: FirecrackerMachine): Promise<void> {
        let work = this.provisioning.get(id);
        if (!work) {
            work = machine
                .ensure()
                .then(() => this.store.confirmMachine(id))
                .finally(() => this.provisioning.delete(id));
            this.provisioning.set(id, work);
        }
        return work;
    }

    public async ensure(agent: Agent): Promise<MatrixClient> {
        const bot = await this.device(agent, false);
        // A recovery-only device may already be serving the outbox without a machine receipt.
        const machine = this.machine(agent);
        if (machine && !this.store.machineProvisioned(agent.id)) {
            try {
                await this.prepareMachine(agent.id, machine);
                this.store.status(agent.id, "ready");
            } catch (error) {
                this.store.status(agent.id, "failed");
                throw error;
            }
        }
        return bot;
    }

    /** Resume an existing Matrix device without provisioning a machine to drain its outbox. */
    public recover(agent: Agent): Promise<MatrixClient> {
        return this.device(agent, !!agent.room_id && this.store.hasDeviceWork(agent.id));
    }

    private device(agent: Agent, recoveryOnly: boolean): Promise<MatrixClient> {
        const existing = this.running.get(agent.id);
        if (existing) return existing;
        const work = this.start(agent, recoveryOnly).catch((error: unknown) => {
            this.running.delete(agent.id);
            this.store.status(agent.id, "failed");
            throw error;
        });
        this.running.set(agent.id, work);
        return work;
    }

    protected machine(agent: Agent): FirecrackerMachine | undefined {
        const socket = process.env.FIRECRACKER_LAB_SOCKET ?? process.env.CLAWDIA_FIRECRACKER_SOCKET;
        return socket ? new FirecrackerMachine(socket, agent.id) : undefined;
    }

    protected createClient(token: string, folder: string): AgentMatrixClient {
        return new AgentMatrixClient(
            this.config.homeserver,
            token,
            new SimpleFsStorageProvider(path.join(folder, "matrix.json")),
            new RustSdkCryptoStorageProvider(
                path.join(folder, "crypto"),
                0 /* StoreType.Sqlite is an erased const enum in the native SDK. */,
            ),
        );
    }

    private async start(agent: Agent, recoveryOnly: boolean): Promise<MatrixClient> {
        this.store.status(agent.id, "preparing");
        const localpart = `clawdia_${agent.id.replaceAll("-", "")}`;
        const botId = `@${localpart}:${this.config.serverName}`;
        const folder = path.join(this.config.stateDir, agent.id);
        await mkdir(folder, { recursive: true, mode: 0o700 });
        // A stable device and password make recovery of a partially provisioned user possible.
        if (!agent.bot_token) {
            await this.matrixRequest(
                `/_synapse/admin/v2/users/${encodeURIComponent(botId)}`,
                this.config.adminToken,
                "PUT",
                {
                    password: agent.password,
                    displayname: agent.name,
                    admin: false,
                },
            );
            const login = (await this.matrixRequest("/_matrix/client/v3/login", "", "POST", {
                type: "m.login.password",
                identifier: { type: "m.id.user", user: botId },
                password: agent.password,
                device_id: `CLAWDIA_${agent.id}`,
            })) as { access_token: string };
            this.store.token(agent.id, login.access_token);
            agent = this.store.get(agent.id)!;
        }
        const bot = this.createClient(agent.bot_token!, folder);
        try {
            if (!agent.room_id) {
                const alias = `#${localpart}:${this.config.serverName}`;
                let roomId: string;
                try {
                    roomId = await bot.resolveRoom(alias);
                } catch (error) {
                    if ((error as { errcode?: string }).errcode !== "M_NOT_FOUND") throw error;
                    roomId = await bot.createRoom({
                        room_alias_name: localpart,
                        name: agent.name,
                        preset: "private_chat",
                        visibility: "private",
                        invite: [agent.owner],
                        is_direct: true,
                        power_level_content_override: { invite: 100, kick: 100, ban: 100, state_default: 100 },
                        initial_state: [
                            {
                                type: "m.room.encryption",
                                state_key: "",
                                content: { algorithm: "m.megolm.v1.aes-sha2" },
                            },
                        ],
                    });
                }
                this.store.room(agent.id, roomId);
                agent = this.store.get(agent.id)!;
            }
            const file = path.join(folder, "pi.sqlite");
            for (const message of this.store.interruptedMessages(agent.id)) {
                const answer = finalPiAnswer(file, message.event_id, message.body);
                if (answer !== undefined) this.store.answer(message.event_id, answer);
            }
            const machine = this.machine(agent);
            if (machine && !recoveryOnly && !this.store.machineProvisioned(agent.id))
                await this.prepareMachine(agent.id, machine);
            this.openConversation.set(agent.id, async () => {
                return PiConversation.open(
                    file,
                    agent.name,
                    agent.description,
                    this.config.model,
                    machine
                        ? {
                              machine,
                              prepare: async () => {
                                  await this.prepareMachine(agent.id, machine);
                                  this.store.status(agent.id, "ready");
                              },
                              record: (id, file) => {
                                  const event = this.executing.get(agent.id);
                                  if (!event) throw new Error("artifact_without_turn");
                                  this.store.artifact(agent.id, id, event, file);
                              },
                          }
                        : undefined,
                    undefined,
                    undefined,
                    new ConversationUsage(this.store.database, agent.id),
                );
            });
            const sharing = new RoomSharing(agent, bot, this.store, this.config);
            this.sharing.set(agent.id, sharing);
            bot.beforeSync = (batch) => sharing.beforeSync(batch);
            bot.afterSync = (batch) => {
                sharing.afterSync(batch);
                void sharing.tick();
            };
            bot.on("room.decrypted_event", (roomId: string, event: SharedMessage) => {
                if (this.closing) return;
                sharing.receive(roomId, event);
                void sharing.tick();
            });
            // Admission is synchronous, so a persisted sync cursor cannot overtake the inbox insert.
            bot.on(
                "room.message",
                (
                    roomId: string,
                    event: { event_id: string; sender: string; content: { msgtype: string; body: string } },
                ) => {
                    if (
                        this.closing ||
                        roomId !== agent.room_id ||
                        event.sender !== agent.owner ||
                        event.content.msgtype !== "m.text" ||
                        event.content.body?.startsWith("!clawdia")
                    )
                        return;
                    if (typeof event.content.body !== "string" || event.content.body.length > 20_000) return;
                    this.store.admit(agent, event.event_id, event.content.body);
                    void this.drain(agent, bot);
                },
            );
            await bot.start();
            if (!machine || this.store.machineProvisioned(agent.id)) this.store.status(agent.id, "ready");
            void this.drain(agent, bot);
            return bot;
        } catch (error) {
            bot.stop();
            await this.sharing.get(agent.id)?.close();
            this.sharing.delete(agent.id);
            await this.conversations.get(agent.id)?.close();
            this.conversations.delete(agent.id);
            throw error;
        }
    }

    /** Drain a single device once; startup, sync and timer share the same single-flight claim. */
    public drain(agent: Agent, bot: MatrixClient): Promise<void> {
        if (this.closing) return Promise.resolve();
        const active = this.draining.get(agent.id);
        if (active) return active;
        const work = this.processMessages(agent, bot).finally(() => this.draining.delete(agent.id));
        this.draining.set(agent.id, work);
        return work;
    }

    private async processMessages(agent: Agent, bot: MatrixClient): Promise<void> {
        try {
            for (const message of this.store.pending(agent.id)) {
                if (this.closing) break;
                const members = await bot.getJoinedRoomMembers(agent.room_id!);
                if (
                    !members.includes(agent.owner) ||
                    members.some(
                        (member) =>
                            member !== agent.owner &&
                            member !== `@clawdia_${agent.id.replaceAll("-", "")}:${this.config.serverName}`,
                    )
                )
                    break;
                let answer = message.answer;
                if (answer === null) {
                    let conversation = this.conversations.get(agent.id);
                    if (!conversation) {
                        conversation = await this.openConversation.get(agent.id)!();
                    }
                    this.conversations.set(agent.id, conversation);
                    if (this.closing) {
                        await conversation.close();
                        this.conversations.delete(agent.id);
                        return;
                    }
                    if (!this.store.beginExecution(message.event_id)) continue;
                    this.executing.set(agent.id, message.event_id);
                    try {
                        answer = await conversation.reply(message.event_id, message.body);
                    } catch (error) {
                        if (
                            !(error instanceof Error) ||
                            !["model_turn_failed", "model_answer_empty"].includes(error.message)
                        )
                            throw error;
                        answer = "Agent response failed. Please send your message again to try another turn.";
                    } finally {
                        this.executing.delete(agent.id);
                    }
                    this.store.answer(message.event_id, answer);
                }
                if (this.closing) break;
                const audience = await bot.getJoinedRoomMembers(agent.room_id!);
                if (!audience.includes(agent.owner) || audience.some((member) => !members.includes(member))) break;
                for (const artifact of this.store.pendingArtifacts(agent.id, message.event_id)) {
                    let media = artifact.media_json;
                    if (!media) {
                        const encryptedFile = await bot.crypto.encryptMedia(Buffer.from(artifact.content));
                        if (!this.store.beginArtifact(agent.id, artifact.id, message.event_id)) return;
                        const url = await bot.uploadContent(encryptedFile.buffer, "application/octet-stream");
                        media = JSON.stringify({ ...encryptedFile.file, url });
                        this.store.artifactMedia(agent.id, artifact.id, media);
                    }
                    // Recheck the audience immediately before each artifact publication too.
                    const viewers = await bot.getJoinedRoomMembers(agent.room_id!);
                    if (!viewers.includes(agent.owner) || viewers.some((member) => !members.includes(member))) return;
                    const fileEvent = await bot.crypto.encryptRoomEvent(agent.room_id!, "m.room.message", {
                        "msgtype": "m.file",
                        "body": path.posix.basename(artifact.path),
                        "file": JSON.parse(media),
                        "info": { mimetype: "text/plain", size: Buffer.byteLength(artifact.content) },
                        "m.relates_to": { "m.in_reply_to": { event_id: message.event_id } },
                    });
                    const fileTxn = createHash("sha256").update(`${agent.id}:${artifact.id}`).digest("hex");
                    if (!this.store.beginArtifact(agent.id, artifact.id, message.event_id)) return;
                    await bot.doRequest(
                        "PUT",
                        `/_matrix/client/v3/rooms/${encodeURIComponent(agent.room_id!)}/send/m.room.encrypted/${fileTxn}`,
                        null,
                        fileEvent,
                    );
                    this.store.artifactDelivered(agent.id, artifact.id);
                }
                const transaction = createHash("sha256").update(message.event_id).digest("hex");
                const encrypted = await bot.crypto.encryptRoomEvent(agent.room_id!, "m.room.message", {
                    "msgtype": "m.text",
                    "body": answer,
                    "m.relates_to": { "m.in_reply_to": { event_id: message.event_id } },
                });
                if (!this.store.beginDelivery(message.event_id)) return;
                await bot.doRequest(
                    "PUT",
                    `/_matrix/client/v3/rooms/${encodeURIComponent(agent.room_id!)}/send/m.room.encrypted/${transaction}`,
                    null,
                    encrypted,
                );
                this.store.delivered(message.event_id);
            }
        } catch {
            // The durable fence decides eligibility; never log the request, event ID or provider error.
            console.error("Agent turn interrupted");
        }
    }

    public async close(): Promise<void> {
        this.closing = true;
        clearInterval(this.retry);
        for (const work of this.running.values()) {
            const bot = await work.catch(() => undefined);
            bot?.stop();
        }
        await Promise.all([...this.sharing.values()].map((sharing) => sharing.close()));
        await Promise.all([...this.conversations.values()].map((conversation) => conversation.close()));
        await Promise.all(this.draining.values());
    }
}
