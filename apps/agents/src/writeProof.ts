/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/**
 * Write proof ("prova de escrita", design rev. 4, roadmap 1.14). PROTOTYPE: no route of this API uses this module yet.
 *
 * The Element of the agents signs each write, and the opening of a session (extension 7.2), with the Ed25519 key of
 * the person's device. This module rebuilds the signed text from what the API itself received, checks the signature
 * against the key the homeserver publishes for that device, and accepts only a device verified by the person's
 * cross-signing identity. It keeps nothing that could act for the person: challenges are random, single use and live
 * in memory only.
 *
 * Order of the checks (design, section 2): session, format, authorization (the caller's), then here: the challenge
 * (consumed synchronously, even when a later check fails), the keys (`/keys/query` for that person and device, 10 s,
 * 64 KiB, no cache), the signature against the published device key, and only then the chain (`verifiedDevice`). The
 * signature comes before the chain, so whoever holds only a session learns nothing about a device ID: a verified
 * device and a missing one both answer `proof_invalid` to a signature that does not check.
 */

import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { verifyJson } from "./crossSigning.ts";

/** First line of the text a device signs for a write. */
export const WRITE_PROOF = "chat.agentes.write_proof.v1";
/** First line of the text a device signs to open a session (7.2). */
export const SESSION_PROOF = "chat.agentes.session_proof.v1";
/** The header that carries a proof: `v1.<challenge>.<signature>.<device_id>`. Node lowercases header names. */
export const PROOF_HEADER = "x-element-agents-proof";
/** The session exchange, the only proof path that is not a write. */
export const SESSION_PATH = "/clawdia/session";

/** How long a challenge lives, and how many a session may hold (the fifth ends the oldest). */
export const CHALLENGE_TTL_MS = 60_000;
export const CHALLENGES_PER_SESSION = 4;
/** Deadline and largest answer of the `/keys/query` behind a proof. */
export const KEYS_TIMEOUT_MS = 10_000;
export const MAX_KEYS_BYTES = 64 * 1024;

const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/u;
const BASE64_86 = /^[A-Za-z0-9+/]{86}$/u;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const METHOD = /^[A-Z]{1,16}$/u;
/** Printable ASCII without space, as the design requires of the person before the text is built. */
const PERSON = /^@[\x21-\x7e]{1,254}$/u;
const SEGMENT = /^[A-Za-z0-9._~-]+$/u;
const MAX_PATH = 512;

type Json = Record<string, unknown>;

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

function unpadded(bytes: Buffer): string {
    return bytes.toString("base64").replace(/=+$/u, "");
}

/** The bytes of `text`, only if it is exactly `length` bytes in unpadded standard base64. */
function strictBase64(text: unknown, length: number): Buffer | undefined {
    if (typeof text !== "string") return undefined;
    // Node's decoder skips what it does not understand, so only an identical re-encoding proves the text.
    const bytes = Buffer.from(text, "base64");
    return bytes.length === length && unpadded(bytes) === text ? bytes : undefined;
}

/** SHA-256 in unpadded base64url: the digest of a body (line 6) and the challenge of a session (7.2). */
export function sha256Base64Url(bytes: Uint8Array | string): string {
    return createHash("sha256").update(bytes).digest("base64url");
}

/** The challenge of a session exchange: the SHA-256 of the OpenID token itself, which the API recomputes. */
export function sessionChallenge(openIdToken: string): string {
    return sha256Base64Url(openIdToken);
}

/**
 * Whether `path` is in the grammar of proof paths: `/clawdia/` and segments of `[A-Za-z0-9._~-]+` separated by `/`,
 * none of them `.` or `..`; so no query, no `%`, no `//`, no absolute form. The API routes and checks on this same raw
 * text, and refuses anything else before routing.
 */
export function isProofPath(path: string): boolean {
    if (path.length > MAX_PATH || !path.startsWith("/clawdia/")) return false;
    return path
        .slice("/clawdia/".length)
        .split("/")
        .every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..");
}

/** Whether `origin` is a serialized origin, as `ELEMENT_AGENTS_PUBLIC_ORIGIN` must be (checked at start-up). */
export function isAudience(origin: string): boolean {
    try {
        const url = new URL(origin);
        return (url.protocol === "https:" || url.protocol === "http:") && url.origin === origin;
    } catch {
        return false;
    }
}

