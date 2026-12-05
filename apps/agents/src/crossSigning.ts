/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import type { AgentStore, CrossSigningSeeds } from "./store.ts";

/** One homeserver POST authenticated as the agent itself, never with the administration token. */
export type CrossSigningRequest = (endpoint: string, body: unknown) => Promise<{ status: number; body: unknown }>;

export type CrossSigningOutcome =
    /** A new or previously unpublished identity was uploaded and the device signed. */
    | "published"
    /** The published identity matched the local one and only the device signature was missing. */
    | "signed"
    | "unchanged"
    | "device_mismatch"
    | "uia_required"
    | "manual_replacement_required"
    /** The local master key is published without the rest of the identity; sending it needs user interactive auth. */
    | "incomplete_publication"
    /** The homeserver accepted the signature upload but still has no valid signature on the device. */
    | "manual_repair_required"
    | "failed";

export interface CrossSigningOptions {
    agentId: string;
    userId: string;
    deviceId: string;
    /** Identity reported by the local crypto machine after the client started. */
    localDevice: { deviceId: string | undefined; ed25519: string | undefined };
    store: Pick<AgentStore, "crossSigningSeeds" | "saveCrossSigningSeeds">;
    request: CrossSigningRequest;
}

export interface CrossSigningRetries {
    /** Aborted at shutdown: cancels the pause and prevents further attempts. */
    signal: AbortSignal;
    wait?: (ms: number, signal: AbortSignal) => Promise<unknown>;
}

type Json = Record<string, unknown>;

interface Attempt {
    outcome: CrossSigningOutcome;
    /** The failure may pass by itself, so the whole flow is worth running again. */
    retry: boolean;
}

const queryEndpoint = "/_matrix/client/v3/keys/query";
const identityEndpoint = "/_matrix/client/v3/keys/device_signing/upload";
const signaturesEndpoint = "/_matrix/client/v3/keys/signatures/upload";
/** Pauses before each new attempt after a passing failure; their number is also the limit. */
export const crossSigningRetryDelays: readonly number[] = [10_000, 30_000, 90_000, 300_000, 900_000];
/** DER header of a PKCS#8 Ed25519 private key; the 32-byte seed follows it. */
const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");

