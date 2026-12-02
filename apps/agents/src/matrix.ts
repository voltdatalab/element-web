/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { mkdir } from "node:fs/promises";
import path from "node:path";
import { setInterval, clearInterval } from "node:timers";
import { createHash } from "node:crypto";
import { type MatrixClient, RustSdkCryptoStorageProvider } from "matrix-bot-sdk";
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
import { AgentMatrixClient } from "./AgentMatrixClient.ts";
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
import { detectSecrets, dmWarning, oversized } from "./secretBarrier.ts";
import { failedAnswer, matrixTyping, StatusBoard, type TurnObserver, type TypingQueue } from "./TurnStatus.ts";
import { DmMemory } from "./memory.ts";
import { AgentSyncStorage } from "./syncCursor.ts";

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
    /** The secret barrier; on unless explicitly false (`ELEMENT_AGENTS_SECRET_BARRIER=0`, emergency only). */
    secretBarrier?: boolean;
    /**
     * The encrypted DM status message; off unless explicitly true (`ELEMENT_AGENTS_TURN_STATUS=1`). Off, the status
     * board is never built: no status is encrypted, edited or reconciled, and only typing shows activity.
     */
    turnStatus?: boolean;
    /** DM memory (`ELEMENT_AGENTS_MEMORY=1`); off unless explicitly true. */
    memory?: boolean;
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
    /** DM activity: status board, typing queue and the observer of the turn running now, per agent. */
    private readonly statuses = new Map<string, StatusBoard>();
    private readonly typing = new Map<string, TypingQueue>();
    private readonly observing = new Map<string, TurnObserver>();
    private readonly clients = new Map<string, Partial<AgentMatrixClient>>();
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

    protected createClient(token: string, folder: string, agentId: string): AgentMatrixClient {
        return new AgentMatrixClient(
            this.config.homeserver,
            token,
            new AgentSyncStorage(path.join(folder, "matrix.json"), this.store, agentId),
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
        const bot = this.createClient(agent.bot_token!, folder, agent.id);
        this.clients.set(agent.id, bot);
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
            // Rows admitted before the barrier existed: before any sync can tick the room queue or drain the DM.
            if (this.config.secretBarrier !== false) this.store.reinspectPending(agent.id);
            if (children) await children.recover();
            this.typing.set(agent.id, matrixTyping(bot, agent.room_id!));
            // An encryption already under way holds the SDK's locks through key queries and claims, which can hold the
            // answer for minutes: the encrypted status stays off unless the operator turns it on.
            const statuses =
                this.config.turnStatus !== true
                    ? undefined
                    : new StatusBoard(agent.id, this.store, {
                          audience: async () => !this.closing && (await this.privateAudience(agent, bot)),
                          busy: () => this.store.dmReplyPending(agent.id),
                          encrypt: (content) => bot.crypto.encryptRoomEvent(agent.room_id!, "m.room.message", content),
                          send: async (transaction, encrypted) => {
                              const sent = (await bot.doRequest(
                                  "PUT",
                                  `/_matrix/client/v3/rooms/${encodeURIComponent(agent.room_id!)}/send/m.room.encrypted/${transaction}`,
                                  null,
                                  encrypted,
                              )) as { event_id?: unknown } | undefined;
                              return typeof sent?.event_id === "string" ? sent.event_id : undefined;
                          },
                      });
            if (statuses) {
                this.statuses.set(agent.id, statuses);
                // Receipts are classified now, after recovery and before any new turn can run.
                statuses.capture();
            }
            const memory = this.config.memory
                ? new DmMemory(this.store.database, agent, botId, {
                      audience: async () => !this.closing && (await this.privateAudience(agent, bot)),
                      hold: (work) => (bot as Partial<AgentMatrixClient>).holdSync?.(work),
                      budget: () => (bot as Partial<AgentMatrixClient>).holdBudget?.() ?? Number.POSITIVE_INFINITY,
                  })
                : undefined;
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
                                  // The path the machine returned after checking it against the request.
                                  this.observing.get(agent.id)?.toolResult(file.path);
                              },
                              started: (tool) => this.observing.get(agent.id)?.toolStarted(tool),
                          }
                        : undefined,
                    undefined,
                    undefined,
                    new ConversationUsage(this.store.database, agent.id),
                    factory && children
                        ? {
                              runChild: async (id) => {
                                  this.delegationStatus(agent.id, id, "running");
                                  try {
                                      const text = await children.run(id);
                                      this.delegationStatus(agent.id, id, "done");
                                      return { output: [{ type: "text", text }] };
                                  } catch (error) {
                                      this.delegationStatus(agent.id, id, "failed");
                                      throw error;
                                  }
                              },
                              agentId: agent.id,
                              factory,
                              store: this.store,
                              notifyOwner: () => {
                                  this.observing.get(agent.id)?.awaitingOwner();
                                  this.notify(agent, bot);
                              },
                              started: (tool) => this.observing.get(agent.id)?.toolStarted(tool),
                          }
                        : undefined,
                    undefined,
                    memory && { memory, piFile: conversationFileName() },
                );
            });
            const commands = factory
                ? new DelegationCommands(agent.id, this.store, factory.hash, async (id) => children?.abort(id))
                : undefined;
            const sharing = new RoomSharing(agent, bot, this.store, this.config, undefined, commands, memory);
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
            // The sync loop saves the cursor in agents.sqlite with the room and owner cursors, in one transaction.
            bot.finishSync = (batch) => {
                this.store.finishSync(agent.id, batch.next_batch, () => {
                    sharing.afterSync(batch);
                    if (commands) this.store.ownerSync(agent.id, anchored ? batch.next_batch : null);
                });
                if (bot.storageProvider instanceof AgentSyncStorage) bot.storageProvider.mirror(batch.next_batch);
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
                    // The barrier and the size limit also read formatted_body and m.new_content, absent from this type.
                    if (typeof event.content.body !== "string" || oversized(event.content)) return;
                    const secret = this.config.secretBarrier !== false ? detectSecrets(event.content) : undefined;
                    if (secret) this.store.admitBlocked(agent, event.event_id, dmWarning(secret.kinds), secret.kinds);
                    else this.store.admit(agent, event.event_id, event.content.body);
                    void this.drain(agent, bot);
                },
            );
            await bot.start();
            // The classifications captured before the device started, each confirmed again by its receipt.
            statuses?.reconcile();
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

    /** Devices with a sync batch retained past the alert age: how many, the oldest age and their steps. No IDs. */
    public syncHealth(): { retained: number; oldestSeconds: number; stages: string[] } {
        const stuck = [...this.clients.values()]
            .map((bot) => bot.syncRetained?.())
            .filter((item) => item !== undefined);
        return {
            retained: stuck.length,
            oldestSeconds: Math.max(0, ...stuck.map((item) => item.seconds)),
            stages: [...new Set(stuck.map((item) => item.stage))].sort(),
        };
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

    private delegationStatus(agentId: string, id: string, state: "running" | "done" | "failed"): void {
        const row = this.store.delegation(agentId, id);
        if (row) this.observing.get(agentId)?.delegationState(id, row.role, row.station, state);
    }

    /** Typing in the DM while a turn runs; positive signals only while the DM is private. */
    private beginTyping(agent: Agent, bot: MatrixClient): () => void {
        return (
            this.typing.get(agent.id)?.begin(async () => {
                if (this.closing || !(await this.privateAudience(agent, bot))) throw new Error("owner_dm_unavailable");
            }) ?? (() => {})
        );
    }

    /** Observe a DM turn's execution; the status board never delays the turn or its answer. */
    private observe(agent: Agent, eventId: string, kind: "turn" | "approval"): TurnObserver | undefined {
        const observer = this.statuses.get(agent.id)?.begin(eventId, kind);
        if (observer) this.observing.set(agent.id, observer);
        return observer;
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
        // The observed turn settles its status once it leaves the queue, however it leaves.
        let observer: TurnObserver | undefined;
        try {
            for (const message of this.store.pending(agent.id, this.config.delegation?.has(agent.id))) {
                observer?.end();
                observer = undefined;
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
                    observer = this.observe(agent, message.event_id, "approval");
                    this.delegationStatus(agent.id, approval, "running");
                    const endTyping = this.beginTyping(agent, bot);
                    try {
                        answer = await children.run(approval, message.event_id);
                    } finally {
                        endTyping();
                        observer?.stop();
                        this.observing.delete(agent.id);
                    }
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
                    observer = this.observe(agent, message.event_id, "turn");
                    const endTyping = this.beginTyping(agent, bot);
                    try {
                        answer = await conversation.reply(message.event_id, message.body);
                    } catch (error) {
                        if (
                            !(error instanceof Error) ||
                            !["model_turn_failed", "model_answer_empty"].includes(error.message)
                        )
                            throw error;
                        answer = failedAnswer;
                    } finally {
                        // Typing stops before the answer is encrypted and sent, without waiting for the request.
                        endTyping();
                        observer?.stop();
                        this.observing.delete(agent.id);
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
                if (observer) observer.end();
                else this.statuses.get(agent.id)?.settle(message.event_id);
                observer = undefined;
            }
        } catch (error) {
            // The durable fence decides eligibility; never log the request, event ID or provider error.
            // A fixed configuration or credential code tells the operator to act.
            const code = credentialFailureCode(error);
            if (code) console.error("Agent turn interrupted", code);
            else console.error("Agent turn interrupted");
        } finally {
            observer?.end();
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