/** What a device signs. Every field is validated before the text is built, so no field can carry a line break. */
export interface ProofStatement {
    kind: "write" | "session";
    /** The public origin of the API, from configuration, never from the `Host` header. */
    audience: string;
    challenge: string;
    method: string;
    path: string;
    /** SHA-256 of the exact body bytes (of the empty body when there is none). */
    bodySha256: string;
    userId: string;
    deviceId: string;
}

/** The eight lines of a proof, each ending in `\n`, or `undefined` when a field is outside its grammar. */
export function proofText(statement: ProofStatement): string | undefined {
    const { kind, audience, challenge, method, path, bodySha256, userId, deviceId } = statement;
    if (
        (kind !== "write" && kind !== "session") ||
        !isAudience(audience) ||
        !BASE64URL_43.test(challenge) ||
        !METHOD.test(method) ||
        !isProofPath(path) ||
        !BASE64URL_43.test(bodySha256) ||
        !PERSON.test(userId) ||
        !DEVICE_ID.test(deviceId)
    )
        return undefined;
    const first = kind === "session" ? SESSION_PROOF : WRITE_PROOF;
    return [first, audience, challenge, method, path, bodySha256, userId, deviceId].map((line) => `${line}\n`).join("");
}

/** A well-formed proof header. */
export interface ProofHeader {
    challenge: string;
    /** The device's signature, unpadded standard base64 (86 characters). */
    signature: string;
    deviceId: string;
}

/**
 * Parse `v1.<challenge>.<signature>.<device_id>`: 43 characters of base64url, 86 of standard base64, a device ID of
 * `[A-Za-z0-9_-]{1,64}`. None of these alphabets has a dot, so the split is unambiguous. Anything else, including a
 * repeated header or a second (master key) signature, is `undefined`: the API answers `proof_required`.
 */
export function parseProofHeader(value: string | string[] | undefined): ProofHeader | undefined {
    if (typeof value !== "string") return undefined;
    const parts = value.split(".");
    if (parts.length !== 4 || parts[0] !== "v1") return undefined;
    const [, challenge, signature, deviceId] = parts;
    if (!BASE64URL_43.test(challenge) || !BASE64_86.test(signature) || !DEVICE_ID.test(deviceId)) return undefined;
    return { challenge, signature, deviceId };
}

/** Whether `signature` is an Ed25519 signature of the UTF-8 bytes of `text` by `publicKey` (unpadded base64). */
export function verifyText(text: string, signature: string, publicKey: unknown): boolean {
    const signatureBytes = strictBase64(signature, 64);
    const keyBytes = strictBase64(publicKey, 32);
    if (!signatureBytes || !keyBytes) return false;
    try {
        const key = createPublicKey({
            key: { kty: "OKP", crv: "Ed25519", x: keyBytes.toString("base64url") },
            format: "jwk",
        });
        return verify(null, Buffer.from(text, "utf8"), key, signatureBytes);
    } catch {
        return false;
    }
}

/** The public key of a cross-signing key object of `userId`: `user_id`, `usage` exactly `[usage]`, one key only. */
function crossSigningKey(object: unknown, userId: string, usage: string): string | undefined {
    const usages = field(object, "usage");
    const keys = field(object, "keys");
    if (field(object, "user_id") !== userId || !Array.isArray(usages) || usages.length !== 1 || usages[0] !== usage)
        return undefined;
    if (!isRecord(keys)) return undefined;
    const entries = Object.entries(keys);
    if (entries.length !== 1) return undefined;
    const [[id, key]] = entries;
    return typeof key === "string" && id === `ed25519:${key}` && strictBase64(key, 32) ? key : undefined;
}

/** Why a device is not verified, in the order the chain is checked. */
export type UnverifiedReason =
    | "no_identity"
    | "master_malformed"
    | "self_signing_malformed"
    | "self_signing_not_signed_by_master"
    | "device_absent"
    | "device_malformed"
    | "device_not_self_signed"
    | "device_not_cross_signed"
    | "dehydrated";

export type DeviceCheck =
    | { verified: true; deviceKey: string; masterKey: string; selfSigningKey: string }
    | { verified: false; reason: UnverifiedReason };

