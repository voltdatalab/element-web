/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from "node:crypto";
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

type Json = Record<string, unknown>;

const queryEndpoint = "/_matrix/client/v3/keys/query";
const identityEndpoint = "/_matrix/client/v3/keys/device_signing/upload";
const signaturesEndpoint = "/_matrix/client/v3/keys/signatures/upload";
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
    if (typeof signature !== "string") return false;
    try {
        const key = createPublicKey({
            key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKey, "base64").toString("base64url") },
            format: "jwk",
        });
        return verify(null, signedBytes(object), key, Buffer.from(signature, "base64"));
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
 * replaced. Nothing is written when the published identity and device signature are already in order. Failures are
 * logged (agent ID, public key IDs and a result only) and never thrown.
 */
export async function ensureCrossSigning(options: CrossSigningOptions): Promise<CrossSigningOutcome> {
    const { agentId, userId, deviceId, localDevice, store, request } = options;
    const report = (outcome: CrossSigningOutcome, ...details: string[]): CrossSigningOutcome => {
        const log =
            outcome === "failed"
                ? console.error
                : ["published", "signed", "unchanged"].includes(outcome)
                  ? console.log
                  : console.warn;
        log("Agent cross-signing", agentId, outcome, ...details);
        return outcome;
    };
    let step = "local_device";
    try {
        const { ed25519 } = localDevice;
        if (localDevice.deviceId !== deviceId || !ed25519) return report("device_mismatch", "local identity");

        step = "keys_query";
        const query = await request(queryEndpoint, { device_keys: { [userId]: [] } });
        if (query.status !== 200) return report("failed", `${step}_http_${query.status}`);
        const failures = field(query.body, "failures");
        if (!isRecord(field(query.body, "device_keys")) || (isRecord(failures) && Object.keys(failures).length))
            return report("failed", `${step}_incomplete`);

        // The cross-signature covers the whole object, so require the local device's own signature over it too.
        const device = field(query.body, "device_keys", userId, deviceId);
        if (
            !isRecord(device) ||
            device.user_id !== userId ||
            device.device_id !== deviceId ||
            field(device, "keys", `ed25519:${deviceId}`) !== ed25519 ||
            !verifyJson(device, field(device, "signatures", userId, `ed25519:${deviceId}`), ed25519)
        )
            return report("device_mismatch", "published keys");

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
            const selfSigning = publishedKey(field(query.body, "self_signing_keys", userId), userId, "self_signing");
            if (selfSigning !== publicKeyOf(seeds.selfSigning))
                return report(
                    "manual_replacement_required",
                    "chave self-signing do servidor difere da local; troca manual necessária",
                    `server_self_signing=${keyId(selfSigning)}`,
                    `local_self_signing=${keyId(publicKeyOf(seeds.selfSigning))}`,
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
            if (upload.status !== 200) return report("failed", `${step}_http_${upload.status}`, ...ids);
        } else if (verifyJson(device, field(device, "signatures", userId, `ed25519:${selfSigning}`), selfSigning)) {
            return report("unchanged", ...ids);
        }

        step = "signature_upload";
        const { signatures: _signatures, unsigned: _unsigned, ...keys } = device;
        const signature = signJson(keys, seeds.selfSigning);
        const signed = { ...keys, signatures: { [userId]: { [`ed25519:${selfSigning}`]: signature } } };
        const upload = await request(signaturesEndpoint, { [userId]: { [deviceId]: signed } });
        if (upload.status !== 200) return report("failed", `${step}_http_${upload.status}`, ...ids);
        const rejected = field(upload.body, "failures");
        if (!isRecord(upload.body) || (rejected !== undefined && (!isRecord(rejected) || Object.keys(rejected).length)))
            return report("failed", `${step}_rejected`, ...ids);
        return report(publish ? "published" : "signed", ...ids);
    } catch {
        // The error itself is not logged: it may carry request or key material.
        return report("failed", `${step}_error`);
    }
}