function isRecord(value: unknown): value is Json {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read a nested property, or `undefined` when any step is not an object that owns it. */
function field(value: unknown, ...names: string[]): unknown {
    for (const name of names) {
        if (!isRecord(value) || !Object.hasOwn(value, name)) return undefined;
        value = value[name];
    }
    return value;
}

/** Matrix canonical JSON: keys in code point order, no insignificant whitespace, integers only. */
export function canonicalJson(value: unknown): string {
    if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
    if (typeof value === "number") {
        if (!Number.isSafeInteger(value)) throw new Error("not_canonical_json");
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (!isRecord(value)) throw new Error("not_canonical_json");
    const members = Object.keys(value)
        .filter((key) => value[key] !== undefined)
        // UTF-8 byte order is code point order; the default string sort compares UTF-16 units.
        .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${members.join(",")}}`;
}

/** The bytes a Matrix object signature covers: everything but `signatures` and `unsigned`. */
function signedBytes(object: Json): Buffer {
    return Buffer.from(canonicalJson({ ...object, signatures: undefined, unsigned: undefined }));
}

function unpadded(bytes: Buffer): string {
    return bytes.toString("base64").replace(/=+$/u, "");
}

/** The bytes of `text`, only if it is exactly `length` bytes in unpadded standard base64. */
export function strictBase64(text: unknown, length: number): Buffer | undefined {
    if (typeof text !== "string") return undefined;
    // Node's decoder skips what it does not understand, so only an identical re-encoding proves the text.
    const bytes = Buffer.from(text, "base64");
    return bytes.length === length && unpadded(bytes) === text ? bytes : undefined;
}

function privateKey(seed: string): KeyObject {
    const bytes = Buffer.from(seed, "base64");
    if (bytes.length !== 32) throw new Error("invalid_seed");
    return createPrivateKey({ key: Buffer.concat([pkcs8Prefix, bytes]), format: "der", type: "pkcs8" });
}

/** The unpadded base64 Ed25519 public key of a base64 seed. */
export function publicKeyOf(seed: string): string {
    const { x } = createPublicKey(privateKey(seed)).export({ format: "jwk" });
    return unpadded(Buffer.from(x!, "base64url"));
}

/** Sign a Matrix object with the Ed25519 key of `seed`. */
export function signJson(object: Json, seed: string): string {
    return unpadded(sign(null, signedBytes(object), privateKey(seed)));
}

/** Whether `signature` is a valid Ed25519 signature of a Matrix object by `publicKey` (both unpadded base64). */
export function verifyJson(object: Json, signature: unknown, publicKey: string): boolean {
    const signatureBytes = strictBase64(signature, 64);
    const publicBytes = strictBase64(publicKey, 32);
    if (!signatureBytes || !publicBytes) return false;
    try {
        const key = createPublicKey({
            key: { kty: "OKP", crv: "Ed25519", x: publicBytes.toString("base64url") },
            format: "jwk",
        });
        return verify(null, signedBytes(object), key, signatureBytes);
    } catch {
        return false;
    }
}

function generateSeeds(userId: string): CrossSigningSeeds {
    const seed = (): string => unpadded(randomBytes(32));
    return { userId, master: seed(), selfSigning: seed(), userSigning: seed() };
}

/** The `keys/device_signing/upload` body of an identity; the master key signs the other two. */
function identityUpload({ userId, master, selfSigning, userSigning }: CrossSigningSeeds): Json {
    const masterKey = publicKeyOf(master);
    const key = (usage: string, publicKey: string): Json => ({
        user_id: userId,
        usage: [usage],
        keys: { [`ed25519:${publicKey}`]: publicKey },
    });
    const signedByMaster = (usage: string, seed: string): Json => {
        const object = key(usage, publicKeyOf(seed));
        return { ...object, signatures: { [userId]: { [`ed25519:${masterKey}`]: signJson(object, master) } } };
    };
    return {
        master_key: key("master", masterKey),
        self_signing_key: signedByMaster("self_signing", selfSigning),
        user_signing_key: signedByMaster("user_signing", userSigning),
    };
}

/** The public key of a published cross-signing key object, if it is well formed for this user and usage. */
function publishedKey(object: unknown, userId: string, usage: string): string | undefined {
    const keys = field(object, "keys");
    const usages = field(object, "usage");
    if (field(object, "user_id") !== userId || !Array.isArray(usages) || !usages.includes(usage) || !isRecord(keys))
        return undefined;
    const [entry, ...rest] = Object.entries(keys);
    if (!entry || rest.length || typeof entry[1] !== "string" || entry[0] !== `ed25519:${entry[1]}`) return undefined;
    return entry[1];
}

/** Whether a `keys/query` answer is complete enough to act on. */
function isCompleteQuery(body: unknown): boolean {
    const failures = field(body, "failures");
    return isRecord(field(body, "device_keys")) && !(isRecord(failures) && Object.keys(failures).length);
}

/** The agent's device in a `keys/query` answer, only if it is the local one and signed by itself. */
function publishedDevice(body: unknown, userId: string, deviceId: string, ed25519: string): Json | undefined {
    // The cross-signature covers the whole object, so require the local device's own signature over it too.
    const device = field(body, "device_keys", userId, deviceId);
    return isRecord(device) &&
        device.user_id === userId &&
        device.device_id === deviceId &&
        field(device, "keys", `ed25519:${deviceId}`) === ed25519 &&
        verifyJson(device, field(device, "signatures", userId, `ed25519:${deviceId}`), ed25519)
        ? device
        : undefined;
}

/** Whether a published device carries a valid signature of the self-signing key. */
function isCrossSigned(device: Json, userId: string, selfSigning: string): boolean {
    return verifyJson(device, field(device, "signatures", userId, `ed25519:${selfSigning}`), selfSigning);
}

/** A key ID safe to log: server-provided text is printed only when it has the shape of a public key. */
function keyId(publicKey: string | undefined): string {
    return publicKey && /^[A-Za-z0-9+/]{43}$/u.test(publicKey) ? `ed25519:${publicKey}` : "unknown";
}

/** POST to the configured homeserver with one agent's access token. */
export function homeserverRequest(homeserver: string, token: string, signal: AbortSignal): CrossSigningRequest {
    return async (endpoint, body) => {
        const response = await fetch(`${homeserver}${endpoint}`, {
            method: "POST",
            headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        });
        return { status: response.status, body: await response.json().catch(() => undefined) };
    };
}

/**
 * Make an agent's Matrix device signed by the agent's own cross-signing identity.
 *
 * A first identity is stored locally before it is uploaded, which the homeserver accepts without user interactive
 * auth only while the user has no master key (MSC3967). An identity the service holds no private keys for is never
 * replaced. Nothing is written when the published identity and device signature are already in order, and success
 * after a signature upload is only reported once the homeserver publishes a valid signature. Failures are logged
 * (agent ID, public key IDs and a result only) and never thrown.
 */
export async function ensureCrossSigning(options: CrossSigningOptions): Promise<CrossSigningOutcome> {
    return (await attemptCrossSigning(options)).outcome;
}

/** Wait between two attempts; rejects as soon as `signal` aborts. */
export function retryPause(ms: number, signal: AbortSignal): Promise<void> {
    return setTimeout(ms, undefined, { signal, ref: false });
}

/**
 * Run `ensureCrossSigning`, and after a failure that may pass (network, timeout, 5xx, 429, unusable answer) run the
 * whole flow again after each pause of `crossSigningRetryDelays`. Any other result ends the run, including a signature
 * the homeserver refused and a local error (database, stored seed), which would only repeat.
 */
export async function keepCrossSigning(
    options: CrossSigningOptions,
    { signal, wait = retryPause }: CrossSigningRetries,
): Promise<CrossSigningOutcome> {
    for (let retries = 0; ; retries++) {
        const { outcome, retry } = await attemptCrossSigning(options);
        if (!retry || signal.aborted) return outcome;
        const delay = crossSigningRetryDelays[retries];
        if (delay === undefined) {
            // Tells a run that gave up from a failure that is still being retried.
            console.error("Agent cross-signing", options.agentId, "retries_exhausted", `attempts=${retries + 1}`);
            return outcome;
        }
        // A pause only rejects when it is aborted.
        await wait(delay, signal).catch(() => undefined);
        if (signal.aborted) return outcome;
    }
}

async function attemptCrossSigning(options: CrossSigningOptions): Promise<Attempt> {
    const { agentId, userId, deviceId, localDevice, store } = options;
    /** Set when a request throws (network, timeout, abort); any other thrown error is local and would only repeat. */
    let requestThrew = false;
    const request: CrossSigningRequest = async (endpoint, body) => {
        try {
            return await options.request(endpoint, body);
        } catch (error) {
            requestThrew = true;
            throw error;
        }
    };
    const report = (outcome: CrossSigningOutcome, ...details: string[]): Attempt => {
        const log =
            outcome === "failed"
                ? console.error
                : ["published", "signed", "unchanged"].includes(outcome)
                  ? console.log
                  : console.warn;
        log("Agent cross-signing", agentId, outcome, ...details);
        return { outcome, retry: outcome === "failed" };
    };
    let step = "local_device";
    /** A refused request. A client error other than rate limiting would only be refused again. */
    const httpFailure = (status: number, ...details: string[]): Attempt => ({
        ...report("failed", `${step}_http_${status}`, ...details),
        retry: status < 400 || status >= 500 || status === 429,
    });
    const ownKeys = { device_keys: { [userId]: [] } };
    try {
        const { ed25519 } = localDevice;
        if (localDevice.deviceId !== deviceId || !ed25519) return report("device_mismatch", "local identity");

        step = "keys_query";
        const query = await request(queryEndpoint, ownKeys);
        if (query.status !== 200) return httpFailure(query.status);
        if (!isCompleteQuery(query.body)) return report("failed", `${step}_incomplete`);
        const device = publishedDevice(query.body, userId, deviceId, ed25519);
        if (!device) return report("device_mismatch", "published keys");

        step = "local_keys";
        let seeds = store.crossSigningSeeds(agentId);
        const serverMaster = field(query.body, "master_keys", userId);
        if (seeds && seeds.userId !== userId)
            return report(
                "manual_replacement_required",
                "chaves locais de cross-signing pertencem a outro usuário; troca manual necessária",
            );
        const publish = serverMaster === undefined;
        if (!publish) {
            const published = publishedKey(serverMaster, userId, "master");
            if (!seeds || published !== publicKeyOf(seeds.master))
                return report(
                    "manual_replacement_required",
                    "identidade de cross-signing existe no servidor sem as chaves privadas locais; troca manual necessária",
                    `server_master=${keyId(published)}`,
                    `local_master=${seeds ? keyId(publicKeyOf(seeds.master)) : "none"}`,
                );
            const serverSelfSigning = field(query.body, "self_signing_keys", userId);
            const selfSigning = publishedKey(serverSelfSigning, userId, "self_signing");
            if (serverSelfSigning !== undefined && selfSigning !== publicKeyOf(seeds.selfSigning))
                return report(
                    "manual_replacement_required",
                    "chave self-signing do servidor difere da local; troca manual necessária",
                    `server_self_signing=${keyId(selfSigning)}`,
                    `local_self_signing=${keyId(publicKeyOf(seeds.selfSigning))}`,
                );
            // Synapse stores the three keys one by one and counts a missing one as a different one.
            const missing = ["self_signing", "user_signing"].filter(
                (usage) => field(query.body, `${usage}_keys`, userId) === undefined,
            );
            if (missing.length)
                return report(
                    "incomplete_publication",
                    "publicação incompleta da identidade de cross-signing; reenviar exige autenticação (UIA), porque o Synapse trata chave ausente como diferente; identidade preservada",
                    `server_master=${keyId(published)}`,
                    `missing=${missing.join(",")}`,
                );
        } else if (!seeds) {
            // Stored before the upload: an identity the homeserver accepted must never lose its private keys.
            store.saveCrossSigningSeeds(agentId, generateSeeds(userId));
            seeds = store.crossSigningSeeds(agentId)!;
        }

        const selfSigning = publicKeyOf(seeds.selfSigning);
        const ids = [`master=${keyId(publicKeyOf(seeds.master))}`, `self_signing=${keyId(selfSigning)}`];
        if (publish) {
            step = "identity_upload";
            const upload = await request(identityEndpoint, identityUpload(seeds));
            // The agent keeps no password, so a request for user interactive auth ends here.
            if (upload.status === 401 && Array.isArray(field(upload.body, "flows")))
                return report("uia_required", ...ids);
            if (upload.status !== 200) return httpFailure(upload.status, ...ids);
        } else if (isCrossSigned(device, userId, selfSigning)) {
            return report("unchanged", ...ids);
        }

        step = "signature_upload";
        const { signatures: _signatures, unsigned: _unsigned, ...keys } = device;
        const signature = signJson(keys, seeds.selfSigning);
        const signed = { ...keys, signatures: { [userId]: { [`ed25519:${selfSigning}`]: signature } } };
        const upload = await request(signaturesEndpoint, { [userId]: { [deviceId]: signed } });
        if (upload.status !== 200) return httpFailure(upload.status, ...ids);
        const rejected = field(upload.body, "failures");
        if (!isRecord(upload.body) || (rejected !== undefined && !isRecord(rejected)))
            return report("failed", `${step}_unusable`, ...ids);
        // A refused signature (for example M_INVALID_SIGNATURE) would only be refused again.
        if (isRecord(rejected) && Object.keys(rejected).length)
            return { ...report("failed", `${step}_rejected`, ...ids), retry: false };

        // An empty `failures` proves nothing: Synapse skips a device that already has a signature under this key
        // ID, even an invalid one.
        step = "keys_verify";
        const verification = await request(queryEndpoint, ownKeys);
        if (verification.status !== 200) return httpFailure(verification.status, ...ids);
        if (!isCompleteQuery(verification.body)) return report("failed", `${step}_incomplete`, ...ids);
        const current = publishedDevice(verification.body, userId, deviceId, ed25519);
        if (!current) return report("device_mismatch", "published keys", ...ids);
        const master = publishedKey(field(verification.body, "master_keys", userId), userId, "master");
        const published = publishedKey(field(verification.body, "self_signing_keys", userId), userId, "self_signing");
        if (master !== publicKeyOf(seeds.master) || published !== selfSigning)
            return report(
                "manual_repair_required",
                "a identidade publicada não confere com a local depois do envio da assinatura; reparo manual necessário; identidade preservada",
                `server_master=${keyId(master)}`,
                `server_self_signing=${keyId(published)}`,
                ...ids,
            );
        if (!isCrossSigned(current, userId, selfSigning))
            return report(
                "manual_repair_required",
                "assinatura inválida do dispositivo persiste no servidor depois do envio; reparo manual necessário; identidade preservada",
                ...ids,
            );
        return report(publish ? "published" : "signed", ...ids);
    } catch {
        // The error itself is not logged: it may carry request or key material.
        if (requestThrew) return report("failed", `${step}_error`);
        return { ...report("failed", `${step}_local_error`), retry: false };
    }
}
