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
import { PiConversation } from "./pi.ts";
import { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { RoomSharing } from "./RoomSharing.ts";
import type { SharedMessage } from "./roomSharingTypes.ts";
import {
    isDecisionEdit,
    looksLikeDecision,
    DelegationCommands,
    noticeBody,
    noticeTransaction,
    sendApprovalNotices,
} from "./DelegationCommands.ts";
import type { ResolvedFactory } from "./factoryTypes.ts";

/** Settings kept exclusively in the trusted service. */
export interface AgentConfig {
    homeserver: string;
    serverName: string;
    adminToken: string;
    stateDir: string;
    model: string;
    /** Present only while delegation is on: each orchestrator agent id and the factory loaded for it at startup. */
    delegation?: ReadonlyMap<string, ResolvedFactory>;
}

/** Provision and run the private Matrix device and Pi conversation of each agent. */
export class AgentManager {
    private readonly running = new Map<string, Promise<MatrixClient>>();
    private readonly conversations = new Map<string, PiConversation>();
    private readonly sharing = new Map<string, RoomSharing>();
    private readonly draining = new Map<string, Promise<void>>();
    private readonly notifying = new Map<string, Promise<void>>();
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

    public ensure(agent: Agent): Promise<MatrixClient> {
        const existing = this.running.get(agent.id);
        if (existing) return existing;
        const work = this.start(agent).catch((error: unknown) => {
            this.running.delete(agent.id);
            this.store.status(agent.id, "failed");
            throw error;
        });
        this.running.set(agent.id, work);
        return work;
    }

    private async start(agent: Agent): Promise<MatrixClient> {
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
        const bot = new AgentMatrixClient(
            this.config.homeserver,
            agent.bot_token!,
            new SimpleFsStorageProvider(path.join(folder, "matrix.json")),
            new RustSdkCryptoStorageProvider(
                path.join(folder, "crypto"),
                0 /* StoreType.Sqlite is an erased const enum in the native SDK. */,
            ),
        );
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
            const machineSocket = process.env.FIRECRACKER_LAB_SOCKET ?? process.env.CLAWDIA_FIRECRACKER_SOCKET;
            const machine = machineSocket ? new FirecrackerMachine(machineSocket, agent.id) : undefined;
            if (machine) await machine.ensure();
            const factory = this.config.delegation?.get(agent.id);
            const conversation = await PiConversation.open(
                path.join(folder, "pi.sqlite"),
                agent.name,
                agent.description,
                this.config.model,
                machine ? { machine, record: (id, file) => this.store.artifact(agent.id, id, file) } : undefined,
                undefined,
                factory
                    ? { agentId: agent.id, factory, store: this.store, notifyOwner: () => this.notify(agent, bot) }
                    : undefined,
            );
            this.conversations.set(agent.id, conversation);
            const commands = factory
                ? new DelegationCommands(agent.id, this.store, factory.hash, () => conversation.abort())
                : undefined;
            const sharing = new RoomSharing(agent, bot, this.store, this.config, undefined, commands);
            this.sharing.set(agent.id, sharing);
            let privateAudience = false;
            let anchored = false;
            bot.beforeSync = async (batch) => {
                sharing.beforeSync(batch);
                privateAudience = false;
                const timeline = batch.rooms?.join?.[agent.room_id!]?.timeline?.events ?? [];
                if (commands) {
                    const previous = await bot.storageProvider.getSyncToken();
                    const dm = batch.rooms?.join?.[agent.room_id!];
                    const continuous = !!previous && previous === this.store.ownerCursor(agent.id);
                    if (!continuous || dm?.timeline?.limited) {
                        // Remember IDs before decryption, including ciphertext the device cannot yet read.
                        this.store.ignoreRoomEvents(
                            agent.id,
                            timeline.map((event) => event.event_id),
                        );
                    }
                    anchored = !batch.rooms?.leave?.[agent.room_id!] && (continuous || !!dm?.timeline);
                }
                if (commands && timeline.some((e) => e.type === "m.room.encrypted" && e.sender === agent.owner)) {
                    // No await between decrypted command admission and its SQLite commit. A failed membership
                    // lookup rejects the decision, including replays of the same event after the room is private.
                    privateAudience = await this.privateAudience(agent, bot).catch(() => false);
                }
            };
            bot.afterSync = (batch) => {
                sharing.afterSync(batch);
                if (commands) this.store.ownerSync(agent.id, anchored ? batch.next_batch : null);
                void sharing.tick();
            };
            bot.on("room.decrypted_event", (roomId: string, event: SharedMessage) => {
                if (this.closing) return;
                if (event.type !== "m.room.message" || !event.content) return;
                const warning = sharing.receive(roomId, event, privateAudience);
                if (warning) this.notify(agent, bot);
                void sharing.tick();
                // An owner delegation command may have queued a DM turn or a fixed reply.
                if (
                    commands &&
                    roomId === agent.room_id &&
                    event.sender === agent.owner &&
                    event.content.msgtype === "m.text" &&
                    typeof event.content.body === "string" &&
                    looksLikeDecision(event.content.body)
                )
                    void this.drain(agent, bot);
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
                        (typeof event.content.body === "string" &&
                            (event.content.body.startsWith("!clawdia") ||
                                (commands && (isDecisionEdit(event.content) || looksLikeDecision(event.content.body)))))
                    )
                        return;
                    if (typeof event.content.body !== "string" || event.content.body.length > 20_000) return;
                    this.store.admit(agent, event.event_id, event.content.body);
                    void this.drain(agent, bot);
                },
            );
            await bot.start();
            this.store.status(agent.id, "ready");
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

    /** Drain control notices even while the originating model turn is blocked. */
    private notify(agent: Agent, bot: MatrixClient): void {
        const factory = this.config.delegation?.get(agent.id);
        if (!factory || this.closing || this.notifying.has(agent.id)) return;
        if (!this.store.nextOwnerNotice(agent.id)) return;
        const work = this.publishNotices(agent, bot, factory).then(
            () => {
                this.notifying.delete(agent.id);
                // A new event can land between the empty read and this completion callback.
                this.notify(agent, bot);
            },
            () => {
                this.notifying.delete(agent.id);
                console.error("Owner notice remains pending", agent.id);
            },
        );
        this.notifying.set(agent.id, work);
    }

    private async privateAudience(agent: Agent, bot: MatrixClient): Promise<boolean> {
        const members = await bot.getJoinedRoomMembers(agent.room_id!);
        const botId = `@clawdia_${agent.id.replaceAll("-", "")}:${this.config.serverName}`;
        return members.length === 2 && members.includes(agent.owner) && members.includes(botId);
    }

    private async publishNotices(agent: Agent, bot: MatrixClient, factory: ResolvedFactory): Promise<void> {
        const room = agent.room_id!;
        const checkAudience = async (): Promise<void> => {
            if (!(await this.privateAudience(agent, bot)) || this.closing) {
                throw new Error("owner_dm_unavailable");
            }
        };
        while (!this.closing) {
            const item = this.store.nextOwnerNotice(agent.id);
            if (!item) break;
            let body: string;
            let transaction: string;
            if (item.kind === "warning") {
                body =
                    "Tentativa de decisão não autorizada. Nada foi alterado. Só o dono decide na DM privada com o bot.";
                transaction = createHash("sha256")
                    .update(`owner-warning\u0000${agent.id}\u0000${item.event_id}`)
                    .digest("hex");
            } else if (item.kind === "fixed") {
                body = item.answer!;
                transaction = createHash("sha256").update(item.event_id).digest("hex");
            } else if (item.kind === "approved") {
                body = `Delegação ${item.delegation_id} aprovada.`;
                transaction = createHash("sha256")
                    .update(`delegation-approved\u0000${item.event_id}\u0000${item.delegation_id}`)
                    .digest("hex");
            } else {
                const row = this.store.delegation(agent.id, item.delegation_id)!;
                const action =
                    factory.hash === row.factory_hash
                        ? factory.stations.find((s) => s.id === row.station)?.do
                        : undefined;
                body = noticeBody(row, action);
                transaction = noticeTransaction(item.event_id, row.id);
            }
            await checkAudience();
            await sendApprovalNotices(
                {
                    encryptRoomEvent: (id, type, content) => bot.crypto.encryptRoomEvent(id, type, content),
                    doRequest: async (method, endpoint, query, body) => {
                        await checkAudience();
                        return bot.doRequest(method, endpoint, query, body);
                    },
                },
                room,
                item.kind === "warning" ? null : item.event_id,
                [{ delegationId: item.delegation_id, transaction, body }],
            );
            this.store.ownerNoticeDelivered(agent.id, item.event_id, item.delegation_id, item.kind);
        }
    }

    private drain(agent: Agent, bot: MatrixClient): Promise<void> {
        if (this.closing) return Promise.resolve();
        this.notify(agent, bot);
        const active = this.draining.get(agent.id);
        if (active) return active;
        const work = this.processMessages(agent, bot).finally(() => this.draining.delete(agent.id));
        this.draining.set(agent.id, work);
        return work;
    }

    private async processMessages(agent: Agent, bot: MatrixClient): Promise<void> {
        try {
            for (const message of this.store.pending(agent.id, this.config.delegation?.has(agent.id))) {
                if (this.closing) break;
                if (!(await this.privateAudience(agent, bot))) break;
                let answer = message.answer;
                if (answer === null) {
                    try {
                        answer = await this.conversations.get(agent.id)!.reply(message.event_id, message.body);
                    } catch (error) {
                        if (
                            !(error instanceof Error) ||
                            !["model_turn_failed", "model_answer_empty"].includes(error.message)
                        )
                            throw error;
                        answer = "Agent response failed. Please send your message again to try another turn.";
                    }
                }
                this.store.answer(message.event_id, answer);
                if (this.closing) break;
                if (!(await this.privateAudience(agent, bot))) break;
                for (const artifact of this.store.pendingArtifacts(agent.id)) {
                    let media = artifact.media_json;
                    if (!media) {
                        const encryptedFile = await bot.crypto.encryptMedia(Buffer.from(artifact.content));
                        const url = await bot.uploadContent(encryptedFile.buffer, "application/octet-stream");
                        media = JSON.stringify({ ...encryptedFile.file, url });
                        this.store.artifactMedia(agent.id, artifact.id, media);
                    }
                    // Recheck the audience immediately before each artifact publication too.
                    if (!(await this.privateAudience(agent, bot))) return;
                    const fileEvent = await bot.crypto.encryptRoomEvent(agent.room_id!, "m.room.message", {
                        "msgtype": "m.file",
                        "body": path.posix.basename(artifact.path),
                        "file": JSON.parse(media),
                        "info": { mimetype: "text/plain", size: Buffer.byteLength(artifact.content) },
                        "m.relates_to": { "m.in_reply_to": { event_id: message.event_id } },
                    });
                    const fileTxn = createHash("sha256").update(`${agent.id}:${artifact.id}`).digest("hex");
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
                await bot.doRequest(
                    "PUT",
                    `/_matrix/client/v3/rooms/${encodeURIComponent(agent.room_id!)}/send/m.room.encrypted/${transaction}`,
                    null,
                    encrypted,
                );
                this.store.delivered(message.event_id);
            }
        } catch {
            // Keep the admitted event for a later retry without exposing message or provider errors in logs.
            console.error("Agent message remains pending", agent.id);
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
        await Promise.all([...this.draining.values(), ...this.notifying.values()]);
    }
}
