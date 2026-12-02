/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { loadFactory } from "./FactoryManifest.ts";
import { AgentManager } from "./matrix.ts";
import { PiConversation } from "./pi.ts";
import { AgentStore } from "./store.ts";
import { AgentSyncStorage, matrixFileDefaults, readMatrixFile, writeMatrixFile } from "./syncCursor.ts";

const DM = "!dm:test";
const SHARED = "!shared:test";
const PEER = "@peer:test";
const GATE = "!gate:test";

/**
 * The service's client and storage (the cursor in agents.sqlite, its copy in matrix.json), with only homeserver I/O
 * and the crypto doubled. `processing` is the admission of the batch being processed.
 */
class Client extends AgentMatrixClient {
    public processing: Promise<void> = Promise.resolve();
    public constructor(...args: ConstructorParameters<typeof AgentMatrixClient>) {
        super(...args);
        const admit = Reflect.get(this, "admit") as (...batch: unknown[]) => Promise<void>;
        Reflect.set(this, "admit", (...batch: unknown[]) => (this.processing = admit.apply(this, batch)));
    }
}

/** Wait until the client finished (or abandoned) the batch it was processing. */
const settled = async (client: Client): Promise<void> => {
    await client.processing.catch(() => undefined);
    await sleep(20);
};

const until = async (condition: () => boolean, what: string): Promise<void> => {
    for (let n = 0; n < 300 && !condition(); n++) await sleep(10);
    assert.ok(condition(), what);
};

/**
 * The sync cursor of this branch (`matrix_sync` in agents.sqlite, saved with the owner and room cursors in one
 * transaction, and its copy in matrix.json) under the shutdown race of the published images: the `/sync` long-poll is
 * in flight when `close()` begins, or the batch is being admitted, and the listeners drop its events. No cursor may
 * move past the batch, and the next start must receive and admit it again.
 */
const timings = {
    /** The long-poll answers after `close()` began: the case reproduced against the published images. */
    response: "the /sync response arrives after shutdown began",
    /** The batch is being admitted (a decryption is pending) when `close()` begins. */
    admission: "shutdown begins while the batch is being admitted",
} as const;

