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
import { FactoryChildren } from "./FactoryChildren.ts";
import { beginTurnActivity } from "./TurnActivity.ts";
import { ConversationUsage } from "./conversationUsage.ts";
import {
    conversationFile,
    conversationFileName,
    credentialFailureCode,
    finalPiAnswer,
    PiConversation,
    recordedConversationFile,
} from "./pi.ts";
import { AgentMatrixClient, matrixFailure } from "./AgentMatrixClient.ts";
import { homeserverRequest, keepCrossSigning, retryPause } from "./crossSigning.ts";
import { tierModel, type ModelTiers } from "./modelTiers.ts";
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
    /** Child model per factory tier (`PI_MODEL_TIERS`); the parent always uses `model`. */
    modelTiers?: ModelTiers;
}

/** Provision and run the private Matrix device and Pi conversation of each agent. */
export class AgentManager {
    private readonly provisioning = new Map<string, Promise<void>>();
    private readonly running = new Map<string, Promise<MatrixClient>>();
    private readonly conversations = new Map<string, PiConversation>();
    private readonly executing = new Map<string, string>();
    private readonly openConversation = new Map<string, () => Promise<PiConversation>>();
    private readonly sharing = new Map<string, RoomSharing>();
    private readonly children = new Map<string, FactoryChildren>();
    private readonly draining = new Map<string, Promise<void>>();
    private readonly notifying = new Map<string, Promise<void>>();
    /** One cross-signing run per agent, awaited by `close()`. */
    private readonly signing = new Map<string, Promise<unknown>>();
    private readonly shutdown = new AbortController();
    private closing = false;

    private readonly config: AgentConfig;
    public readonly store: AgentStore;
    private readonly retry: ReturnType<typeof setInterval>;

    public constructor(config: AgentConfig, store: AgentStore) {
        store.assertFactoryBindings(config.delegation);
        if (config.delegation) store.assertDelegationProvider(conversationFileName());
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
        return this.device(agent, !!agent.room_id && this.store.hasDeviceWork(agent.id), true);
    }

    private device(agent: Agent, recoveryOnly: boolean, retry = false): Promise<MatrixClient> {
        const existing = this.running.get(agent.id);
        if (existing) return existing;
        const starting = retry ? this.startUntilReady(agent, recoveryOnly) : this.start(agent, recoveryOnly);
        const work = starting.catch((error: unknown) => {
            this.running.delete(agent.id);
            this.store.status(agent.id, "failed");
            throw error;
        });
        this.running.set(agent.id, work);
        return work;
    }

    /**
     * Recover the agent, and try again while a request of its Matrix client fails without a Matrix error from the
     * homeserver (unreachable, a timeout, TLS, or a status from a proxy or barrier in front of it) or gets a 5xx or 429
     * (Synapse restarting or being migrated): after 5, 10, 20 and 40 s and then every minute, until the agent starts or
     * shutdown begins. A Matrix error the homeserver answered with in a 4xx (`M_FORBIDDEN`, `M_UNKNOWN_TOKEN` and the
     * like), provisioning, the microVM or a local error fails the agent at once, as before. Each attempt reads the agent
     * again, so a token or room saved by an earlier one is kept. Creation (`ensure`) does not wait: its caller gets the
     * failure, and the next recovery starts the agent.
     */
    private async startUntilReady(agent: Agent, recoveryOnly: boolean): Promise<MatrixClient> {
        const began = performance.now();
        for (let attempt = 1; ; attempt++) {
            try {
                const bot = await this.start(this.store.get(agent.id) ?? agent, recoveryOnly);
                // Also at the first attempt: after a restart, each agent that came back says so.
                console.log(
                    "Agent started",
                    agent.id,
                    `attempts=${attempt}`,
                    `duration=${Math.round((performance.now() - began) / 1000)}s`,
                );
                return bot;
            } catch (error) {
                const { code, transient } = matrixFailure(error);
                const retry = transient && !this.closing;
                const pause = Math.min(5_000 * 2 ** (attempt - 1), 60_000);
                console.error(
                    "Agent start failed",
                    agent.id,
                    code,
                    `attempts=${attempt}`,
                    ...(retry ? [`retry_in=${pause / 1000}s`] : []),
                );
                if (!retry) throw error;
                // Shutdown ends the wait, and the agent fails with this attempt's error, as an unretried one would.
                await this.startRetryPause(pause, this.shutdown.signal).catch(() => {
                    throw error;
                });
            }
        }
    }