/**
 * Whether `deviceId` of `userId` is verified by the person's own cross-signing identity, in a `/keys/query` answer
 * (design, section 2, step 7):
 *  - master and self-signing keys well formed: `user_id`, `usage` and a single key;
 *  - the master key's signature over the self-signing key;
 *  - the device with the right `user_id` and `device_id`, the key `ed25519:<device_id>`, its own signature and the
 *    self-signing key's signature;
 *  - not dehydrated: `dehydrated` absent or `false` (the flag is inside the signed object, so the homeserver cannot
 *    remove it without breaking the device's own signature).
 * Nothing here trusts the homeserver beyond publishing: every link is a signature checked by this function.
 */
export function verifiedDevice(keys: unknown, userId: string, deviceId: string): DeviceCheck {
    const unverified = (reason: UnverifiedReason): DeviceCheck => ({ verified: false, reason });
    const masterObject = field(keys, "master_keys", userId);
    const selfSigningObject = field(keys, "self_signing_keys", userId);
    if (masterObject === undefined && selfSigningObject === undefined) return unverified("no_identity");
    const masterKey = crossSigningKey(masterObject, userId, "master");
    if (!masterKey) return unverified("master_malformed");
    const selfSigningKey = crossSigningKey(selfSigningObject, userId, "self_signing");
    if (!selfSigningKey || !isRecord(selfSigningObject)) return unverified("self_signing_malformed");
    const bySigner = field(selfSigningObject, "signatures", userId, `ed25519:${masterKey}`);
    if (!verifyJson(selfSigningObject, bySigner, masterKey)) return unverified("self_signing_not_signed_by_master");

    const device = field(keys, "device_keys", userId, deviceId);
    if (!isRecord(device)) return unverified("device_absent");
    const deviceKey = field(device, "keys", `ed25519:${deviceId}`);
    if (device.user_id !== userId || device.device_id !== deviceId || typeof deviceKey !== "string")
        return unverified("device_malformed");
    if (!verifyJson(device, field(device, "signatures", userId, `ed25519:${deviceId}`), deviceKey))
        return unverified("device_not_self_signed");
    if (!verifyJson(device, field(device, "signatures", userId, `ed25519:${selfSigningKey}`), selfSigningKey))
        return unverified("device_not_cross_signed");
    if (Object.hasOwn(device, "dehydrated") && device.dehydrated !== false) return unverified("dehydrated");
    return { verified: true, deviceKey, masterKey, selfSigningKey };
}

/** The result of a proof. `deviceKey` and `masterKey` go to the history (`admin_log`) of a write. */
export type ProofOutcome =
    | { ok: true; deviceId: string; deviceKey: string; masterKey: string }
    | { ok: false; error: "proof_invalid"; reason: string }
    | { ok: false; error: "device_not_verified"; reason: UnverifiedReason };

/**
 * Steps 6 and 7 of section 2 over a complete `/keys/query` answer: the signature against the key published for that
 * device first, then the chain. `proof_invalid` for an absent device or a signature that does not check, and only
 * after a good signature `device_not_verified`.
 */
export function checkProof(keys: unknown, statement: ProofStatement, signature: string): ProofOutcome {
    const text = proofText(statement);
    if (!text) return { ok: false, error: "proof_invalid", reason: "statement" };
    const deviceKey = field(
        keys,
        "device_keys",
        statement.userId,
        statement.deviceId,
        "keys",
        `ed25519:${statement.deviceId}`,
    );
    if (typeof deviceKey !== "string") return { ok: false, error: "proof_invalid", reason: "device_absent" };
    if (!verifyText(text, signature, deviceKey)) return { ok: false, error: "proof_invalid", reason: "signature" };
    const device = verifiedDevice(keys, statement.userId, statement.deviceId);
    if (!device.verified) return { ok: false, error: "device_not_verified", reason: device.reason };
    return { ok: true, deviceId: statement.deviceId, deviceKey: device.deviceKey, masterKey: device.masterKey };
}

/** A `/keys/query` answer good enough to judge a proof, or why there is none (the API answers 503). */
export type KeysAnswer = { ok: true; body: Json; ms: number } | { ok: false; reason: string; ms: number };