for (const timing of Object.keys(timings) as (keyof typeof timings)[])
    for (const decisions of [false, true]) {
        for (const channel of ["room.message", "room.decrypted_event"] as const) {
            void test(`${timings[timing]}: the batch is kept for the next start (decisions ${decisions ? "on" : "off"}, ${channel})`, async (t: TestContext) => {
                const dir = mkdtempSync(path.join(tmpdir(), "sync-shutdown-"));
                t.after(() => rmSync(dir, { recursive: true, force: true }));
                const store = new AgentStore(path.join(dir, "agents.sqlite"));
                t.after(() => store.close());
                const created = store.create("@owner:test", "key", "Agent", "");
                store.token(created.id, "fixture");
                store.room(created.id, DM);
                const agent = store.get(created.id)!;
                const self = `@clawdia_${agent.id.replaceAll("-", "")}:test`;
                const encrypted = channel === "room.decrypted_event";
                if (encrypted)
                    store.database
                        .prepare(
                            "INSERT INTO room_grants (agent_id,room_id,revision,state,audience_json) VALUES (?,?,?,?,?)",
                        )
                        .run(agent.id, SHARED, 1, "active", JSON.stringify([PEER]));
                const folder = path.join(dir, agent.id);
                mkdirSync(folder, { recursive: true, mode: 0o700 });
                const matrixJson = path.join(folder, "matrix.json");
                writeMatrixFile(matrixJson, { ...matrixFileDefaults(), syncToken: "before" });
                store.saveSyncCursor(agent.id, "before");
                const cursors = () => [store.syncCursor(agent.id), readMatrixFile(matrixJson)?.syncToken];
                if (decisions) store.ownerSync(agent.id, "before");
                const factory = decisions
                    ? await loadFactory(path.join(import.meta.dirname, "factories"), "principal")
                    : undefined;
                t.mock.method(PiConversation, "open", () => Promise.reject(new Error("no_model_in_this_test")));
                // An owner text in the DM (admitted by `room.message`) or a mention in an active shared room (admitted
                // by `room.decrypted_event`); the encrypted case goes through the SDK's decryption path.
                const plain = encrypted
                    ? {
                          event_id: "$late",
                          sender: PEER,
                          type: "m.room.message",
                          content: { "msgtype": "m.text", "body": "olá", "m.mentions": { user_ids: [self] } },
                      }
                    : {
                          event_id: "$late",
                          sender: agent.owner,
                          type: "m.room.message",
                          content: { msgtype: "m.text", body: "olá" },
                      };
                // A first room whose only event the test decrypts when it chooses: it holds the batch in admission.
                let gateReached = false;
                let openGate!: () => void;
                const gate = new Promise<void>((resolve) => {
                    openGate = resolve;
                });
                const batch = {
                    next_batch: "after",
                    rooms: {
                        join: {
                            [GATE]: {
                                timeline: {
                                    events: [
                                        {
                                            event_id: "$gate",
                                            sender: PEER,
                                            type: "m.room.encrypted",
                                            content: { gate: true },
                                        },
                                    ],
                                },
                            },
                            [encrypted ? SHARED : DM]: {
                                timeline: {
                                    events: [
                                        encrypted
                                            ? { ...plain, type: "m.room.encrypted", content: { sealed: plain.content } }
                                            : plain,
                                    ],
                                },
                            },
                        },
                    },
                };
                const clients: Client[] = [];
                const since: (string | undefined)[] = [];
                let respond: (() => void) | undefined;
                class Manager extends AgentManager {
                    protected override machine() {
                        return undefined;
                    }
                    protected override createClient(token: string, folder: string, agentId: string): AgentMatrixClient {
                        const client = new Client(
                            "https://invalid.test",
                            token,
                            new AgentSyncStorage(path.join(folder, "matrix.json"), store, agentId),
                        );
                        Object.assign(client, {
                            crypto: {
                                prepare: async () => {},
                                updateSyncData: async () => {},
                                isRoomEncrypted: async () => true,
                                decryptRoomEvent: async (event: {
                                    raw: { content: { sealed?: unknown; gate?: boolean } };
                                }) => {
                                    if (event.raw.content.gate) {
                                        gateReached = true;
                                        await gate;
                                        return {
                                            raw: {
                                                ...event.raw,
                                                type: "m.room.message",
                                                content: { msgtype: "m.notice" },
                                            },
                                        };
                                    }
                                    return {
                                        raw: {
                                            ...event.raw,
                                            type: "m.room.message",
                                            content: event.raw.content.sealed,
                                        },
                                    };
                                },
                                encryptRoomEvent: async (_r: string, _t: string, body: unknown) => body,
                            },
                        });
                        let polls = 0;
                        t.mock.method(
                            client,
                            "doRequest",
                            async (method: string, endpoint: string, query?: { since?: string }) => {
                                if (endpoint === "/_matrix/client/v3/account/whoami") return { user_id: self };
                                if (endpoint === "/_matrix/client/v3/joined_rooms")
                                    return { joined_rooms: encrypted ? [DM, SHARED] : [DM] };
                                if (endpoint.endsWith("/joined_members"))
                                    return { joined: { [agent.owner]: {}, [self]: {} } };
                                if (method === "GET" && endpoint === "/_matrix/client/v3/sync") {
                                    since.push(query?.since);
                                    // The first long-poll of each client answers when the test says; later ones never.
                                    if (polls++) return new Promise(() => {});
                                    return new Promise((resolve) => {
                                        respond = () => resolve(structuredClone(batch));
                                    });
                                }
                                return {};
                            },
                        );
                        clients.push(client);
                        return client;
                    }
                }
                const config = {
                    homeserver: "https://invalid.test",
                    serverName: "test",
                    adminToken: "",
                    stateDir: dir,
                    model: "faux-1",
                    ...(factory ? { delegation: new Map([[agent.id, factory]]) } : {}),
                };
                const admitted = () =>
                    store.database
                        .prepare(
                            encrypted
                                ? "SELECT count(*) AS n FROM room_turns WHERE event_id='$late'"
                                : "SELECT count(*) AS n FROM messages WHERE event_id='$late'",
                        )
                        .get()?.n === 1;

                const first = new Manager(config, store);
                await first.recover(agent);
                await until(() => respond !== undefined, "the first /sync is in flight");
                assert.equal(clients[0].decisionsEnabled, decisions);
                const deliver = respond!;
                respond = undefined;
                let closed: Promise<void>;
                if (timing === "response") {
                    closed = first.close();
                    deliver();
                    openGate();
                } else {
                    deliver();
                    await until(() => gateReached, "the batch is being admitted");
                    closed = first.close();
                    await sleep(10);
                    openGate();
                }
                await closed;
                await settled(clients[0]);
                await sleep(20);
                // The listeners dropped the late event, so neither cursor may acknowledge its batch.
                assert.equal(admitted(), false);
                assert.deepEqual(cursors(), ["before", "before"]);
                assert.equal(store.ownerCursor(agent.id) ?? null, decisions ? "before" : null);

                const second = new Manager(config, store);
                try {
                    await second.recover(agent);
                    await until(() => since.length === 2 && respond !== undefined, "the restarted /sync is in flight");
                    assert.deepEqual(since.slice(0, 2), ["before", "before"]);
                    gateReached = false;
                    respond!();
                    await until(admitted, "the redelivered event is admitted");
                    await until(
                        () => cursors().every((cursor) => cursor === "after"),
                        "the redelivered batch is acknowledged",
                    );
                    assert.equal(store.ownerCursor(agent.id) ?? null, decisions ? "after" : null);
                } finally {
                    await second.close();
                }
            });
        }
    }

void test("a batch that finishes after stop() is not acknowledged, in both processing paths", async () => {
    for (const decisions of [false, true]) {
        const client = new Client("https://invalid.test", "fixture");
        client.decisionsEnabled = decisions;
        let acknowledged = 0;
        client.afterSync = () => {
            acknowledged++;
        };
        client.on("room.message", () => client.stop());
        await assert.rejects(
            Reflect.get(client, "processSync").call(client, {
                next_batch: "after",
                rooms: {
                    join: {
                        [DM]: {
                            timeline: {
                                events: [
                                    {
                                        event_id: "$x",
                                        sender: "@owner:test",
                                        type: "m.room.message",
                                        content: { msgtype: "m.text", body: "x" },
                                    },
                                ],
                            },
                        },
                    },
                },
            }),
            /matrix_sync_interrupted_by_stop/,
        );
        assert.equal(acknowledged, 0, `decisions ${decisions}`);
    }
});
