/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import MatrixBotSdk, { MatrixClient, RustSdkCryptoStorageProvider, SimpleFsStorageProvider } from "matrix-bot-sdk";
import {
    canonicalJson,
    crossSigningRetryDelays,
    ensureCrossSigning,
    keepCrossSigning,
    publicKeyOf,
    signJson,
    verifyJson,
    type CrossSigningOptions,
    type CrossSigningRetries,
} from "./crossSigning.ts";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";
import { AgentManager, type AgentConfig } from "./matrix.ts";
import type { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { AgentStore } from "./store.ts";

type Json = Record<string, any>; // Fake homeserver payloads: shapes are asserted by the tests themselves.
type Answer = { status: number; body: any };

const queryPath = "/_matrix/client/v3/keys/query";
const identityPath = "/_matrix/client/v3/keys/device_signing/upload";
const signaturesPath = "/_matrix/client/v3/keys/signatures/upload";

// A verifier that shares no code with the module under test (ASCII keys only, SPKI instead of JWK).
function sorted(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sorted);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
        Object.keys(value)
            .sort()
            .map((key) => [key, sorted((value as Json)[key])]),
    );
}

function signedPart(object: Json): string {
    const rest = { ...object };
    delete rest.signatures;
    delete rest.unsigned;
    return JSON.stringify(sorted(rest));
}

function checks(object: Json, signature: string | undefined, publicKey: string): boolean {
    if (!signature) return false;
    const key = createPublicKey({
        key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKey, "base64")]),
        format: "der",
        type: "spki",
    });
    return verify(null, Buffer.from(signedPart(object)), key, Buffer.from(signature, "base64"));
}

const unpadded = (bytes: Buffer): string => bytes.toString("base64").replace(/=+$/u, "");
const only = (keys: Json): string => Object.values(keys)[0] as string;

