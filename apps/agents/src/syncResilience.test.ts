/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import MatrixBotSdk, { CryptoClient, RustSdkCryptoStorageProvider, SimpleFsStorageProvider } from "matrix-bot-sdk";
import {
    AgentMatrixClient,
    isRequestFailure,
    logMatrixError,
    type MatrixFailure,
    matrixFailure,
} from "./AgentMatrixClient.ts";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";
import { AgentManager } from "./matrix.ts";
import { type Agent, AgentStore } from "./store.ts";
import type { SharedMessage, SharingSync } from "./roomSharingTypes.ts";

const quiet = (): void => {};
// The service's logger, as `main()` installs it.
MatrixBotSdk.LogService.setLogger({ trace: quiet, debug: quiet, info: quiet, warn: quiet, error: logMatrixError });

const AGENT = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";

/** A homeserver answer: a JSON body with its status, a network error of the request library, or none at all. */
type Answer = { status?: number; body?: unknown } | { network: string } | "hold";
type Route = (method: string, path: string, query: Record<string, unknown> | undefined, body: unknown) => Answer;

/** Answer every request of the SDK clients in this process; restored after the test. */
function homeserver(t: TestContext, route: Route): string[] {
    const calls: string[] = [];
    const original = MatrixBotSdk.getRequestFn();
    t.after(() => MatrixBotSdk.setRequestFn(original));
    MatrixBotSdk.setRequestFn(
        (
            params: { uri: string; method: string; qs?: Record<string, unknown>; body?: string },
            callback: (error: unknown, response?: object, body?: unknown) => void,
        ) => {
            const pathname = new URL(params.uri).pathname;
            calls.push(`${params.method} ${pathname}`);
            const answer = route(
                params.method,
                pathname,
                params.qs ?? undefined,
                typeof params.body === "string" ? JSON.parse(params.body) : undefined,
            );
            if (answer === "hold") return;
            if ("network" in answer) {
                callback(Object.assign(new Error("request failed"), { code: answer.network }));
                return;
            }
            const response = { statusCode: answer.status ?? 200, body: answer.body ?? {} };
            callback(null, response, response.body);
        },
    );
    return calls;
}

/** Collect console lines as argument lists, without Node's own warnings (a dependency uses a deprecated API). */
function lines(t: TestContext): { errors: unknown[][]; infos: unknown[][] } {
    const errors = t.mock.method(console, "error", () => {});
    const infos = t.mock.method(console, "log", () => {});
    const service = (calls: { arguments: unknown[] }[]): unknown[][] =>
        calls
            .map((call) => call.arguments)
            .filter((line) => !(typeof line[0] === "string" && line[0].startsWith("(node:")));
    return {
        get errors() {
            return service(errors.mock.calls);
        },
        get infos() {
            return service(infos.mock.calls);
        },
    };
}