    /** Pause between recovery attempts; `close()` aborts it. */
    protected startRetryPause(ms: number, signal: AbortSignal): Promise<unknown> {
        return retryPause(ms, signal);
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
        bot.agentId = agent.id;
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
            const factory = this.config.delegation?.get(agent.id);
            const children = factory
                ? new FactoryChildren(
                      this.store,
                      agent.id,
                      folder,
                      factory,
                      (tier: string) => tierModel(this.config.modelTiers, tier, this.config.model),
                      async () => !this.closing && (await this.privateAudience(agent, bot)),
                  )
                : undefined;
            if (children) {
                this.store.bindFactory(agent.id);
                this.children.set(agent.id, children);
            }
            const file = conversationFile(folder);
            for (const message of this.store.interruptedMessages(agent.id)) {
                // Read the file that ran the turn, even if the provider changed since.
                const answer = finalPiAnswer(
                    recordedConversationFile(folder, message.pi_file),
                    message.event_id,
                    message.body,
                );
                if (answer !== undefined) this.store.answer(message.event_id, answer);
            }
            if (children) await children.recover();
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
                    factory && children
                        ? {
                              runChild: async (id) => ({ output: [{ type: "text", text: await children.run(id) }] }),
                              agentId: agent.id,
                              factory,
                              store: this.store,
                              notifyOwner: () => this.notify(agent, bot),
                          }
                        : undefined,
                );
            });
            const commands = factory
                ? new DelegationCommands(agent.id, this.store, factory.hash, async (id) => children?.abort(id))
                : undefined;
            const sharing = new RoomSharing(agent, bot, this.store, this.config, undefined, commands);
            this.sharing.set(agent.id, sharing);
            let privateAudience = false;
            let anchored = false;
            bot.decisionsEnabled = !!commands;
            // The listeners below drop events once `closing` is set; a batch that overlaps it is never acknowledged.
            bot.admissionClosed = () => this.closing;
            bot.beforeSync = !commands
                ? (batch) => sharing.beforeSync(batch)
                : async (batch) => {
                      sharing.beforeSync(batch);
                      privateAudience = false;
                      const timeline = batch.rooms?.join?.[agent.room_id!]?.timeline?.events ?? [];
                      if (commands) {
                          const previous = await bot.storageProvider.getSyncToken();
                          const dm = batch.rooms?.join?.[agent.room_id!];
                          const continuous = !!previous && previous === this.store.ownerCursor(agent.id);
                          if (!continuous || dm?.timeline?.limited) {
                              // Ignore historical decisions from every sender; only owner ciphertext needs
                              // a downgrade classification. Ignoring an ID is not a receipt for a model turn.
                              this.store.ignoreRoomEvents(
                                  agent.id,
                                  timeline.map((event) => event.event_id),
                              );
                              this.store.ignoreFactoryDm(
                                  agent.id,
                                  timeline
                                      .filter((e) => e.sender === agent.owner && e.type === "m.room.encrypted")
                                      .map((e) => e.event_id),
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
                if (
                    commands &&
                    roomId === agent.room_id &&
                    event.sender === agent.owner &&
                    typeof event.event_id === "string" &&
                    typeof event.type === "string" &&
                    event.type !== "m.room.encrypted" &&
                    event.content &&
                    (event.type !== "m.room.message" ||
                        (typeof event.content.msgtype === "string" &&
                            (event.content.msgtype !== "m.text" || typeof event.content.body === "string")))
                ) {
                    const command =
                        event.type === "m.room.message" &&
                        event.content.msgtype === "m.text" &&
                        typeof event.content.body === "string" &&
                        (looksLikeDecision(event.content.body) || isDecisionEdit(event.content));
                    this.store.classifyFactoryDm(agent.id, event.event_id, command);
                }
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
            if (!machine || this.store.machineProvisioned(agent.id)) this.store.status(agent.id, "ready");
            void this.drain(agent, bot);
            // Last: nothing after it can fail this start, so a failed start never leaves a signing run behind.
            this.crossSign(agent, botId, bot);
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

    /** Pause between cross-signing attempts; `close()` aborts it. */
    protected crossSigningPause(ms: number, signal: AbortSignal): Promise<unknown> {
        return retryPause(ms, signal);
    }

    /** Sign the started device with the agent's own identity, without delaying or failing the agent. */
    private crossSign(agent: Agent, userId: string, bot: MatrixClient): void {
        // A started client is kept for the manager's life, so a second run for the same agent would only repeat the
        // first one's requests; none starts once shutdown began either.
        if (this.closing || this.signing.has(agent.id)) return;
        const work: Promise<unknown> = keepCrossSigning(
            {
                agentId: agent.id,
                userId,
                deviceId: `CLAWDIA_${agent.id}`,
                localDevice: { deviceId: bot.crypto?.clientDeviceId, ed25519: bot.crypto?.clientDeviceEd25519 },
                store: this.store,
                request: homeserverRequest(this.config.homeserver, agent.bot_token!, this.shutdown.signal),
            },
            { signal: this.shutdown.signal, wait: (ms, signal) => this.crossSigningPause(ms, signal) },
        ).finally(() => this.signing.delete(agent.id));
        this.signing.set(agent.id, work);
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
                        if (!this.store.reserveNotice(agent.id, item.event_id, item.delegation_id, item.kind))
                            throw new Error("delivery_uncertain");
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

    /** Drain a single device once; startup, sync and timer share the same single-flight claim. */
    public drain(agent: Agent, bot: MatrixClient): Promise<void> {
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
                const children = this.children.get(agent.id);
                const approval = children?.approval(message.event_id);
                if (answer === null && children && approval) {
                    answer = await children.run(approval, message.event_id);
                }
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
                    if (!this.store.beginExecution(message.event_id, conversationFileName())) continue;
                    this.executing.set(agent.id, message.event_id);
                    const endActivity = beginTurnActivity(this.config.stateDir, agent.id, message.event_id);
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
                        endActivity?.();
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
                if (approval && !(await this.privateAudience(agent, bot))) return;
                if (!this.store.beginDelivery(message.event_id)) return;
                await bot.doRequest(
                    "PUT",
                    `/_matrix/client/v3/rooms/${encodeURIComponent(agent.room_id!)}/send/m.room.encrypted/${transaction}`,
                    null,
                    encrypted,
                );
                this.store.delivered(message.event_id);
            }
        } catch (error) {
            // The durable fence decides eligibility; never log the request, event ID or provider error.
            // A fixed configuration or credential code tells the operator to act.
            const code = credentialFailureCode(error);
            if (code) console.error("Agent turn interrupted", code, agent.id);
            else console.error("Agent turn interrupted", agent.id);
        }
    }

    public async close(): Promise<void> {
        this.closing = true;
        this.shutdown.abort();
        clearInterval(this.retry);
        for (const work of this.running.values()) {
            const bot = await work.catch(() => undefined);
            bot?.stop();
        }
        await Promise.all([...this.sharing.values()].map((sharing) => sharing.close()));
        await Promise.all([...this.conversations.values()].map((conversation) => conversation.close()));
        await Promise.all([...this.draining.values(), ...this.notifying.values(), ...this.signing.values()]);
    }
}