function localDevice(userId: string, deviceId: string): { ed25519: string; keys: Json; privateKey: KeyObject } {
    const pair = generateKeyPairSync("ed25519");
    const ed25519 = unpadded(pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
    const keys: Json = {
        algorithms: ["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"],
        device_id: deviceId,
        keys: { [`curve25519:${deviceId}`]: "synthetic", [`ed25519:${deviceId}`]: ed25519 },
        user_id: userId,
    };
    const signature = unpadded(sign(null, Buffer.from(signedPart(keys)), pair.privateKey));
    keys.signatures = { [userId]: { [`ed25519:${deviceId}`]: signature } };
    return { ed25519, keys, privateKey: pair.privateKey };
}

/** The key endpoints of a homeserver, with the checks Synapse applies to cross-signing uploads. */
class FakeHomeserver {
    public readonly sessions = new Map<string, { userId: string; deviceId: string }>();
    public readonly devices = new Map<string, Json>();
    public readonly identities = new Map<string, Json>();
    public readonly calls: { path: string; token: string; body: any }[] = [];
    public readonly rooms = new Map<string, string[]>();
    public override?: (path: string, body: any) => Answer | undefined;
    private readonly oneTimeKeys = new Map<string, Json>();
    private readonly toDevice = new Map<string, Json[]>();
    private readonly changed = new Set<string>();

    public login(token: string, userId: string, deviceId: string): void {
        this.sessions.set(token, { userId, deviceId });
    }

    public device(userId: string, deviceId: string): Json {
        return this.devices.get(`${userId}|${deviceId}`)!;
    }

    public publish(userId: string, deviceId: string, keys: Json): void {
        this.devices.set(`${userId}|${deviceId}`, structuredClone(keys));
    }

    public writes(): string[] {
        return this.calls.map((call) => call.path).filter((p) => p === identityPath || p === signaturesPath);
    }

    public handle(method: string, route: string, token: string, body: any): Answer {
        this.calls.push({ path: route, token, body: structuredClone(body) });
        const forced = this.override?.(route, body);
        if (forced) return forced;
        const session = this.sessions.get(token);
        if (!session) return { status: 401, body: { errcode: "M_UNKNOWN_TOKEN", error: "unknown" } };
        const { userId, deviceId } = session;
        const ok = (answer: unknown = {}): Answer => ({ status: 200, body: answer });
        const missing: Answer = { status: 404, body: { errcode: "M_NOT_FOUND", error: "missing" } };
        if (route.endsWith("/account/whoami")) return ok({ user_id: userId, device_id: deviceId });
        if (route.endsWith("/account_data/m.direct")) return missing;
        if (route.endsWith("/joined_rooms")) return ok({ joined_rooms: [] });
        if (route.endsWith("/state/m.room.encryption/") || route.endsWith("/state/m.room.encryption"))
            return ok({ algorithm: "m.megolm.v1.aes-sha2" });
        if (route.includes("/state/m.room.history_visibility")) return ok({ history_visibility: "joined" });
        if (route.endsWith("/joined_members")) {
            const room = decodeURIComponent(route.split("/").at(-2)!);
            return ok({ joined: Object.fromEntries((this.rooms.get(room) ?? []).map((member) => [member, {}])) });
        }
        if (route.endsWith("/sync")) {
            const events = this.toDevice.get(`${userId}|${deviceId}`)?.splice(0) ?? [];
            return ok({
                next_batch: `batch${this.calls.length}`,
                to_device: { events },
                device_lists: { changed: [...this.changed], left: [] },
                device_one_time_keys_count: {
                    signed_curve25519: Object.keys(this.oneTimeKeys.get(`${userId}|${deviceId}`) ?? {}).length,
                },
            });
        }
        if (route.endsWith("/keys/upload")) {
            if (body.device_keys) this.publish(userId, deviceId, body.device_keys);
            const stored = { ...this.oneTimeKeys.get(`${userId}|${deviceId}`), ...body.one_time_keys };
            this.oneTimeKeys.set(`${userId}|${deviceId}`, stored);
            return ok({ one_time_key_counts: { signed_curve25519: Object.keys(stored).length } });
        }
        if (route.endsWith("/keys/claim")) {
            const claimed: Json = {};
            for (const [user, wanted] of Object.entries(body.one_time_keys as Json))
                for (const device of Object.keys(wanted)) {
                    const stored = this.oneTimeKeys.get(`${user}|${device}`) ?? {};
                    const [id] = Object.keys(stored);
                    if (!id) continue;
                    claimed[user] = { ...claimed[user], [device]: { [id]: stored[id] } };
                    delete stored[id];
                }
            return ok({ one_time_keys: claimed, failures: {} });
        }
        if (route.includes("/sendToDevice/")) {
            const type = decodeURIComponent(route.split("/").at(-2)!);
            for (const [user, targets] of Object.entries(body.messages as Json))
                for (const [device, content] of Object.entries(targets as Json)) {
                    const queue = this.toDevice.get(`${user}|${device}`) ?? [];
                    queue.push({ type, sender: userId, content });
                    this.toDevice.set(`${user}|${device}`, queue);
                }
            return ok();
        }
        if (route === queryPath) {
            const answer: Json = {
                device_keys: {},
                failures: {},
                master_keys: {},
                self_signing_keys: {},
                user_signing_keys: {},
            };
            for (const user of Object.keys(body.device_keys)) {
                answer.device_keys[user] = {};
                for (const [id, keys] of this.devices) {
                    const [owner, device] = id.split("|");
                    if (owner === user)
                        answer.device_keys[user][device] = { ...structuredClone(keys), unsigned: { name: "x" } };
                }
                const identity = this.identities.get(user);
                if (!identity) continue;
                answer.master_keys[user] = identity.master_key;
                if (identity.self_signing_key) answer.self_signing_keys[user] = identity.self_signing_key;
                if (user === userId && identity.user_signing_key)
                    answer.user_signing_keys[user] = identity.user_signing_key;
            }
            return ok(structuredClone(answer));
        }
        if (route === identityPath) {
            const current = this.identities.get(userId);
            // MSC3967: a first identity and an identical resend need no auth. Once a master key exists, Synapse asks
            // for it when any sent key differs from the stored one, and a missing stored key counts as different.
            const differs = Object.keys(body).some(
                (name) => JSON.stringify(sorted(current?.[name])) !== JSON.stringify(sorted(body[name])),
            );
            if (current && differs)
                return { status: 401, body: { session: "s", flows: [{ stages: ["m.login.password"] }], params: {} } };
            const master = only(body.master_key.keys);
            for (const key of [body.self_signing_key, body.user_signing_key])
                if (!checks(key, key.signatures[userId][`ed25519:${master}`], master))
                    return { status: 400, body: { errcode: "M_INVALID_SIGNATURE", error: "bad" } };
            this.identities.set(userId, structuredClone(body));
            this.changed.add(userId);
            return ok();
        }
        if (route === signaturesPath) {
            const failures: Json = {};
            for (const [user, objects] of Object.entries(body as Json))
                for (const [id, object] of Object.entries(objects as Json)) {
                    const stored = this.devices.get(`${user}|${id}`);
                    const selfSigning = only(this.identities.get(user)!.self_signing_key.keys);
                    const signature = (object as Json).signatures[user][`ed25519:${selfSigning}`];
                    // Synapse 1.165 skips a device that already has a signature under this key ID, whatever it is
                    // worth, and reports no failure.
                    if (user === userId && stored?.signatures[user][`ed25519:${selfSigning}`] !== undefined) continue;
                    if (
                        user !== userId ||
                        !stored ||
                        signedPart(stored) !== signedPart(object as Json) ||
                        !checks(object as Json, signature, selfSigning)
                    ) {
                        failures[user] = { [id]: { errcode: "M_INVALID_SIGNATURE" } };
                        continue;
                    }
                    stored.signatures[user][`ed25519:${selfSigning}`] = signature;
                    this.changed.add(user);
                }
            return ok({ failures });
        }
        return missing;
    }
}

const agentId = "00000000-0000-4000-8000-000000000001";
const userId = "@clawdia_00000000000040008000000000000001:test";
const deviceId = `CLAWDIA_${agentId}`;
const botToken = "synthetic-bot-token";

function fixture(t: TestContext) {
    const dir = mkdtempSync(path.join(tmpdir(), "cross-signing-"));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    t.after(() => {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const logs: string[] = [];
    for (const method of ["log", "warn", "error"] as const)
        t.mock.method(console, method, (...args: unknown[]) => void logs.push(args.map(String).join(" ")));
    const server = new FakeHomeserver();
    server.login(botToken, userId, deviceId);
    const device = localDevice(userId, deviceId);
    server.publish(userId, deviceId, device.keys);
    const options = (
        local = { deviceId: deviceId as string | undefined, ed25519: device.ed25519 as string | undefined },
    ): CrossSigningOptions => ({
        agentId,
        userId,
        deviceId,
        localDevice: local,
        store,
        request: async (endpoint, body) => server.handle("POST", endpoint, botToken, body),
    });
    const run = (local?: CrossSigningOptions["localDevice"]) => ensureCrossSigning(options(local));
    /** Run with retries on a clock that records each pause and ends it at once. */
    const keep = async (signal = new AbortController().signal) => {
        const pauses: number[] = [];
        const outcome = await keepCrossSigning(options(), { signal, wait: async (ms) => void pauses.push(ms) });
        return { outcome, pauses };
    };
    const changes = (): number => Number(store.database.prepare("SELECT total_changes() AS n").get()!.n);
    /** No seed or token may reach any log line. */
    const assertQuiet = (): void => {
        const seeds = store.crossSigningSeeds(agentId);
        for (const secret of [botToken, seeds?.master, seeds?.selfSigning, seeds?.userSigning])
            if (secret) assert.ok(!logs.join("\n").includes(secret));
    };
    return { dir, store, server, device, options, run, keep, changes, logs, assertQuiet };
}

void test("canonical JSON follows the Matrix rules", () => {
    assert.equal(canonicalJson({}), "{}");
    assert.equal(canonicalJson({ two: "Two", one: 1 }), '{"one":1,"two":"Two"}');
    assert.equal(
        canonicalJson({ b: [{ z: true, a: null }], a: { d: -0, c: 1e10 }, skipped: undefined }),
        '{"a":{"c":10000000000,"d":0},"b":[{"a":null,"z":true}]}',
    );
    assert.equal(canonicalJson({ 本: 2, 日: 1 }), '{"日":1,"本":2}');
    // Code point order: U+FF01 sorts before U+10000, although its UTF-16 unit is larger than the surrogate.
    assert.equal(canonicalJson({ "\u{10000}": 1, "！": 2 }), '{"！":2,"\u{10000}":1}');
    assert.equal(canonicalJson({ a: 'line\n"quoted"\u0001' }), '{"a":"line\\n\\"quoted\\"\\u0001"}');
    for (const value of [1.5, 2 ** 53, Number.NaN, 1n, () => 0, [undefined]])
        assert.throws(() => canonicalJson({ value }), /not_canonical_json/);
});

void test("signing matches the Matrix specification vectors and ignores signatures and unsigned", () => {
    const seed = "YJDBA9Xnr2sVqXD9Vj7XVUnmFZcZrlw8Md7kMW+3XA1";
    assert.equal(
        signJson({}, seed),
        "K8280/U9SSy9IVtjBuVeLr+HpOB4BQFWbg+UZaADMtTdGYI7Geitb76LTrr5QV/7Xg4ahLwYGYZzuHGZKM5ZAQ",
    );
    const object = { one: 1, two: "Two" };
    const signature = "KqmLSbO39/Bzb0QIYE82zqLwsA+PDzYIpIRA2sRQ4sL53+sN6/fpNSoqE7BP7vBZhG6kYdD13EIMJpvhJI+6Bw";
    assert.equal(signJson({ ...object, signatures: { other: {} }, unsigned: { age: 1 } }, seed), signature);
    const publicKey = publicKeyOf(seed);
    assert.match(publicKey, /^[A-Za-z0-9+/]{43}$/);
    assert.ok(checks(object, signature, publicKey));
    assert.ok(verifyJson({ ...object, unsigned: { age: 2 } }, signature, publicKey));
    assert.ok(!verifyJson({ ...object, one: 2 }, signature, publicKey));
    assert.ok(!verifyJson(object, signature, publicKeyOf(unpadded(Buffer.alloc(32, 7)))));
    for (const broken of [undefined, "", "AAAA", 5]) assert.ok(!verifyJson(object, broken, publicKey));
    assert.ok(!verifyJson(object, signature, "short"));
});

void test("a first run stores the identity before uploading it, signs the device, then writes nothing", async (t) => {
    const { dir, store, server, device, run, changes, logs, assertQuiet } = fixture(t);
    const storedAtUpload: unknown[] = [];
    server.override = (route) => {
        if (route === identityPath) storedAtUpload.push(store.crossSigningSeeds(agentId));
        return undefined;
    };
    assert.equal(await run(), "published");
    assert.deepEqual(
        server.calls.map((call) => call.path),
        [queryPath, identityPath, signaturesPath, queryPath],
    );
    assert.deepEqual(server.calls[3].body, server.calls[0].body);
    assert.deepEqual(server.calls[0].body, { device_keys: { [userId]: [] } });
    const seeds = store.crossSigningSeeds(agentId)!;
    assert.deepEqual(storedAtUpload, [seeds]);
    assert.equal(new Set([seeds.master, seeds.selfSigning, seeds.userSigning]).size, 3);
    for (const seed of [seeds.master, seeds.selfSigning, seeds.userSigning]) assert.match(seed, /^[A-Za-z0-9+/]{43}$/);

    const identity = server.calls[1].body;
    assert.deepEqual(Object.keys(identity).sort(), ["master_key", "self_signing_key", "user_signing_key"]);
    const master = only(identity.master_key.keys);
    assert.equal(master, publicKeyOf(seeds.master));
    assert.deepEqual(identity.master_key, {
        user_id: userId,
        usage: ["master"],
        keys: { [`ed25519:${master}`]: master },
    });
    for (const [name, usage, seed] of [
        ["self_signing_key", "self_signing", seeds.selfSigning],
        ["user_signing_key", "user_signing", seeds.userSigning],
    ]) {
        const key = identity[name];
        assert.deepEqual([key.user_id, key.usage, only(key.keys)], [userId, [usage], publicKeyOf(seed)]);
        assert.deepEqual(Object.keys(key.keys), [`ed25519:${publicKeyOf(seed)}`]);
        assert.ok(checks(key, key.signatures[userId][`ed25519:${master}`], master));
    }

    const selfSigning = publicKeyOf(seeds.selfSigning);
    const uploaded = server.calls[2].body[userId][deviceId];
    const { signatures, ...signedKeys } = uploaded;
    const { signatures: _own, ...deviceKeys } = device.keys;
    assert.deepEqual(signedKeys, deviceKeys);
    assert.deepEqual(Object.keys(signatures[userId]), [`ed25519:${selfSigning}`]);
    assert.equal(Buffer.from(signatures[userId][`ed25519:${selfSigning}`], "base64").length, 64);
    assert.ok(!signatures[userId][`ed25519:${selfSigning}`].endsWith("="));
    assert.ok(checks(uploaded, signatures[userId][`ed25519:${selfSigning}`], selfSigning));

    const writtenBefore = changes();
    server.calls.length = 0;
    assert.equal(await run(), "unchanged");
    assert.deepEqual(
        server.calls.map((call) => call.path),
        [queryPath],
    );
    assert.equal(changes(), writtenBefore);
    assert.deepEqual(store.crossSigningSeeds(agentId), seeds);
    assert.deepEqual(
        readdirSync(dir).filter((file) => !file.startsWith("agents.sqlite")),
        [],
    );
    assert.ok(logs[0].includes(`Agent cross-signing ${agentId} published master=ed25519:${master}`));
    assertQuiet();
});

void test("a failed identity upload is retried with the same stored keys", async (t) => {
    const { store, server, run, changes, assertQuiet } = fixture(t);
    server.override = (route) => (route === identityPath ? { status: 500, body: {} } : undefined);
    assert.equal(await run(), "failed");
    const seeds = store.crossSigningSeeds(agentId)!;
    server.override = (route) => {
        if (route === identityPath) throw new Error(`unreachable ${botToken}`);
        return undefined;
    };
    const writtenBefore = changes();
    assert.equal(await run(), "failed");
    server.override = undefined;
    server.calls.length = 0;
    assert.equal(await run(), "published");
    assert.equal(only(server.calls[1].body.master_key.keys), publicKeyOf(seeds.master));
    assert.equal(only(server.calls[1].body.self_signing_key.keys), publicKeyOf(seeds.selfSigning));
    assert.equal(only(server.calls[1].body.user_signing_key.keys), publicKeyOf(seeds.userSigning));
    assert.deepEqual(store.crossSigningSeeds(agentId), seeds);
    assert.equal(changes(), writtenBefore);
    assertQuiet();
});

void test("a published identity with a missing device signature only signs the device", async (t) => {
    const { store, server, device, run, changes, assertQuiet } = fixture(t);
    assert.equal(await run(), "published");
    const seeds = store.crossSigningSeeds(agentId)!;
    const id = `ed25519:${publicKeyOf(seeds.selfSigning)}`;
    const writtenBefore = changes();
    server.publish(userId, deviceId, device.keys);
    server.calls.length = 0;
    assert.equal(await run(), "signed");
    assert.deepEqual(
        server.calls.map((call) => call.path),
        [queryPath, signaturesPath, queryPath],
    );
    const stored = server.device(userId, deviceId);
    assert.ok(checks(stored, stored.signatures[userId][id], publicKeyOf(seeds.selfSigning)));
    assert.equal(changes(), writtenBefore);
    assertQuiet();
});

void test("an invalid signature the homeserver keeps is never reported as signed", async (t) => {
    const { store, server, device, run, keep, changes, logs, assertQuiet } = fixture(t);
    assert.equal(await run(), "published");
    const seeds = store.crossSigningSeeds(agentId)!;
    const id = `ed25519:${publicKeyOf(seeds.selfSigning)}`;
    const valid = server.device(userId, deviceId).signatures[userId][id];
    const writtenBefore = changes();
    // A wrong signature, and a valid one with a trailing character that a lenient decoder would skip.
    for (const broken of [unpadded(Buffer.alloc(64, 1)), `${valid}!`]) {
        const keys = structuredClone(device.keys);
        keys.signatures[userId][id] = broken;
        server.publish(userId, deviceId, keys);
        server.calls.length = 0;
        logs.length = 0;
        assert.deepEqual(await keep(), { outcome: "manual_repair_required", pauses: [] });
        assert.deepEqual(
            server.calls.map((call) => call.path),
            [queryPath, signaturesPath, queryPath],
        );
        assert.equal(server.device(userId, deviceId).signatures[userId][id], broken);
        assert.equal(logs.length, 1);
        assert.match(
            logs[0],
            /manual_repair_required assinatura inválida .* persiste no servidor.*reparo manual.*identidade preservada/,
        );
    }

    // The same on a first publication: the device already carries something under the self-signing key ID.
    server.identities.delete(userId);
    server.calls.length = 0;
    assert.equal(await run(), "manual_repair_required");
    assert.deepEqual(
        server.calls.map((call) => call.path),
        [queryPath, identityPath, signaturesPath, queryPath],
    );
    assert.equal(changes(), writtenBefore);
    assert.deepEqual(store.crossSigningSeeds(agentId), seeds);
    assertQuiet();
});

void test("success needs the local identity and a valid signature in a new keys query", async (t) => {
    const { server, device, run, logs, assertQuiet } = fixture(t);
    // Accepted without a failure, but nothing stored.
    server.override = (route) => (route === signaturesPath ? { status: 200, body: { failures: {} } } : undefined);
    assert.equal(await run(), "manual_repair_required");
    assert.equal(await run(), "manual_repair_required");
    const published = structuredClone(server.identities.get(userId)!);

    /** Change the homeserver right after it accepts the signature. */
    const afterSigning = (change: () => void, answer?: Answer): void => {
        server.identities.set(userId, structuredClone(published));
        server.publish(userId, deviceId, device.keys);
        let signed = false;
        server.override = (route) => {
            if (route === signaturesPath) {
                signed = true;
                return undefined;
            }
            if (route !== queryPath || !signed) return undefined;
            change();
            return answer;
        };
    };
    const other = publicKeyOf(unpadded(Buffer.alloc(32, 9)));
    for (const [name, usage] of [
        ["master_key", "master"],
        ["self_signing_key", "self_signing"],
    ]) {
        afterSigning(() => {
            const key = { user_id: userId, usage: [usage], keys: { [`ed25519:${other}`]: other } };
            server.identities.set(userId, { ...published, [name]: key });
        });
        assert.equal(await run(), "manual_repair_required");
        assert.match(logs.at(-1)!, /não confere com a local/);
    }
    afterSigning(() => server.publish(userId, deviceId, localDevice(userId, deviceId).keys));
    assert.equal(await run(), "device_mismatch");
    for (const [answer, code] of [
        [{ status: 503, body: {} }, /failed keys_verify_http_503/],
        [{ status: 200, body: undefined }, /failed keys_verify_incomplete/],
    ] as const) {
        afterSigning(() => {}, answer);
        assert.equal(await run(), "failed");
        assert.match(logs.at(-1)!, code);
    }
    // The signature had reached the homeserver: only the confirmation was lost.
    server.override = undefined;
    assert.equal(await run(), "unchanged");
    assertQuiet();
});

void test("server signatures and keys must be exact unpadded base64", () => {
    // A key and a signature that use both characters the URL-safe alphabet replaces.
    let seed = "";
    let publicKey = "";
    let signature = "";
    const object = { one: 1, two: "Two" };
    for (let i = 0; i < 10_000; i++) {
        seed = unpadded(createHash("sha256").update(`seed ${i}`).digest());
        publicKey = publicKeyOf(seed);
        signature = signJson(object, seed);
        if ([publicKey, signature].every((text) => text.includes("+") && text.includes("/"))) break;
    }
    assert.ok(verifyJson(object, signature, publicKey));
    const urlSafe = (text: string): string => text.replaceAll("+", "-").replaceAll("/", "_");
    const variants = (text: string, padding: string): string[] => [
        `${text}!`,
        `!${text}`,
        `${text}${padding}`,
        `${text} `,
        ` ${text}`,
        `${text.slice(0, 20)}\n${text.slice(20)}`,
        urlSafe(text),
    ];
    for (const [broken, original] of [
        ...variants(signature, "==").map((text) => [text, signature]),
        ...variants(publicKey, "=").map((text) => [text, publicKey]),
    ]) {
        assert.notEqual(broken, original);
        // The lenient decoder reads the same bytes, so the text itself has to be refused.
        assert.deepEqual(Buffer.from(broken, "base64"), Buffer.from(original, "base64"));
        assert.ok(
            original === signature ? !verifyJson(object, broken, publicKey) : !verifyJson(object, signature, broken),
            JSON.stringify(broken),
        );
    }
    for (const length of [63, 65])
        assert.ok(!verifyJson(object, unpadded(Buffer.alloc(length, 1)), publicKey), `signature of ${length}`);
    for (const length of [31, 33])
        assert.ok(!verifyJson(object, signature, unpadded(Buffer.alloc(length, 1))), `key of ${length}`);
});

void test("an identity without matching local private keys is never replaced", async (t) => {
    const { store, server, run, changes, logs, assertQuiet } = fixture(t);
    const foreign = (usage: string, fill: number): Json => {
        const key = publicKeyOf(unpadded(Buffer.alloc(32, fill)));
        return { user_id: userId, usage: [usage], keys: { [`ed25519:${key}`]: key } };
    };
    const identity = {
        master_key: foreign("master", 1),
        self_signing_key: foreign("self_signing", 2),
        user_signing_key: foreign("user_signing", 3),
    };
    const refused = async (): Promise<void> => {
        const writtenBefore = changes();
        server.calls.length = 0;
        logs.length = 0;
        assert.equal(await run(), "manual_replacement_required");
        assert.deepEqual(server.writes(), []);
        assert.equal(changes(), writtenBefore);
        assert.match(logs.join("\n"), /troca manual necessária/);
    };

    // No local keys at all.
    server.identities.set(userId, identity);
    await refused();
    assert.match(logs[0], /identidade de cross-signing existe no servidor sem as chaves privadas locais/);
    assert.equal(store.crossSigningSeeds(agentId), undefined);

    // Local keys, but another master key on the server.
    server.identities.delete(userId);
    assert.equal(await run(), "published");
    const published = server.identities.get(userId)!;
    server.identities.set(userId, identity);
    await refused();
    assert.match(logs[0], /identidade de cross-signing existe no servidor sem as chaves privadas locais/);

    // The same master key with another self-signing key, even when the publication is also incomplete.
    for (const userSigning of [published.user_signing_key, undefined]) {
        server.identities.set(userId, {
            ...published,
            self_signing_key: identity.self_signing_key,
            user_signing_key: userSigning,
        });
        await refused();
        assert.match(logs[0], /chave self-signing do servidor difere da local/);
    }

    // Local keys recorded for another Matrix user.
    server.identities.delete(userId);
    store.database.prepare("UPDATE agent_cross_signing SET user_id='@other:test'").run();
    await refused();
    assertQuiet();
});

void test("a partly stored identity is reported as incomplete and nothing is written", async (t) => {
    const { store, server, run, keep, changes, logs, assertQuiet } = fixture(t);
    // Synapse stored the master key and then failed.
    server.override = (route, body) => {
        if (route !== identityPath) return undefined;
        server.identities.set(userId, { master_key: structuredClone(body.master_key) });
        return { status: 500, body: {} };
    };
    assert.deepEqual(await keep(), { outcome: "incomplete_publication", pauses: [crossSigningRetryDelays[0]] });
    assert.deepEqual(server.writes(), [identityPath]);
    const sent = server.calls.find((call) => call.path === identityPath)!.body;
    const seeds = store.crossSigningSeeds(agentId)!;
    const writtenBefore = changes();
    server.override = undefined;
    for (const [present, missing] of [
        [[], "self_signing,user_signing"],
        [["self_signing_key"], "user_signing"],
        [["user_signing_key"], "self_signing"],
    ] as const) {
        server.identities.set(userId, {
            master_key: sent.master_key,
            ...Object.fromEntries(present.map((name) => [name, sent[name]])),
        });
        server.calls.length = 0;
        logs.length = 0;
        assert.equal(await run(), "incomplete_publication");
        assert.deepEqual(
            server.calls.map((call) => call.path),
            [queryPath],
        );
        assert.match(logs[0], /publicação incompleta.*reenviar exige autenticação \(UIA\).*identidade preservada/);
        assert.ok(logs[0].endsWith(`missing=${missing}`));
        // Sending the same keys again without auth is exactly what the homeserver refuses.
        assert.equal(server.handle("POST", identityPath, botToken, sent).status, 401);
    }
    assert.equal(changes(), writtenBefore);
    assert.deepEqual(store.crossSigningSeeds(agentId), seeds);
    assertQuiet();
});

void test("a passing failure runs the whole flow again until it succeeds", async (t) => {
    const { server, keep, logs, assertQuiet } = fixture(t);
    const failures: [string, () => Answer][] = [
        [queryPath, () => ({ status: 500, body: {} })],
        [
            identityPath,
            () => {
                throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
            },
        ],
        [
            identityPath,
            () => {
                throw new TypeError(`fetch failed ${botToken}`);
            },
        ],
        [signaturesPath, () => ({ status: 429, body: { errcode: "M_LIMIT_EXCEEDED" } })],
        [signaturesPath, () => ({ status: 502, body: undefined })],
    ];
    server.override = (route) => (route === failures[0]?.[0] ? failures.shift()![1]() : undefined);
    assert.deepEqual(await keep(), { outcome: "signed", pauses: [10_000, 30_000, 90_000, 300_000, 900_000] });
    assert.equal(failures.length, 0);
    // Every attempt starts from a new keys query.
    const attempts = [
        [queryPath],
        [queryPath, identityPath],
        [queryPath, identityPath],
        [queryPath, identityPath, signaturesPath],
        [queryPath, signaturesPath],
        [queryPath, signaturesPath, queryPath],
    ];
    assert.deepEqual(
        server.calls.map((call) => call.path),
        attempts.flat(),
    );
    assert.deepEqual(logs.map((line) => line.split(" ").slice(3, 5).join(" ")).slice(0, 5), [
        "failed keys_query_http_500",
        "failed identity_upload_error",
        "failed identity_upload_error",
        "failed signature_upload_http_429",
        "failed signature_upload_http_502",
    ]);
    assert.deepEqual(await keep(), { outcome: "unchanged", pauses: [] });
    assertQuiet();
});

void test("retries are limited and the last log line says the run gave up", async (t) => {
    const { server, keep, logs } = fixture(t);
    server.override = () => ({ status: 500, body: {} });
    assert.deepEqual(await keep(), { outcome: "failed", pauses: [...crossSigningRetryDelays] });
    assert.equal(crossSigningRetryDelays.length, 5);
    assert.equal(server.calls.length, 6);
    assert.equal(logs.filter((line) => line.endsWith("failed keys_query_http_500")).length, 6);
    assert.equal(logs.at(-1), `Agent cross-signing ${agentId} retries_exhausted attempts=6`);
});

void test("a refused signature ends the run, and an unusable answer is retried", async (t) => {
    const { server, keep, logs, assertQuiet } = fixture(t);
    server.override = (route) =>
        route === signaturesPath
            ? { status: 200, body: { failures: { [userId]: { [deviceId]: { errcode: "M_INVALID_SIGNATURE" } } } } }
            : undefined;
    assert.deepEqual(await keep(), { outcome: "failed", pauses: [] });
    assert.match(logs.at(-1)!, /failed signature_upload_rejected/);
    let unusable = 1;
    server.override = (route) =>
        route === signaturesPath && unusable-- > 0 ? { status: 200, body: undefined } : undefined;
    assert.deepEqual(await keep(), { outcome: "signed", pauses: [crossSigningRetryDelays[0]] });
    assert.ok(logs.some((line) => line.includes("failed signature_upload_unusable")));
    assertQuiet();
});

void test("a local error ends the run without a request that writes", async (t) => {
    const { store, server, keep, logs } = fixture(t);
    // A stored seed that cannot be used fails the same way on every attempt.
    store.saveCrossSigningSeeds(agentId, { userId, master: "AAAA", selfSigning: "AAAA", userSigning: "AAAA" });
    assert.deepEqual(await keep(), { outcome: "failed", pauses: [] });
    assert.deepEqual(
        server.calls.map((call) => call.path),
        [queryPath],
    );
    assert.equal(logs.at(-1), `Agent cross-signing ${agentId} failed local_keys_local_error`);
});

void test("a terminal result is not retried", async (t) => {
    const { server, device, run, keep } = fixture(t);
    const once = async (outcome: string): Promise<void> => {
        server.calls.length = 0;
        assert.deepEqual(await keep(), { outcome, pauses: [] });
        assert.equal(server.calls[0].path, queryPath);
    };
    // Client errors on each request.
    for (const [path, status] of [
        [queryPath, 401],
        [identityPath, 400],
        [identityPath, 401],
        [signaturesPath, 403],
    ] as const) {
        server.override = (route) => (route === path ? { status, body: {} } : undefined);
        await once("failed");
        assert.equal(server.calls.at(-1)!.path, path);
    }
    server.identities.delete(userId);
    server.override = (route) =>
        route === identityPath ? { status: 401, body: { flows: [{ stages: ["m.login.password"] }] } } : undefined;
    await once("uia_required");
    server.override = undefined;
    assert.equal(await run(), "published");
    await once("unchanged");
    server.publish(userId, deviceId, device.keys);
    await once("signed");
    server.publish(userId, deviceId, localDevice(userId, deviceId).keys);
    await once("device_mismatch");
    server.publish(userId, deviceId, device.keys);
    const published = server.identities.get(userId)!;
    server.identities.set(userId, { master_key: published.master_key });
    await once("incomplete_publication");
    server.identities.set(userId, { ...published, self_signing_key: published.user_signing_key });
    await once("manual_replacement_required");
    server.identities.set(userId, published);
    server.publish(userId, deviceId, device.keys);
    server.override = (route) => (route === signaturesPath ? { status: 200, body: { failures: {} } } : undefined);
    await once("manual_repair_required");
});

void test("aborting ends the pause and no further request is made", async (t) => {
    const { server, options } = fixture(t);
    server.override = () => ({ status: 500, body: {} });
    // The real timer: without the abort this would wait ten seconds.
    const timed = new AbortController();
    const started = Date.now();
    const waiting = keepCrossSigning(options(), { signal: timed.signal });
    await sleep(20);
    timed.abort();
    assert.equal(await waiting, "failed");
    assert.ok(Date.now() - started < 2_000);
    assert.equal(server.calls.length, 1);
    // A clock that ends the pause normally although the shutdown began during it.
    const shutdown = new AbortController();
    const wait: CrossSigningRetries["wait"] = async () => shutdown.abort();
    server.calls.length = 0;
    assert.equal(await keepCrossSigning(options(), { signal: shutdown.signal, wait }), "failed");
    assert.equal(server.calls.length, 1);
});

void test("a device that differs from the local identity is not signed", async (t) => {
    const { store, server, device, run, changes } = fixture(t);
    const refused = async (local?: Parameters<typeof run>[0]): Promise<void> => {
        const writtenBefore = changes();
        assert.equal(await run(local), "device_mismatch");
        assert.deepEqual(server.writes(), []);
        assert.equal(changes(), writtenBefore);
        assert.equal(store.crossSigningSeeds(agentId), undefined);
    };
    await refused({ deviceId: "OTHER", ed25519: device.ed25519 });
    await refused({ deviceId, ed25519: undefined });
    assert.equal(server.calls.length, 0);
    await refused({ deviceId, ed25519: localDevice(userId, deviceId).ed25519 });
    // Another device's keys, wrong owner fields, and a curve25519 key the local device never signed.
    server.publish(userId, deviceId, localDevice(userId, deviceId).keys);
    await refused();
    for (const change of [
        { user_id: "@other:test" },
        { device_id: "OTHER" },
        { keys: { ...device.keys.keys, [`curve25519:${deviceId}`]: "swapped" } },
    ]) {
        server.publish(userId, deviceId, { ...device.keys, ...change });
        await refused();
    }
    server.devices.clear();
    await refused();
});

void test("user interactive auth stops the run without a second attempt or a password", async (t) => {
    const { server, run, logs, assertQuiet } = fixture(t);
    server.override = (route) =>
        route === identityPath
            ? { status: 401, body: { session: "s", flows: [{ stages: ["m.login.password"] }] } }
            : undefined;
    assert.equal(await run(), "uia_required");
    assert.deepEqual(server.writes(), [identityPath]);
    assert.equal(server.calls[1].body.auth, undefined);
    assert.match(logs[0], /uia_required master=ed25519:/);
    // A rejected token is a failure, not a request for interactive auth.
    server.override = (route) => (route === identityPath ? { status: 401, body: {} } : undefined);
    assert.equal(await run(), "failed");
    assertQuiet();
});

void test("rejected signatures and unusable answers are failures", async (t) => {
    const { server, run, logs, assertQuiet } = fixture(t);
    server.override = (route) =>
        route === signaturesPath
            ? { status: 200, body: { failures: { [userId]: { [deviceId]: { errcode: "M_INVALID_SIGNATURE" } } } } }
            : undefined;
    assert.equal(await run(), "failed");
    assert.match(logs.at(-1)!, /signature_upload_rejected/);
    for (const [answer, code] of [
        [{ status: 500, body: {} }, /signature_upload_http_500/],
        [{ status: 200, body: undefined }, /signature_upload_unusable/],
    ] as const) {
        server.override = (route) => (route === signaturesPath ? answer : undefined);
        assert.equal(await run(), "failed");
        assert.match(logs.at(-1)!, code);
    }
    for (const [answer, code] of [
        [{ status: 503, body: {} }, /keys_query_http_503/],
        [{ status: 200, body: undefined }, /keys_query_incomplete/],
        [{ status: 200, body: { device_keys: {}, failures: { test: {} } } }, /keys_query_incomplete/],
    ] as const) {
        server.override = (route) => (route === queryPath ? answer : undefined);
        server.calls.length = 0;
        assert.equal(await run(), "failed");
        assert.deepEqual(server.writes(), []);
        assert.match(logs.at(-1)!, code);
    }
    server.override = undefined;
    assert.equal(await run(), "signed");
    assertQuiet();
});

void test("an existing database gains the cross-signing table without losing agents", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cross-signing-migration-"));
    const file = path.join(dir, "agents.sqlite");
    let store = new AgentStore(file);
    try {
        const agent = store.create("@owner:test", "key", "Agent", "");
        store.token(agent.id, botToken);
        store.database.exec("DROP TABLE agent_cross_signing");
        store.close();
        store = new AgentStore(file);
        assert.equal(store.get(agent.id)!.bot_token, botToken);
        assert.equal(store.crossSigningSeeds(agent.id), undefined);
        const seeds = { userId, master: "m", selfSigning: "s", userSigning: "u" };
        store.saveCrossSigningSeeds(agent.id, seeds);
        assert.throws(() => store.saveCrossSigningSeeds(agent.id, { ...seeds, master: "other" }));
        store.close();
        store = new AgentStore(file);
        assert.deepEqual({ ...store.crossSigningSeeds(agent.id) }, seeds);
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

/** Serve the fake homeserver over HTTP for real Matrix SDK clients. */
async function listen(t: TestContext, server: FakeHomeserver, hold: (route: string) => boolean): Promise<string> {
    const http = createServer((request, response) => {
        let raw = "";
        request.on("data", (chunk) => (raw += chunk));
        request.on("end", () => {
            const route = new URL(request.url!, "http://fake").pathname;
            if (hold(route)) return;
            const token = request.headers.authorization?.slice(7) ?? "";
            const answer = server.handle(request.method!, route, token, raw ? JSON.parse(raw) : undefined);
            const send = (): void => {
                response.writeHead(answer.status, { "Content-Type": "application/json" });
                response.end(JSON.stringify(answer.body));
            };
            if (route.endsWith("/sync")) setTimeout(send, 50);
            else send();
        });
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    t.after(() => {
        http.closeAllConnections();
        http.close();
    });
    return `http://127.0.0.1:${(http.address() as { port: number }).port}`;
}

/**
 * Let a stopped sync loop return, then close its Rust machine: the binding aborts at exit while one is open. A machine
 * closed while one of its calls runs corrupts the native heap, so the close waits for the engine's sync lock, which the
 * SDK holds for each batch's crypto work and for crypto tracking.
 */
async function release(client: MatrixClient): Promise<void> {
    client.stop();
    await sleep(300);
    const engine = (client.crypto as any).engine; // Private SDK fields.
    await engine?.lock.acquire("sync", () => engine.machine.close());
}

async function until(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 200; i++) {
        if (condition()) return;
        await sleep(25);
    }
    throw new Error("condition_timeout");
}

/** The real service manager and Matrix client, without a Firecracker worker. */
class Manager extends AgentManager {
    private readonly clients: MatrixClient[];
    private readonly pause: CrossSigningRetries["wait"];

    public constructor(
        config: AgentConfig,
        store: AgentStore,
        clients: MatrixClient[],
        pause?: CrossSigningRetries["wait"],
    ) {
        super(config, store);
        this.clients = clients;
        this.pause = pause;
    }

    protected override crossSigningPause(ms: number, signal: AbortSignal): Promise<unknown> {
        return this.pause ? this.pause(ms, signal) : super.crossSigningPause(ms, signal);
    }

    protected override createClient(token: string, folder: string): AgentMatrixClient {
        const client = super.createClient(token, folder);
        this.clients.push(client);
        return client;
    }

    protected override machine(): FirecrackerMachine | undefined {
        return undefined;
    }
}

function realAgent(t: TestContext) {
    const quiet = (): void => {};
    MatrixBotSdk.LogService.setLogger({ trace: quiet, debug: quiet, info: quiet, warn: quiet, error: quiet });
    const logs: string[] = [];
    for (const method of ["log", "warn", "error"] as const)
        t.mock.method(console, method, (...args: unknown[]) => void logs.push(args.map(String).join(" ")));
    const dir = mkdtempSync(path.join(tmpdir(), "cross-signing-client-"));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const created = store.create("@owner:test", "key", "Agent", "");
    store.token(created.id, botToken);
    store.room(created.id, "!dm:test");
    const server = new FakeHomeserver();
    const bot = `@clawdia_${created.id.replaceAll("-", "")}:test`;
    server.login(botToken, bot, `CLAWDIA_${created.id}`);
    const managers: AgentManager[] = [];
    const clients: MatrixClient[] = [];
    t.after(async () => {
        await Promise.all(managers.map((manager) => manager.close()));
        await Promise.all(clients.map(release));
        store.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const manager = (homeserver: string, pause?: CrossSigningRetries["wait"]): AgentManager => {
        const next = new Manager(
            { homeserver, serverName: "test", adminToken: "synthetic-admin", stateDir: dir, model: "unused" },
            store,
            clients,
            pause,
        );
        managers.push(next);
        return next;
    };
    return { dir, store, server, logs, manager, clients, agent: store.get(created.id)!, bot };
}

void test("a started agent client is cross-signed in the eyes of another Matrix device", async (t) => {
    const { dir, store, server, logs, manager, clients, agent, bot } = realAgent(t);
    const homeserver = await listen(t, server, () => false);
    const device = `CLAWDIA_${agent.id}`;
    const room = "!dm:test";
    server.rooms.set(room, [agent.owner, bot]);
    server.login("synthetic-owner", agent.owner, "OWNER");
    const owner = new MatrixClient(
        homeserver,
        "synthetic-owner",
        new SimpleFsStorageProvider(path.join(dir, "owner.json")),
        new RustSdkCryptoStorageProvider(path.join(dir, "owner-crypto"), 0),
    );
    clients.push(owner);
    await owner.start();

    // The identity upload fails first: the agent starts and sends, but its device is not signed by its owner.
    server.override = (route) => (route === identityPath ? { status: 500, body: {} } : undefined);
    const first = manager(homeserver);
    const client = await first.ensure(agent);
    await until(() => logs.some((line) => line.includes("identity_upload_http_500")));
    assert.equal(store.get(agent.id)!.status, "ready");
    const encrypted = await client.crypto.encryptRoomEvent(room, "m.room.message", { msgtype: "m.text", body: "oi" });

    // Judge the same ciphertext with the Rust crypto machine of the owner's client.
    const sdk = createRequire(createRequire(import.meta.url).resolve("matrix-bot-sdk"))(
        "@matrix-org/matrix-sdk-crypto-nodejs",
    );
    const engine = (owner.crypto as any).engine; // The SDK keeps its Rust machine private.
    const shield = async (content: unknown): Promise<{ code: number; color: number } | null> => {
        await engine.addTrackedUsers([bot]);
        await engine.run();
        const event = {
            type: "m.room.encrypted",
            event_id: "$event",
            sender: bot,
            origin_server_ts: 1,
            content,
        };
        const decrypted = await engine.machine.decryptRoomEvent(JSON.stringify(event), new sdk.RoomId(room));
        assert.equal(JSON.parse(decrypted.event).content.body, "oi");
        return decrypted.shieldState(false);
    };
    let before: { code: number; color: number } | null = null;
    for (let i = 0; ; i++) {
        try {
            before = await shield(encrypted);
            break;
        } catch (error) {
            // The room key arrives with a later sync of the owner.
            if (i === 100) throw error;
            await sleep(50);
        }
    }
    assert.equal(before?.code, 2 /* ShieldStateCode.UnsignedDevice */);
    await first.close();
    await release(clients.pop()!);

    server.override = undefined;
    server.calls.length = 0;
    const second = manager(homeserver);
    const restarted = await second.ensure(store.get(agent.id)!);
    await until(() => logs.some((line) => line.includes(`${agent.id} published`)));
    assert.deepEqual(server.writes(), [identityPath, signaturesPath]);
    for (const call of server.calls.filter((c) => c.path === identityPath || c.path === signaturesPath))
        assert.equal(call.token, botToken);
    const selfSigning = publicKeyOf(store.crossSigningSeeds(agent.id)!.selfSigning);
    const published = server.device(bot, device);
    assert.ok(checks(published, published.signatures[bot][`ed25519:${selfSigning}`], selfSigning));
    // The owner's client learns of the change through sync, then no longer reports an unsigned device, both for
    // the earlier message and for one the agent sends once its own machine has seen the identity.
    const earlier = encrypted;
    const later = await restarted.crypto.encryptRoomEvent(room, "m.room.message", { msgtype: "m.text", body: "oi" });
    for (const content of [earlier, later]) {
        let after = await shield(content);
        for (let i = 0; after?.code === 2 && i < 100; i++) {
            await sleep(50);
            after = await shield(content);
        }
        assert.ok(after === null || after.color === 2 /* ShieldColor.None */, JSON.stringify(after));
    }
    await second.close();
    assert.ok(!logs.join("\n").includes(botToken));
});

void test("a recovery-only start also cross-signs, and a restart writes nothing", async (t) => {
    const { store, server, logs, manager, agent } = realAgent(t);
    const homeserver = await listen(t, server, () => false);
    store.database
        .prepare("INSERT INTO messages (event_id, agent_id, body, answer, delivered) VALUES ('$done',?,'x','y',1)")
        .run(agent.id);
    assert.ok(store.hasDeviceWork(agent.id));
    const first = manager(homeserver);
    await first.recover(agent);
    await until(() => logs.some((line) => line.includes(`${agent.id} published`)));
    await first.close();

    server.calls.length = 0;
    const seeds = store.crossSigningSeeds(agent.id);
    const second = manager(homeserver);
    await second.recover(store.get(agent.id)!);
    await until(() => logs.some((line) => line.includes(`${agent.id} unchanged`)));
    assert.deepEqual(server.writes(), []);
    assert.deepEqual(store.crossSigningSeeds(agent.id), seeds);
});

void test("a hanging upload neither delays the agent nor its shutdown", async (t) => {
    const { store, server, logs, manager, agent } = realAgent(t);
    let held = 0;
    // Only the cross-signing code calls this endpoint; the SDK's own startup requests are answered.
    const homeserver = await listen(t, server, (route) => route === identityPath && ++held > 0);
    const pauses: number[] = [];
    const running = manager(homeserver, async (ms) => void pauses.push(ms));
    await running.ensure(agent);
    assert.equal(store.get(agent.id)!.status, "ready");
    await until(() => held > 0);
    await running.close();
    assert.ok(logs.some((line) => line.includes(`${agent.id} failed identity_upload_error`)));
    // The aborted request is not retried.
    assert.deepEqual(pauses, []);
    assert.equal(held, 1);
    // The identity was stored before the upload, so the next start publishes the same one.
    assert.ok(store.crossSigningSeeds(agent.id));
});

void test("a running agent recovers from a passing failure without a restart", async (t) => {
    const { store, server, logs, manager, clients, agent, bot } = realAgent(t);
    const homeserver = await listen(t, server, () => false);
    const pauses: number[] = [];
    let resume = (): void => {};
    let failing = true;
    server.override = (route) => (failing && route === identityPath ? { status: 500, body: {} } : undefined);
    const running = manager(homeserver, (ms) => {
        pauses.push(ms);
        return new Promise<void>((resolve) => (resume = resolve));
    });
    const client = await running.ensure(agent);
    // The agent is up while the next attempt is still pending.
    assert.equal(store.get(agent.id)!.status, "ready");
    await until(() => pauses.length === 1);
    assert.deepEqual(server.writes(), [identityPath]);
    failing = false;
    resume();
    await until(() => logs.some((line) => line.includes(`${agent.id} published`)));
    assert.deepEqual(pauses, [crossSigningRetryDelays[0]]);
    assert.equal(await running.ensure(store.get(agent.id)!), client);
    assert.equal(clients.length, 1);
    const selfSigning = publicKeyOf(store.crossSigningSeeds(agent.id)!.selfSigning);
    const published = server.device(bot, `CLAWDIA_${agent.id}`);
    assert.ok(checks(published, published.signatures[bot][`ed25519:${selfSigning}`], selfSigning));
});

void test("closing cancels a pending retry at once and nothing is sent afterwards", async (t) => {
    const { server, logs, manager, agent } = realAgent(t);
    const homeserver = await listen(t, server, () => false);
    server.override = (route) => (route === identityPath ? { status: 500, body: {} } : undefined);
    // The manager's own timer, whose first pause is ten seconds.
    const running = manager(homeserver);
    await running.ensure(agent);
    await until(() => logs.some((line) => line.includes("identity_upload_http_500")));
    const started = Date.now();
    await running.close();
    assert.ok(Date.now() - started < 5_000);
    await sleep(500);
    // Any further attempt would send its requests and log its result.
    assert.deepEqual(server.writes(), [identityPath]);
    assert.equal(logs.filter((line) => line.startsWith("Agent cross-signing")).length, 1);
});

void test("a start that fails after its client started leaves no signing run, and the next start signs once", async (t) => {
    const { store, server, logs, manager, clients, agent } = realAgent(t);
    const homeserver = await listen(t, server, () => false);
    const status = store.status.bind(store);
    let refused = false;
    // The last step of a start that can fail, after the client itself started.
    t.mock.method(store, "status", (id: string, value: Parameters<AgentStore["status"]>[1]) => {
        if (value === "ready" && !refused) {
            refused = true;
            throw new Error("synthetic status failure");
        }
        status(id, value);
    });
    const running = manager(homeserver);
    await assert.rejects(running.ensure(agent), /synthetic status failure/);
    // A stray run would have sent its requests and logged its result by now.
    await sleep(300);
    assert.deepEqual(server.writes(), []);
    assert.equal(logs.filter((line) => line.startsWith("Agent cross-signing")).length, 0);
    await running.ensure(store.get(agent.id)!);
    await until(() => logs.some((line) => line.includes(`${agent.id} published`)));
    assert.equal(clients.length, 2);
    assert.deepEqual(server.writes(), [identityPath, signaturesPath]);
    assert.equal(logs.filter((line) => line.startsWith("Agent cross-signing")).length, 1);
});