/** Give pending callbacks a chance to run without relying on (possibly mocked) timers. */
async function until(condition: () => boolean, what: string): Promise<void> {
    // Real time, not a count of turns: the crypto machine works on its own threads, slower when the suite is busy.
    const deadline = performance.now() + 10_000;
    while (!condition() && performance.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(condition(), what);
}

/** Record unhandled rejections while the test runs: in the service, one ends the process and every agent in it. */
function unhandled(t: TestContext): unknown[] {
    const reasons: unknown[] = [];
    const record = (reason: unknown): void => {
        reasons.push(reason);
    };
    process.on("unhandledRejection", record);
    t.after(() => process.off("unhandledRejection", record));
    return reasons;
}

class TestClient extends AgentMatrixClient {
    public now = 0;
    protected override clock(): number {
        return this.now;
    }
    public poll(token: string): Promise<unknown> {
        return this.doSync(token);
    }
    public run(batch: SharingSync): Promise<void> {
        return this.processSync(batch);
    }
}

const timeline = (roomId: string, ...events: SharedMessage[]): SharingSync => ({
    next_batch: "after",
    rooms: { join: { [roomId]: { timeline: { events } } } },
});

const DM = "!dm:test";
const SHARED = "!shared:test";
const BOT = "@bot:test";
const OWNER = "@owner:test";

const text = (eventId: string): SharedMessage => ({
    event_id: eventId,
    sender: OWNER,
    type: "m.room.message",
    content: { msgtype: "m.text", body: eventId },
});

interface Script {
    /** Answer the n-th `/sync` (counted from 0). */
    sync(n: number): Answer;
    /** Answer a request differently from the defaults below. */
    special?(method: string, route: string, body: unknown): Answer | undefined;
    /** Other users' devices, by user, for `keys/query`; the bot's own device is the one it uploaded. */
    devices?: Record<string, object>;
}

/**
 * A homeserver for one encrypted bot: whoami with a device, joined rooms, the encryption state of each room, room
 * members, `keys/*` and a scripted `/sync`. Records the `since` of each long-poll and the body of each key upload
 * and key query.
 */
function botHomeserver(
    t: TestContext,
    script: Script,
): { calls: string[]; since: unknown[]; uploads: unknown[]; queries: unknown[] } {
    const since: unknown[] = [];
    const uploads: unknown[] = [];
    const queries: unknown[] = [];
    let polls = 0;
    const calls = homeserver(t, (method, route, query, body) => {
        if (route.endsWith("/keys/upload")) uploads.push(body);
        if (route.endsWith("/keys/query")) queries.push(body);
        const special = script.special?.(method, route, body);
        if (special) return special;
        if (route.endsWith("/sync")) {
            since.push(query?.since);
            return script.sync(polls++);
        }
        if (route.endsWith("/account/whoami")) return { body: { user_id: BOT, device_id: "DEVBOT" } };
        if (route.endsWith("/account_data/m.direct")) return { status: 404, body: { errcode: "M_NOT_FOUND" } };
        if (route.endsWith("/joined_rooms")) return { body: { joined_rooms: [DM] } };
        if (route.endsWith("/keys/upload")) {
            const keys = Object.keys((body as { one_time_keys?: object }).one_time_keys ?? {}).length;
            return { body: { one_time_key_counts: { signed_curve25519: keys } } };
        }
        if (route.endsWith("/keys/query")) {
            // As Synapse does, every requested user is in the answer, even without devices: a user left out stays
            // pending in the crypto machine, which then waits 5 s for it before claiming keys.
            const own = uploads.map((upload) => (upload as { device_keys?: object }).device_keys).find(Boolean);
            const users = Object.keys((body as { device_keys?: object }).device_keys ?? {});
            const devices = (user: string): object =>
                user === BOT ? (own ? { DEVBOT: own } : {}) : (script.devices?.[user] ?? {});
            return {
                body: { device_keys: Object.fromEntries(users.map((user) => [user, devices(user)])), failures: {} },
            };
        }
        if (route.endsWith("/keys/claim")) return { body: { one_time_keys: {}, failures: {} } };
        if (route.includes("/state/m.room.encryption")) return { body: { algorithm: "m.megolm.v1.aes-sha2" } };
        if (route.includes("/state/m.room.history_visibility")) return { body: { history_visibility: "shared" } };
        if (route.endsWith("/members"))
            return {
                body: {
                    chunk: [BOT, OWNER].map((user) => ({
                        event_id: `$member-${user}`,
                        type: "m.room.member",
                        state_key: user,
                        sender: user,
                        content: { membership: "join" },
                    })),
                },
            };
        return { body: {} };
    });
    return { calls, since, uploads, queries };
}

/** An agent client with its own sync and crypto stores in a temporary folder, removed once its machine is closed. */
function encryptedClient(t: TestContext): TestClient {
    const dir = mkdtempSync(path.join(tmpdir(), "sync-resilience-"));
    const client = new TestClient(
        "https://private.invalid",
        "private-token",
        new SimpleFsStorageProvider(path.join(dir, "matrix.json")),
        new RustSdkCryptoStorageProvider(path.join(dir, "crypto"), 0 /* StoreType.Sqlite */),
    );
    client.agentId = AGENT;
    t.after(async () => {
        client.stop();
        await closeMachine(client);
        rmSync(dir, { recursive: true, force: true });
    });
    return client;
}

/** The SDK's private crypto engine: its Rust machine and the lock the SDK holds around the machine's calls. */
interface CryptoEngine {
    lock: { acquire(key: string, work: () => void): Promise<void> };
    machine: { close(): void };
}

/**
 * A crypto machine left open makes the native binding abort the test process at exit, and one closed while one of its
 * calls runs corrupts the native heap, so the close waits for the engine's sync lock, which the SDK holds for each
 * batch's crypto work and for crypto tracking. Closing twice is harmless.
 */
async function closeMachine(client: AgentMatrixClient): Promise<void> {
    const engine = (client.crypto as unknown as { engine?: CryptoEngine }).engine;
    if (!engine) return;
    await engine.lock.acquire("sync", () => engine.machine.close());
}

const oneTimeKeys = (upload: unknown): string[] =>
    Object.keys((upload as { one_time_keys?: object } | undefined)?.one_time_keys ?? {});

void test("matrixFailure prints only codes and tells which failures may pass", async (t) => {
    lines(t);
    // Failures of an agent client's requests, as the SDK throws them: a MatrixError for a body with an errcode, the
    // response itself for another non-2xx, or the error of its request library.
    let answer: Answer | "invalid" = "hold";
    homeserver(t, () => {
        // The request library fails without a code on a bad URL.
        if (answer === "invalid") throw new Error("Invalid URI");
        return answer;
    });
    const client = new AgentMatrixClient("https://private.invalid", "private-token");
    const failed = (served: Answer | "invalid"): Promise<unknown> => {
        answer = served;
        return client.doRequest("GET", "/_matrix/client/v3/joined_rooms").catch((e: unknown) => e);
    };
    const failure = async (served: Answer): Promise<MatrixFailure> => matrixFailure(await failed(served));
    // May pass: a network or TLS failure of any code, a status without a Matrix error (a proxy or a barrier in front
    // of the homeserver), a 5xx or a 429.
    assert.deepEqual(await failure({ network: "ECONNREFUSED" }), {
        code: "ECONNREFUSED",
        transient: true,
        tokenRejected: false,
        softLogout: false,
    });
    for (const [served, code] of [
        [{ network: "ECONNABORTED" }, "ECONNABORTED"],
        [{ network: "CERT_HAS_EXPIRED" }, "CERT_HAS_EXPIRED"],
        [{ network: "ERR_SOMETHING_ELSE" }, "unknown"],
        [{ status: 502, body: "<html>secret</html>" }, "http_502"],
        [{ status: 403, body: "<html>secret</html>" }, "http_403"],
        [{ status: 404, body: "" }, "http_404"],
        [{ status: 401, body: { message: "private" } }, "http_401"],
        [{ status: 500, body: { errcode: "M_UNKNOWN", error: "private" } }, "M_UNKNOWN"],
        [{ status: 429, body: { errcode: "M_LIMIT_EXCEEDED", error: "private" } }, "M_LIMIT_EXCEEDED"],
    ] as const) {
        const { code: printed, transient } = await failure(served);
        assert.deepEqual([printed, transient], [code, true], code);
    }
    // Does not pass: a Matrix error the homeserver answered with in a 4xx, or the request library failing without a
    // code.
    assert.deepEqual(
        await failure({ status: 401, body: { errcode: "M_UNKNOWN_TOKEN", error: "private", soft_logout: true } }),
        { code: "M_UNKNOWN_TOKEN", transient: false, tokenRejected: true, softLogout: true },
    );
    for (const [served, code] of [
        [{ status: 403, body: { errcode: "M_FORBIDDEN", error: "private" } }, "M_FORBIDDEN"],
        [{ status: 404, body: { errcode: "M_UNRECOGNIZED", error: "private" } }, "M_UNRECOGNIZED"],
        // Server text that does not look like a Matrix code is never printed.
        [{ status: 400, body: { errcode: "private text", error: "private" } }, "http_400"],
    ] as const) {
        const { code: printed, transient } = await failure(served);
        assert.deepEqual([printed, transient], [code, false], code);
    }
    const invalid = await failed("invalid");
    assert.ok(isRequestFailure(invalid));
    assert.deepEqual(matrixFailure(invalid), {
        code: "unknown",
        transient: false,
        tokenRejected: false,
        softLogout: false,
    });
    // Never passes, whatever its code or status: an error that did not come from a request of an agent client, such
    // as the service's own homeserver calls (provisioning), the microVM's socket or a local error.
    for (const [error, code] of [
        [new Error("matrix_502"), "matrix_502"],
        [new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }), "unknown"],
        [Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
        [{ statusCode: 502, body: "<html>secret</html>" }, "http_502"],
        [Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }), "unknown"],
        [new Error("private local failure"), "unknown"],
        [undefined, "unknown"],
    ] as const)
        assert.deepEqual(matrixFailure(error), { code, transient: false, tokenRejected: false, softLogout: false });
});