/** A `/keys/query` for one device of one person, with one credential (an active agent, or the appservice). */
export type KeysQuery = (userId: string, deviceId: string) => Promise<KeysAnswer>;

/**
 * `POST /_matrix/client/v3/keys/query` asking only for `deviceId` of `userId`, with `accessToken` (an active agent's,
 * or the appservice's): 10 s, 64 KiB, no redirects, no cache. The answer must be 200, without `failures`, and name the
 * person: Synapse leaves out, with a 200 and no `failures`, a person the querying account may not see (MSC4263), so
 * a missing person is "unavailable" and never "no such device".
 */
export function homeserverKeys(
    homeserver: string,
    accessToken: string,
    options: { timeoutMs?: number; maxBytes?: number; fetch?: typeof globalThis.fetch; now?: () => number } = {},
): KeysQuery {
    const {
        timeoutMs = KEYS_TIMEOUT_MS,
        maxBytes = MAX_KEYS_BYTES,
        fetch = globalThis.fetch,
        now = performance.now.bind(performance),
    } = options;
    return async (userId, deviceId) => {
        const started = now();
        const done = (answer: { ok: true; body: Json } | { ok: false; reason: string }): KeysAnswer => ({
            ...answer,
            ms: now() - started,
        });
        let response: Response;
        try {
            response = await fetch(`${homeserver}/_matrix/client/v3/keys/query`, {
                method: "POST",
                headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
                body: JSON.stringify({ device_keys: { [userId]: [deviceId] } }),
                redirect: "error",
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch {
            return done({ ok: false, reason: "keys_unreachable" });
        }
        const body = await boundedJson(response, maxBytes).catch(() => "too_large" as const);
        if (body === "too_large") return done({ ok: false, reason: "keys_too_large" });
        if (response.status !== 200) return done({ ok: false, reason: `keys_http_${response.status}` });
        if (!isRecord(body) || !isRecord(body.device_keys)) return done({ ok: false, reason: "keys_invalid" });
        const failures = body.failures;
        if (failures !== undefined && (!isRecord(failures) || Object.keys(failures).length))
            return done({ ok: false, reason: "keys_failures" });
        if (!isRecord(field(body, "device_keys", userId))) return done({ ok: false, reason: "keys_person_missing" });
        return done({ ok: true, body });
    };
}

/** The JSON of `response`, read up to `maxBytes`; a larger answer is cancelled and throws. */
async function boundedJson(response: Response, maxBytes: number): Promise<unknown> {
    if (Number(response.headers.get("content-length")) > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("too_large");
    }
    if (!response.body) return undefined;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (
        let part = await reader.read().catch(() => undefined);
        part && !part.done;
        part = await reader.read().catch(() => undefined)
    ) {
        size += part.value.byteLength;
        if (size > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error("too_large");
        }
        chunks.push(part.value);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        return undefined;
    }
}

/**
 * Challenges of the write proof: random, 60 s, single use, bound to the session that asked (by a key the caller
 * derives from it, never the session token itself), at most four alive per session. Memory only: a restart forgets
 * them and the client asks for another.
 */
export class ProofChallenges {
    private readonly live = new Map<string, { session: string; expiresAt: number }>();
    private readonly now: () => number;
    private readonly ttlMs: number;
    private readonly perSession: number;

    public constructor(now: () => number, ttlMs = CHALLENGE_TTL_MS, perSession = CHALLENGES_PER_SESSION) {
        this.now = now;
        this.ttlMs = ttlMs;
        this.perSession = perSession;
    }

    private prune(): void {
        const now = this.now();
        for (const [challenge, entry] of this.live) if (entry.expiresAt <= now) this.live.delete(challenge);
    }

    /** A new challenge for `session`; beyond the limit, the session's oldest one ends. */
    public issue(session: string): string {
        this.prune();
        const own = [...this.live].filter(([, entry]) => entry.session === session);
        own.sort(([, a], [, b]) => a.expiresAt - b.expiresAt);
        for (const [challenge] of own.slice(0, Math.max(0, own.length - this.perSession + 1)))
            this.live.delete(challenge);
        const challenge = randomBytes(32).toString("base64url");
        this.live.set(challenge, { session, expiresAt: this.now() + this.ttlMs });
        return challenge;
    }

    /**
     * Spend `challenge`, synchronously: it is gone after this call whatever the answer, so of two requests racing with
     * it only one gets `true`. `false` for an unknown, expired or used challenge, or one issued to another session.
     */
    public consume(session: string, challenge: string): boolean {
        const entry = this.live.get(challenge);
        this.live.delete(challenge);
        return entry !== undefined && entry.session === session && entry.expiresAt > this.now();
    }

    /** Forget every challenge of a session that ended. */
    public endSession(session: string): void {
        for (const [challenge, entry] of this.live) if (entry.session === session) this.live.delete(challenge);
    }

    public get size(): number {
        return this.live.size;
    }
}

/** What a session holds once a proof opened it (7.2): writes through it must come from this device and key. */
export interface BoundDevice {
    deviceId: string;
    deviceKey: string;
}

export type WriteProofResult =
    | ProofOutcome
    | { ok: false; error: "proof_required" }
    | { ok: false; error: "challenge_expired" }
    | { ok: false; error: "proof_unavailable"; reason: string };

/**
 * Section 2, steps 4 to 7, for one write whose session, format and authorization the caller already checked: the
 * challenge (consumed synchronously, before anything is awaited), the session's device when it has one, the keys and
 * then `checkProof`. The caller records the write in the same synchronous step that rechecks authorization and version.
 */
export async function proveWrite(
    request: {
        header: string | string[] | undefined;
        session: string;
        bound?: BoundDevice;
        audience: string;
        method: string;
        path: string;
        body: Uint8Array | string;
        userId: string;
    },
    challenges: ProofChallenges,
    keys: KeysQuery,
): Promise<WriteProofResult> {
    const header = parseProofHeader(request.header);
    if (!header) return { ok: false, error: "proof_required" };
    if (!challenges.consume(request.session, header.challenge)) return { ok: false, error: "challenge_expired" };
    if (request.bound && request.bound.deviceId !== header.deviceId)
        return { ok: false, error: "proof_invalid", reason: "other_device" };
    const answer = await keys(request.userId, header.deviceId);
    if (!answer.ok) return { ok: false, error: "proof_unavailable", reason: answer.reason };
    const outcome = checkProof(
        answer.body,
        {
            kind: "write",
            audience: request.audience,
            challenge: header.challenge,
            method: request.method,
            path: request.path,
            bodySha256: sha256Base64Url(request.body),
            userId: request.userId,
            deviceId: header.deviceId,
        },
        header.signature,
    );
    // A device ID can come back with other keys (logged out, then in again with the same ID).
    if (outcome.ok && request.bound && outcome.deviceKey !== request.bound.deviceKey)
        return { ok: false, error: "proof_invalid", reason: "other_device" };
    return outcome;
}

/**
 * Extension 7.2, step 4 of its order: the proof of a session exchange, once the caller checked the formats, asked the
 * homeserver who the OpenID token names, found the person allowed and spent the token (always, whatever happens
 * here). The challenge is the SHA-256 of that token, recomputed here; the body is the exchange's (empty) body.
 * Only after `ok` does the caller take from the person's exchange limit, issue the session bound to the device and
 * end the oldest one, so an invalid proof neither spends that limit nor ends a session.
 */
export async function proveSession(
    request: {
        header: string | string[] | undefined;
        openIdToken: string;
        audience: string;
        body: Uint8Array | string;
        userId: string;
    },
    keys: KeysQuery,
): Promise<WriteProofResult> {
    const header = parseProofHeader(request.header);
    if (!header) return { ok: false, error: "proof_required" };
    if (header.challenge !== sessionChallenge(request.openIdToken))
        return { ok: false, error: "proof_invalid", reason: "challenge" };
    const answer = await keys(request.userId, header.deviceId);
    if (!answer.ok) return { ok: false, error: "proof_unavailable", reason: answer.reason };
    return checkProof(
        answer.body,
        {
            kind: "session",
            audience: request.audience,
            challenge: header.challenge,
            method: "POST",
            path: SESSION_PATH,
            bodySha256: sha256Base64Url(request.body),
            userId: request.userId,
            deviceId: header.deviceId,
        },
        header.signature,
    );
}