void test("every Matrix failure line of a started client ends with its agent, and its outage is reported", async (t) => {
    // The SDK pauses 5 to 15 s between sync attempts; its timer stays parked.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const log = lines(t);
    homeserver(t, (_method, route) =>
        route.endsWith("/whoami")
            ? { body: { user_id: "@bot:test" } }
            : route.endsWith("/m.direct")
              ? { status: 404, body: { errcode: "M_NOT_FOUND" } }
              : route.endsWith("/joined_rooms")
                ? { body: { joined_rooms: [] } }
                : { network: "ECONNREFUSED" },
    );
    const client = new AgentMatrixClient("https://private.invalid", "private-token");
    client.agentId = AGENT;
    t.after(() => client.stop());
    await client.start();
    await until(() => log.errors.some((line) => line[1] === "sync_loop"), "the SDK sync loop logged its failure");
    client.stop();
    assert.deepEqual(log.errors, [
        ["Matrix client operation failed", "direct_map", "M_NOT_FOUND", AGENT],
        ["Matrix client operation failed", "sync", "ECONNREFUSED", AGENT],
        ["Agent sync failing", AGENT, "ECONNREFUSED", "attempts=1", "duration=0s"],
        ["Matrix client operation failed", "sync_loop", "unknown", AGENT],
    ]);
    // Without an agent (as before) nothing is appended.
    const plain = new AgentMatrixClient("https://private.invalid", "private-token");
    await assert.rejects(plain.doRequest("GET", "/_matrix/client/v3/sync"));
    assert.deepEqual(log.errors.at(-1), ["Matrix client operation failed", "sync", "ECONNREFUSED"]);
    // Nothing printed carries the token, the homeserver or a Matrix ID.
    const printed = JSON.stringify([...log.errors, ...log.infos]);
    for (const secret of ["private-token", "private.invalid", "@bot:test"]) assert.ok(!printed.includes(secret));
});

void test("an outage is logged at its first failure, at most once a minute, and when a batch is acknowledged", async (t) => {
    const log = lines(t);
    let answer: Answer = { network: "ETIMEDOUT" };
    homeserver(t, () => answer);
    const client = new TestClient("https://private.invalid", "private-token");
    client.agentId = AGENT;
    for (const [at, code] of [
        [0, "ETIMEDOUT"],
        [10, "ETIMEDOUT"],
        [59, "ECONNREFUSED"],
        [61, "ECONNREFUSED"],
        [90, "http_502"],
        [125, "http_502"],
    ] as const) {
        client.now = at * 1000;
        answer = code === "http_502" ? { status: 502, body: "<html></html>" } : { network: code };
        await assert.rejects(client.poll("cursor"));
    }
    const failing = log.errors.filter((line) => line[0] === "Agent sync failing");
    assert.deepEqual(failing, [
        ["Agent sync failing", AGENT, "ETIMEDOUT", "attempts=1", "duration=0s"],
        ["Agent sync failing", AGENT, "ECONNREFUSED", "attempts=4", "duration=61s"],
        ["Agent sync failing", AGENT, "http_502", "attempts=6", "duration=125s"],
    ]);
    // A long-poll that answers does not end the outage: the acknowledged batch does.
    answer = { body: { next_batch: "after" } };
    client.now = 130_000;
    await client.poll("cursor");
    assert.deepEqual(log.infos, []);
    await client.run({ next_batch: "after" });
    assert.deepEqual(log.infos, [["Agent sync resumed", AGENT, "attempts=6", "duration=130s"]]);
    // The next outage starts its own count.
    answer = { network: "ECONNRESET" };
    client.now = 131_000;
    await assert.rejects(client.poll("cursor"));
    assert.deepEqual(log.errors.at(-1), ["Agent sync failing", AGENT, "ECONNRESET", "attempts=1", "duration=0s"]);
});

void test("a sync that stops for a failed admission says so; a requested stop does not", async (t) => {
    const log = lines(t);
    for (const decisions of [false, true]) {
        const client = new TestClient("https://private.invalid", "private-token");
        client.agentId = AGENT;
        client.decisionsEnabled = decisions;
        client.on("room.message", () => {
            throw new Error("sqlite_failure");
        });
        await assert.rejects(
            client.run(
                timeline("!dm:test", {
                    event_id: "$x",
                    sender: "@owner:test",
                    type: "m.room.message",
                    content: { msgtype: "m.text", body: "x" },
                }),
            ),
        );
        assert.deepEqual(log.errors.at(-1), [
            "Agent sync stopped",
            AGENT,
            decisions ? "matrix_event_admission_failed" : "unknown",
        ]);
    }
    const before = log.errors.length;
    const stopped = new TestClient("https://private.invalid", "private-token");
    stopped.agentId = AGENT;
    stopped.on("room.message", () => stopped.stop());
    await assert.rejects(
        stopped.run(
            timeline("!dm:test", {
                event_id: "$y",
                sender: "@owner:test",
                type: "m.room.message",
                content: { msgtype: "m.text", body: "y" },
            }),
        ),
        /matrix_sync_interrupted_by_stop/,
    );
    assert.equal(log.errors.length, before);
});

void test("an interrupted turn names its agent after its other fields", async (t) => {
    const log = lines(t);
    const dir = mkdtempSync(path.join(tmpdir(), "sync-resilience-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    t.after(() => store.close());
    const created = store.create("@owner:test", "key", "Agent", "");
    store.token(created.id, "fixture");
    store.room(created.id, "!dm:test");
    const agent = store.get(created.id)!;
    store.admit(agent, "$pending", "olá");
    const manager = new AgentManager(
        { homeserver: "https://invalid.test", serverName: "test", adminToken: "", stateDir: dir, model: "faux-1" },
        store,
    );
    t.after(() => manager.close());
    const bot = new AgentMatrixClient("https://invalid.test", "fixture");
    const members = t.mock.method(bot, "getJoinedRoomMembers", () =>
        Promise.reject(Object.assign(new Error(), { code: "ECONNRESET" })),
    );
    await manager.drain(agent, bot);
    // A configuration or credential failure keeps its code right after the text, as before, and the agent comes last.
    members.mock.mockImplementation(() => Promise.reject(new Error("turn failed: model_credential_invalid")));
    await manager.drain(agent, bot);
    assert.deepEqual(log.errors, [
        ["Agent turn interrupted", agent.id],
        ["Agent turn interrupted", "model_credential_invalid", agent.id],
    ]);
});

for (const decisions of [false, true])
    void test(`a failed encryption request after a batch does not stop the sync and is sent again after the next batch (decisions ${decisions ? "on" : "off"})`, async (t) => {
        const log = lines(t);
        // The server holds no one-time key of the bot: the crypto machine uploads new ones after each batch.
        const batch = (n: number, eventId: string): object => ({
            next_batch: `s${n}`,
            device_one_time_keys_count: { signed_curve25519: 0 },
            rooms: { join: { [DM]: { timeline: { events: [text(eventId)] } } } },
        });
        const server = botHomeserver(t, {
            sync: (n) => (n === 0 ? { body: batch(1, "$one") } : n === 1 ? { body: batch(2, "$two") } : "hold"),
            // The first upload (at start) passes; the one after the first batch finds the homeserver gone.
            special: (_method, route) =>
                route.endsWith("/keys/upload") && server.uploads.length === 2 ? { network: "ECONNREFUSED" } : undefined,
        });
        const client = encryptedClient(t);
        client.decisionsEnabled = decisions;
        const admitted: string[] = [];
        const acknowledged: string[] = [];
        client.on("room.message", (_roomId: string, event: SharedMessage) => admitted.push(event.event_id));
        client.afterSync = (synced) => acknowledged.push(synced.next_batch);
        await client.start();
        await until(() => server.since.length === 3, "the third long-poll is in flight");
        client.stop();
        // No event skipped or repeated, both batches acknowledged, and the cursor saved after each.
        assert.deepEqual(admitted, ["$one", "$two"]);
        assert.deepEqual(acknowledged, ["s1", "s2"]);
        assert.deepEqual(server.since, [undefined, "s1", "s2"]);
        assert.equal(await client.storageProvider.getSyncToken(), "s2");
        // The machine handed the failed upload out again after the next batch, with the same one-time keys.
        assert.equal(server.uploads.length, 3);
        const failed = oneTimeKeys(server.uploads[1]);
        assert.ok(failed.length > 0);
        assert.ok(failed.every((id) => oneTimeKeys(server.uploads[2]).includes(id)));
        assert.deepEqual(log.errors, [
            ["Matrix client operation failed", "direct_map", "M_NOT_FOUND", AGENT],
            ["Matrix client operation failed", "http", "ECONNREFUSED", AGENT],
            ["Agent crypto requests failing", AGENT, "ECONNREFUSED", "attempts=1", "duration=0s"],
        ]);
        assert.deepEqual(log.infos, [["Agent crypto requests resumed", AGENT, "attempts=1", "duration=0s"]]);
    });

void test("any failed encryption request leaves the batch acknowledged; a local crypto error still stops the sync", async (t) => {
    const log = lines(t);
    let failure: unknown;
    // Bound by each client below when it is created, in place of the SDK's method.
    t.mock.method(CryptoClient.prototype, "updateSyncData", async () => {
        throw failure;
    });
    let answer: Answer = "hold";
    homeserver(t, () => answer);
    for (const [served, code] of [
        [{ network: "ETIMEDOUT" }, "ETIMEDOUT"],
        [{ status: 502, body: "<html></html>" }, "http_502"],
        [{ status: 400, body: { errcode: "M_INVALID_PARAM", error: "private" } }, "M_INVALID_PARAM"],
        [{ status: 401, body: { errcode: "M_UNKNOWN_TOKEN", error: "private" } }, "M_UNKNOWN_TOKEN"],
    ] as const) {
        const client = encryptedClient(t);
        answer = served;
        failure = await client.doRequest("POST", "/_matrix/client/v3/keys/upload", null, {}).catch((e: unknown) => e);
        let acknowledged = 0;
        client.afterSync = () => {
            acknowledged++;
        };
        await client.run(timeline(DM, text("$x")));
        assert.equal(acknowledged, 1, code);
        assert.deepEqual(log.errors.at(-1), [
            "Agent crypto requests failing",
            AGENT,
            code,
            "attempts=1",
            "duration=0s",
        ]);
    }
    // The crypto machine or its store failing locally: the batch is not acknowledged and the sync stops, as before.
    const client = encryptedClient(t);
    const stop = t.mock.method(client, "stop");
    failure = new Error("local crypto store failure");
    let acknowledged = 0;
    client.afterSync = () => {
        acknowledged++;
    };
    await assert.rejects(client.run(timeline(DM, text("$y"))), /local crypto store failure/);
    assert.equal(acknowledged, 0);
    assert.equal(stop.mock.callCount(), 1);
    assert.deepEqual(log.errors.at(-1), ["Agent sync stopped", AGENT, "unknown"]);
});

const queried = (queries: unknown[], user: string): boolean =>
    queries.some((query) => Object.hasOwn((query as { device_keys?: object }).device_keys ?? {}, user));
const agentLines = (logged: unknown[][]): unknown[][] =>
    logged.filter((line) => typeof line[0] === "string" && line[0].startsWith("Agent "));

/** The part of the SDK's crypto binding that plays the owner's device. */
interface OwnerDevice {
    outgoingRequests(): Promise<{ type: number; body: string }[]>;
    receiveSyncChanges(toDevice: string, lists: unknown, counts: object, fallbackKeys: string[]): Promise<string>;
    decryptRoomEvent(event: string, roomId: unknown): Promise<{ event: string }>;
    close(): void;
}
const olm = createRequire(createRequire(import.meta.url).resolve("matrix-bot-sdk"))(
    "@matrix-org/matrix-sdk-crypto-nodejs",
) as {
    OlmMachine: { initialize(...args: unknown[]): Promise<OwnerDevice> };
    UserId: new (id: string) => unknown;
    DeviceId: new (id: string) => unknown;
    RoomId: new (id: string) => unknown;
    DeviceLists: new (changed: unknown[], left: unknown[]) => unknown;
};

void test("a reply fails while its room key cannot be shared, also after a batch with failed crypto requests, and the key goes out before it", async (t) => {
    const log = lines(t);
    // A real device of the owner, with a one-time key, to share the room key with.
    const dir = mkdtempSync(path.join(tmpdir(), "sync-resilience-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const owner = await olm.OlmMachine.initialize(
        new olm.UserId(OWNER),
        new olm.DeviceId("OWNERDEV"),
        path.join(dir, "owner"),
        "",
        0 /* StoreType.Sqlite */,
    );
    t.after(() => owner.close());
    const keys = JSON.parse(
        (await owner.outgoingRequests()).find((request) => request.type === 0 /* RequestType.KeysUpload */)!.body,
    ) as { device_keys: object; one_time_keys: Record<string, object> };
    const [keyId, oneTimeKey] = Object.entries(keys.one_time_keys)[0];
    const down = new Set<string>();
    const shared: { messages: Record<string, Record<string, object>> }[] = [];
    const server = botHomeserver(t, {
        sync: () => "hold",
        devices: { [OWNER]: { OWNERDEV: keys.device_keys } },
        special: (_method, route, body) => {
            if ([...down].some((part) => route.includes(part))) return { network: "ECONNREFUSED" };
            if (route.endsWith("/joined_members")) return { body: { joined: { [BOT]: {}, [OWNER]: {} } } };
            if (route.endsWith("/keys/claim"))
                return { body: { one_time_keys: { [OWNER]: { OWNERDEV: { [keyId]: oneTimeKey } } }, failures: {} } };
            if (route.includes("/sendToDevice/")) shared.push(body as (typeof shared)[number]);
            return undefined;
        },
    });
    const client = encryptedClient(t);
    await client.start();
    // As the service sends a reply: encrypt it for the room, then put the event in the room.
    const reply = async (): Promise<object> => {
        const encrypted = await client.crypto.encryptRoomEvent(DM, "m.room.message", {
            msgtype: "m.text",
            body: "olá",
        });
        await client.doRequest(
            "PUT",
            `/_matrix/client/v3/rooms/${encodeURIComponent(DM)}/send/m.room.encrypted/reply`,
            null,
            encrypted,
        );
        return encrypted;
    };
    const refused = (error: unknown): boolean => matrixFailure(error).code === "ECONNREFUSED";
    // The owner's device keys, a one-time key of that device, and the room key sent to it: while any of these
    // requests fails, the reply fails with it.
    for (const part of ["/keys/query", "/keys/claim", "/sendToDevice/"]) {
        down.add(part);
        await assert.rejects(reply(), refused, part);
        down.delete(part);
    }
    // A batch whose crypto requests fail is acknowledged (A), and the reply still fails while they do.
    down.add("/keys/").add("/sendToDevice/");
    let acknowledged = 0;
    client.afterSync = () => {
        acknowledged++;
    };
    // The server holds no one-time key of the bot: the machine uploads new ones after the batch.
    await client.run({ next_batch: "s1", device_one_time_keys_count: { signed_curve25519: 0 } } as SharingSync);
    assert.equal(acknowledged, 1);
    await assert.rejects(reply(), refused);
    down.clear();
    assert.ok(!server.calls.some((call) => call.includes("/send/m.room.encrypted/")), "no reply went out");
    assert.equal(shared.length, 0, "no room key reached the owner's device");
    // Back: the room key goes to the owner's device first, then the reply, which that device can read.
    const back = server.calls.length;
    const encrypted = await reply();
    const after = server.calls.slice(back);
    const key = after.findIndex((call) => call.includes("/sendToDevice/"));
    assert.ok(key !== -1 && key < after.findIndex((call) => call.includes("/send/m.room.encrypted/")));
    await owner.receiveSyncChanges(
        JSON.stringify(
            shared.map(({ messages }) => ({
                type: "m.room.encrypted",
                sender: BOT,
                content: messages[OWNER].OWNERDEV,
            })),
        ),
        new olm.DeviceLists([], []),
        {},
        [],
    );
    const event = {
        type: "m.room.encrypted",
        event_id: "$reply",
        sender: BOT,
        origin_server_ts: 1,
        content: encrypted,
    };
    const read = await owner.decryptRoomEvent(JSON.stringify(event), new olm.RoomId(DM));
    assert.equal((JSON.parse(read.event) as { content: { body: string } }).content.body, "olá");
    assert.deepEqual(agentLines(log.errors), [
        ["Agent crypto requests failing", AGENT, "ECONNREFUSED", "attempts=1", "duration=0s"],
    ]);
});

void test("a failed request of the SDK's crypto tracking does not end the process and is redone after the next batch", async (t) => {
    const log = lines(t);
    const rejections = unhandled(t);
    let membersDown = true;
    const members = "/rooms/!shared%3Atest/members";
    const server = botHomeserver(t, {
        sync: () => "hold",
        special: (_method, route) => (membersDown && route.includes(members) ? { network: "ECONNREFUSED" } : undefined),
    });
    const client = encryptedClient(t);
    await client.start();
    // The bot joins an encrypted room while the homeserver drops the requests for the room's members.
    client.emit("room.join", SHARED, {});
    await until(() => agentLines(log.errors).length > 0, "the failed tracking was logged");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(rejections, []);
    assert.deepEqual(agentLines(log.errors), [
        ["Agent crypto tracking failed", AGENT, "room_join", "ECONNREFUSED", "retrying_after_next_sync"],
    ]);
    // The homeserver is back: the next acknowledged batch tracks the room's members again. The machine then waits up
    // to 5 s for the new member's keys (matrix-sdk-crypto), and asks for them in the batch after it.
    membersDown = false;
    assert.ok(!queried(server.queries, OWNER));
    await client.run({ next_batch: "s1" });
    for (let n = 0; n < 300 && log.infos.length === 0; n++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(log.infos, [["Agent crypto tracking recovered", AGENT, "room_join"]]);
    await client.run({ next_batch: "s2" });
    assert.ok(queried(server.queries, OWNER));
    // One request per membership (join, invite) in each attempt.
    assert.equal(server.calls.filter((call) => call.includes(members)).length, 4);
    assert.equal(agentLines(log.errors).length, 1);
    assert.deepEqual(rejections, []);
});

void test("crypto tracking waits once per room, at most 100 rooms and 10 retries, and drops local failures at once", async (t) => {
    const log = lines(t);
    const rejections = unhandled(t);
    let failure: unknown;
    const events: string[] = [];
    const joins: string[] = [];
    // Bound by the client below when it is created, in place of the SDK's methods.
    t.mock.method(CryptoClient.prototype, "updateSyncData", async () => {});
    t.mock.method(CryptoClient.prototype, "onRoomEvent", async (roomId: string) => {
        events.push(roomId);
        throw failure;
    });
    t.mock.method(CryptoClient.prototype, "onRoomJoin", async (roomId: string) => {
        joins.push(roomId);
        throw failure;
    });
    homeserver(t, () => ({ network: "ECONNRESET" }));
    const client = encryptedClient(t);
    failure = await client.doRequest("POST", "/_matrix/client/v3/keys/claim", null, {}).catch((e: unknown) => e);
    const member = (n: number): object => ({
        event_id: `$member${n}`,
        type: "m.room.member",
        state_key: `@user${n}:test`,
        sender: `@user${n}:test`,
        content: { membership: "join" },
    });
    const tally = (): Record<string, number> => {
        const counts: Record<string, number> = {};
        for (const line of agentLines(log.errors)) counts[String(line.at(-1))] = (counts[String(line.at(-1))] ?? 0) + 1;
        return counts;
    };
    // Two failed events in each of 101 rooms: one line per kept room, and one per failure of the 101st, not kept.
    for (let n = 0; n < 202; n++) client.emit("room.event", `!room${n % 101}:test`, member(n));
    await until(() => events.length === 202, "every listener call ran");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(tally(), { retrying_after_next_sync: 100, dropped: 2 });
    assert.deepEqual(agentLines(log.errors)[0], [
        "Agent crypto tracking failed",
        AGENT,
        "room_event",
        "ECONNRESET",
        "retrying_after_next_sync",
    ]);
    // Each acknowledged batch tracks the waiting rooms again; the tenth failed retry gives a room up.
    for (let batch = 1; batch <= 11; batch++) {
        await client.run({ next_batch: `s${batch}` });
        await until(() => joins.length === 100 * Math.min(batch, 10), `retry ${batch} ran`);
        await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(joins.length, 1000);
    assert.equal(new Set(joins).size, 100);
    assert.deepEqual(tally(), { retrying_after_next_sync: 100, dropped: 102 });
    // A local failure (the crypto machine or its store) would only repeat: it is dropped at once.
    failure = new Error("private local failure");
    client.emit("room.join", SHARED);
    await until(() => agentLines(log.errors).length === 203, "the local failure was logged");
    assert.deepEqual(agentLines(log.errors).at(-1), [
        "Agent crypto tracking failed",
        AGENT,
        "room_join",
        "unknown",
        "dropped",
    ]);
    await client.run({ next_batch: "s12" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(joins.length, 1001);
    assert.deepEqual(log.infos, []);
    assert.deepEqual(rejections, []);
});

void test("a failed update of the SDK's direct-room map after an invite is logged and does not end the process", async (t) => {
    const log = lines(t);
    const rejections = unhandled(t);
    const calls = homeserver(t, (_method, route) =>
        route.endsWith("/account/whoami") ? { body: { user_id: BOT } } : { status: 502, body: "<html></html>" },
    );
    const client = new AgentMatrixClient("https://private.invalid", "private-token");
    client.agentId = AGENT;
    client.emit("room.invite", "!invite:test", {
        type: "m.room.member",
        sender: OWNER,
        state_key: BOT,
        content: { membership: "invite", is_direct: true },
    });
    await until(() => agentLines(log.errors).length > 0, "the failure was logged");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(rejections, []);
    assert.ok(calls.some((call) => call.startsWith("PUT ") && call.endsWith("/account_data/m.direct")));
    assert.deepEqual(agentLines(log.errors), [["Agent direct map update failed", AGENT, "http_502"]]);
});

/** The service's manager with real Matrix clients; the pauses between recovery attempts are recorded, not waited. */
class RecoveringManager extends AgentManager {
    public readonly clients: AgentMatrixClient[] = [];
    public readonly pauses: number[] = [];
    public wait = false;
    public microVm?: FirecrackerMachine;
    protected override machine(): FirecrackerMachine | undefined {
        return this.microVm;
    }
    protected override createClient(token: string, folder: string): AgentMatrixClient {
        const client = super.createClient(token, folder);
        this.clients.push(client);
        return client;
    }
    protected override startRetryPause(ms: number, signal: AbortSignal): Promise<unknown> {
        this.pauses.push(ms);
        return this.wait ? super.startRetryPause(ms, signal) : Promise.resolve();
    }
}

/** An agent with a token and a direct room, as recovery finds it when the service starts, and its manager. */
function recovery(t: TestContext): { manager: RecoveringManager; store: AgentStore; agent: Agent } {
    const dir = mkdtempSync(path.join(tmpdir(), "sync-resilience-"));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const created = store.create(OWNER, "key", "Agent", "");
    store.token(created.id, "private-token");
    store.room(created.id, DM);
    const manager = new RecoveringManager(
        { homeserver: "https://private.invalid", serverName: "test", adminToken: "", stateDir: dir, model: "faux-1" },
        store,
    );
    t.after(async () => {
        await manager.close();
        await Promise.all(manager.clients.map((client) => closeMachine(client)));
        store.close();
        rmSync(dir, { recursive: true, force: true });
    });
    return { manager, store, agent: store.get(created.id)! };
}

const startLines = (logged: unknown[][]): unknown[][] =>
    logged.filter((line) => line[0] === "Agent start failed" || line[0] === "Agent started");

void test("a recovery that starts at the first attempt says so too, so a restart shows every agent that came back", async (t) => {
    const log = lines(t);
    const { manager, agent } = recovery(t);
    botHomeserver(t, { sync: () => "hold" });
    await manager.recover(agent);
    assert.deepEqual(startLines(log.errors), []);
    const started = startLines(log.infos);
    assert.equal(started.length, 1);
    assert.deepEqual(started[0].slice(0, 3), ["Agent started", agent.id, "attempts=1"]);
    assert.match(String(started[0][3]), /^duration=\d+s$/);
});

void test("recovery that cannot reach the homeserver tries again after 5, 10, 20, 40 and then 60 s, and starts once it answers", async (t) => {
    const log = lines(t);
    const { manager, store, agent } = recovery(t);
    // The first seven attempts find the homeserver gone: every request fails, as when Synapse is down.
    const server = botHomeserver(t, {
        sync: () => "hold",
        special: () => (manager.clients.length < 8 ? { network: "ECONNREFUSED" } : undefined),
    });
    const bot = await manager.recover(agent);
    assert.equal(store.get(agent.id)!.status, "ready");
    assert.equal(bot, manager.clients[7]);
    assert.deepEqual(manager.pauses, [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
    const failed = startLines(log.errors);
    assert.equal(failed.length, 7);
    assert.deepEqual(failed[0], ["Agent start failed", agent.id, "ECONNREFUSED", "attempts=1", "retry_in=5s"]);
    assert.deepEqual(failed[6], ["Agent start failed", agent.id, "ECONNREFUSED", "attempts=7", "retry_in=60s"]);
    // Eight real clients take a moment: the duration is whole seconds since the first attempt.
    const started = startLines(log.infos);
    assert.equal(started.length, 1);
    assert.deepEqual(started[0].slice(0, 3), ["Agent started", agent.id, "attempts=8"]);
    assert.match(String(started[0][3]), /^duration=\d+s$/);
    // The started client syncs.
    await until(() => server.since.length === 1, "the long-poll is in flight");
});

void test("recovery also tries again on a status from a proxy in front of the homeserver and on any network or TLS failure", async (t) => {
    const log = lines(t);
    const { manager, store, agent } = recovery(t);
    // One failure per attempt where the homeserver itself never answers with a Matrix error.
    const failures: Answer[] = [
        { status: 403, body: "<html>barrier</html>" },
        { status: 404, body: "" },
        { network: "ECONNABORTED" },
        { network: "CERT_HAS_EXPIRED" },
        { network: "ERR_SOMETHING_ELSE" },
    ];
    botHomeserver(t, {
        sync: () => "hold",
        special: (_method, route) =>
            route.endsWith("/joined_rooms") ? failures[manager.clients.length - 1] : undefined,
    });
    await manager.recover(agent);
    assert.equal(store.get(agent.id)!.status, "ready");
    assert.equal(manager.clients.length, 6);
    assert.deepEqual(manager.pauses, [5_000, 10_000, 20_000, 40_000, 60_000]);
    assert.deepEqual(
        startLines(log.errors).map((line) => line[2]),
        ["http_403", "http_404", "ECONNABORTED", "CERT_HAS_EXPIRED", "unknown"],
    );
    assert.deepEqual(
        startLines(log.infos).map((line) => line.slice(0, 3)),
        [["Agent started", agent.id, "attempts=6"]],
    );
});

void test("a failed start closes its crypto machine, and the next attempt opens the same crypto store", async (t) => {
    const log = lines(t);
    const { manager, agent } = recovery(t);
    // The homeserver answers until the machine's first key upload, which gets a 502 from a proxy.
    botHomeserver(t, {
        sync: () => "hold",
        special: (_method, route) =>
            route.endsWith("/keys/upload") && manager.clients.length === 1 ? { status: 502, body: "" } : undefined,
    });
    await manager.recover(agent);
    assert.equal(manager.clients.length, 2);
    assert.deepEqual(startLines(log.errors), [
        ["Agent start failed", agent.id, "http_502", "attempts=1", "retry_in=5s"],
    ]);
    const machine = (client: AgentMatrixClient): { outgoingRequests(): Promise<unknown[]> } =>
        (client.crypto as unknown as { engine: { machine: { outgoingRequests(): Promise<unknown[]> } } }).engine
            .machine;
    // The native binding prints a panic message for the closed machine and throws.
    await assert.rejects(machine(manager.clients[0]).outgoingRequests(), /closed/);
    assert.ok(Array.isArray(await machine(manager.clients[1]).outgoingRequests()));
});

void test("recovery fails at once, as before, on a Matrix error of the homeserver, provisioning, a microVM failure or a local error", async (t) => {
    const log = lines(t);
    let answer: Answer | undefined;
    botHomeserver(t, {
        sync: () => "hold",
        special: (_method, route) => (route.endsWith("/joined_rooms") ? answer : undefined),
    });
    for (const [served, code] of [
        [{ status: 401, body: { errcode: "M_UNKNOWN_TOKEN", error: "private", soft_logout: true } }, "M_UNKNOWN_TOKEN"],
        [{ status: 403, body: { errcode: "M_FORBIDDEN", error: "private" } }, "M_FORBIDDEN"],
        [{ status: 404, body: { errcode: "M_UNRECOGNIZED", error: "private" } }, "M_UNRECOGNIZED"],
    ] as const) {
        answer = served;
        const { manager, store, agent } = recovery(t);
        await assert.rejects(manager.recover(agent));
        assert.equal(store.get(agent.id)!.status, "failed");
        assert.deepEqual(manager.pauses, []);
        assert.deepEqual(startLines(log.errors).at(-1), ["Agent start failed", agent.id, code, "attempts=1"]);
    }
    answer = undefined;
    // An agent without a Matrix user yet: the service's provisioning request fails (here with a 502).
    {
        const { manager, store } = recovery(t);
        const fresh = store.get(store.create(OWNER, "other", "Fresh", "").id)!;
        t.mock.method(manager, "matrixRequest", async () => {
            throw new Error("matrix_502");
        });
        await assert.rejects(manager.recover(fresh), /matrix_502/);
        assert.equal(store.get(fresh.id)!.status, "failed");
        assert.deepEqual(manager.pauses, []);
        assert.deepEqual(startLines(log.errors).at(-1), ["Agent start failed", fresh.id, "matrix_502", "attempts=1"]);
    }
    // The microVM socket refusing the connection has a network code, but it is not the homeserver.
    {
        const { manager, store, agent } = recovery(t);
        manager.microVm = {
            ensure: () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })),
        } as unknown as FirecrackerMachine;
        await assert.rejects(manager.recover(agent));
        assert.equal(store.get(agent.id)!.status, "failed");
        assert.deepEqual(manager.pauses, []);
        assert.deepEqual(startLines(log.errors).at(-1), ["Agent start failed", agent.id, "ECONNREFUSED", "attempts=1"]);
    }
    // Creation does not wait either: its caller gets the failure at once.
    {
        answer = { network: "ECONNREFUSED" };
        const { manager, store, agent } = recovery(t);
        const before = startLines(log.errors).length;
        await assert.rejects(manager.ensure(agent));
        assert.equal(store.get(agent.id)!.status, "failed");
        assert.deepEqual(manager.pauses, []);
        assert.equal(startLines(log.errors).length, before);
    }
    // A local failure of the crypto store, with a code of its own.
    {
        answer = undefined;
        t.mock.method(CryptoClient.prototype, "prepare", async () => {
            throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        });
        const { manager, store, agent } = recovery(t);
        await assert.rejects(manager.recover(agent), /database is locked/);
        assert.equal(store.get(agent.id)!.status, "failed");
        assert.deepEqual(manager.pauses, []);
        assert.deepEqual(startLines(log.errors).at(-1), ["Agent start failed", agent.id, "unknown", "attempts=1"]);
    }
});

void test("shutdown ends the wait between recovery attempts at once, and the agent fails with the last error", async (t) => {
    lines(t);
    const { manager, store, agent } = recovery(t);
    botHomeserver(t, { sync: () => "hold", special: () => ({ network: "ECONNREFUSED" }) });
    manager.wait = true;
    const recovering = manager.recover(agent);
    await until(() => manager.pauses.length === 1, "the first pause began");
    const began = performance.now();
    await manager.close();
    await assert.rejects(recovering, (error: unknown) => matrixFailure(error).code === "ECONNREFUSED");
    assert.ok(performance.now() - began < 5_000);
    assert.equal(manager.clients.length, 1);
    assert.equal(store.get(agent.id)!.status, "failed");
});

/** A client whose wait after a rejected token is recorded, not waited. */
class TokenClient extends TestClient {
    public readonly pauses: number[] = [];
    protected override tokenPause(ms: number): Promise<unknown> {
        this.pauses.push(ms);
        return Promise.resolve();
    }
}

void test("a rejected token is said once per streak, and each /sync after it waits 5 minutes", async (t) => {
    const log = lines(t);
    const rejected = { status: 401, body: { errcode: "M_UNKNOWN_TOKEN", error: "private", soft_logout: true } };
    let answer: Answer = rejected;
    homeserver(t, () => answer);
    const client = new TokenClient("https://private.invalid", "private-token");
    client.agentId = AGENT;
    await assert.rejects(client.poll("cursor"));
    assert.deepEqual(agentLines(log.errors), [
        ["Agent sync failing", AGENT, "M_UNKNOWN_TOKEN", "attempts=1", "duration=0s"],
        ["Agent Matrix token rejected", AGENT, "M_UNKNOWN_TOKEN", "soft_logout=true", "retry_every=300s"],
    ]);
    assert.deepEqual(client.pauses, [300_000]);
    // The next attempt, 5 minutes later, adds a progress line but does not repeat the rejection.
    client.now = 300_000;
    await assert.rejects(client.poll("cursor"));
    assert.deepEqual(agentLines(log.errors).at(-1), [
        "Agent sync failing",
        AGENT,
        "M_UNKNOWN_TOKEN",
        "attempts=2",
        "duration=300s",
    ]);
    assert.equal(agentLines(log.errors).length, 3);
    assert.deepEqual(client.pauses, [300_000, 300_000]);
    // Other failures in the meantime do not wait 5 minutes.
    answer = { network: "ECONNRESET" };
    await assert.rejects(client.poll("cursor"));
    assert.deepEqual(client.pauses, [300_000, 300_000]);
    // The homeserver accepts the token again (a restore, a migration): the sync resumes, and a later rejection is
    // said again.
    answer = { body: { next_batch: "after" } };
    client.now = 600_000;
    await client.poll("cursor");
    await client.run({ next_batch: "after" });
    assert.deepEqual(log.infos, [["Agent sync resumed", AGENT, "attempts=3", "duration=600s"]]);
    answer = { status: 401, body: { errcode: "M_UNKNOWN_TOKEN", error: "private" } };
    client.now = 700_000;
    await assert.rejects(client.poll("cursor"));
    assert.deepEqual(agentLines(log.errors).at(-1), [
        "Agent Matrix token rejected",
        AGENT,
        "M_UNKNOWN_TOKEN",
        "soft_logout=false",
        "retry_every=300s",
    ]);
    // Neither the token nor the homeserver's text is printed.
    const printed = JSON.stringify([...log.errors, ...log.infos]);
    for (const secret of ["private-token", "private.invalid", '"private"']) assert.ok(!printed.includes(secret));
});

void test(
    "stop() ends the wait after a rejected token at once, and the sync loop ends without a retry",
    { timeout: 20_000 },
    async (t) => {
        const log = lines(t);
        // The SDK's own progress lines, to see its sync loop end.
        const sdk: string[] = [];
        const logger = { trace: quiet, debug: quiet, warn: quiet, error: logMatrixError };
        MatrixBotSdk.LogService.setLogger({
            ...logger,
            info: (_module: string, ...text: unknown[]) => sdk.push(text.join(" ")),
        });
        t.after(() => MatrixBotSdk.LogService.setLogger({ ...logger, info: quiet }));
        const calls = homeserver(t, (_method, route) =>
            route.endsWith("/whoami")
                ? { body: { user_id: BOT } }
                : route.endsWith("/m.direct")
                  ? { status: 404, body: { errcode: "M_NOT_FOUND" } }
                  : route.endsWith("/joined_rooms")
                    ? { body: { joined_rooms: [] } }
                    : { status: 401, body: { errcode: "M_UNKNOWN_TOKEN", error: "private" } },
        );
        const rejections = (): number => log.errors.filter((line) => line[0] === "Agent Matrix token rejected").length;
        // One /sync: without the abort, it would wait 5 minutes and the test would time out.
        const polled = new TestClient("https://private.invalid", "private-token");
        polled.agentId = AGENT;
        const polling = polled.poll("cursor");
        await until(() => rejections() === 1, "the rejection was logged");
        polled.stop();
        await assert.rejects(polling);
        // A started client: its loop ends at once, without the SDK's backoff or a second /sync.
        const client = new AgentMatrixClient("https://private.invalid", "private-token");
        client.agentId = AGENT;
        t.after(() => client.stop());
        await client.start();
        await until(() => rejections() === 2, "the started client's rejection was logged");
        client.stop();
        await until(() => sdk.includes("Client stop requested - cancelling sync"), "the sync loop ended");
        assert.equal(calls.filter((call) => call.endsWith("/sync")).length, 2);
        assert.ok(!log.errors.some((line) => line[1] === "sync_loop"));
    },
);
