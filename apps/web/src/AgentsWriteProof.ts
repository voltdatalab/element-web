/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { type MatrixClient } from "matrix-js-sdk/src/matrix";

/*
 * Write proof of the agents center ("prova de escrita", design rev. 4, roadmap 1.14). PROTOTYPE.
 *
 * The agents API accepts a write, and (extension 7.2) the opening of a session, only with a signature by the Ed25519
 * key of this device over a fixed eight-line text. It checks that signature against the key the homeserver publishes
 * for the device, and accepts only a device verified by the person's cross-signing identity. The device's private key
 * never leaves the crypto module; the API keeps nothing that signs.
 *
 * This is the only module of this Element that signs that text. It signs with `OlmMachine.sign` (public in
 * `@matrix-org/matrix-sdk-crypto-wasm`), reached through `RustCrypto.olmMachine`, which is private in the typings of
 * `matrix-js-sdk` only. The access is in one place, `deviceSigner`, and `AgentsWriteProof.test.ts` fails when an SDK
 * update removes or changes the field or the method.
 */

/** First line of the text signed for a write. */
export const WRITE_PROOF = "chat.agentes.write_proof.v1";
/** First line of the text signed to open a session (7.2). */
export const SESSION_PROOF = "chat.agentes.session_proof.v1";
export const PROOF_HEADER = "X-Element-Agents-Proof";
/** The session exchange; its challenge is the SHA-256 of the OpenID token, computed inside `fetchAgentsApi`. */
export const SESSION_ROUTE = "/clawdia/session";
/** Where the screen asks for a write challenge, with the session. */
export const CHALLENGE_ROUTE = "/clawdia/proof-challenges";

const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/;
const BASE64_86 = /^[A-Za-z0-9+/]{86}$/;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PERSON = /^@[\x21-\x7e]{1,254}$/;
const SEGMENT = /^[A-Za-z0-9._~-]+$/;

/** Why this device cannot prove a write. Each one is meant to become a message on the screen, before any click. */
export class WriteProofUnavailable extends Error {
    public readonly reason: "no_crypto" | "no_signer" | "no_device" | "no_device_signature" | "invalid_field";

    public constructor(reason: WriteProofUnavailable["reason"]) {
        super(reason);
        this.name = "WriteProofUnavailable";
        this.reason = reason;
    }
}

/** What `OlmMachine.sign` returns (a wasm `Signatures`), as far as this module relies on it. */
interface Signatures {
    asJSON(): string;
    free?(): void;
}

/**
 * THE ONLY ACCESS TO A PRIVATE FIELD OF THE SDK. `matrix-js-sdk` 45.0.0 keeps the crypto machine in
 * `RustCrypto.olmMachine` (`private readonly` in `rust-crypto.d.ts`, an ordinary property at run time; the fork's
 * minifier does not rename properties), and `matrix-sdk-crypto-wasm` 18.9.0 exposes `OlmMachine.sign(message)`, which
 * signs the UTF-8 bytes of `message` with the device key and, when this client holds the identity, with the master key.
 */
function deviceSigner(client: MatrixClient): ((message: string) => Promise<Signatures>) | undefined {
    const crypto = client.getCrypto() as unknown as { olmMachine?: { sign?: unknown } } | undefined;
    const machine = crypto?.olmMachine;
    if (!machine || typeof machine.sign !== "function") return undefined;
    const sign = machine.sign as (message: string) => Promise<Signatures>;
    return (message) => sign.call(machine, message);
}

/** Whether this client can sign at all: crypto running and the SDK's signer where this module expects it. */
export function canSign(client: MatrixClient): boolean {
    return Boolean(client.getDeviceId()) && deviceSigner(client) !== undefined;
}

/**
 * Whether a write from this device can pass the API, checked when the screen opens (design, sections 4 and 6), so a
 * device that cannot sign or is not verified shows why and leads to verification instead of failing on the click.
 * The API decides anyway: this only spares a refusal.
 */
export async function proofReadiness(
    client: MatrixClient,
): Promise<"ready" | "no_crypto" | "no_signer" | "not_verified"> {
    const crypto = client.getCrypto();
    const deviceId = client.getDeviceId();
    if (!crypto || !deviceId) return "no_crypto";
    if (!canSign(client)) return "no_signer";
    const status = await crypto.getDeviceVerificationStatus(client.getSafeUserId(), deviceId);
    return status?.crossSigningVerified ? "ready" : "not_verified";
}

/**
 * Sign `text` with this device's key and return only the `ed25519:<device_id>` signature (unpadded standard base64,
 * 86 characters). The master key's signature, if the SDK adds one, never leaves this function.
 */
export async function signWithDevice(client: MatrixClient, text: string): Promise<string> {
    const sign = deviceSigner(client);
    if (!client.getCrypto()) throw new WriteProofUnavailable("no_crypto");
    if (!sign) throw new WriteProofUnavailable("no_signer");
    const userId = client.getSafeUserId();
    const deviceId = client.getDeviceId();
    if (!deviceId || !DEVICE_ID.test(deviceId)) throw new WriteProofUnavailable("no_device");
    const signatures = await sign(text);
    try {
        const all = JSON.parse(signatures.asJSON()) as Record<string, Record<string, unknown> | undefined>;
        const signature = all[userId]?.[`ed25519:${deviceId}`];
        if (typeof signature !== "string" || !BASE64_86.test(signature))
            throw new WriteProofUnavailable("no_device_signature");
        return signature;
    } finally {
        signatures.free?.();
    }
}

/** SHA-256 in unpadded base64url, as the API computes it (line 6, and the challenge of a session). */
export async function sha256Base64Url(data: string | Uint8Array<ArrayBuffer>): Promise<string> {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
    let binary = "";
    for (const byte of digest) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** What a device signs; the API rebuilds the same text from what it received. */
export interface ProofStatement {
    kind: "write" | "session";
    /** The origin of the page that calls the API (`window.location.origin`), never a value received from it. */
    audience: string;
    challenge: string;
    method: string;
    path: string;
    bodySha256: string;
    userId: string;
    deviceId: string;
}

function isProofPath(path: string): boolean {
    return (
        path.length <= 512 &&
        path.startsWith("/clawdia/") &&
        path
            .slice("/clawdia/".length)
            .split("/")
            .every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..")
    );
}

/** The eight lines, each ending in `\n`. Same mould as the API, no serialization library. */
export function proofText(statement: ProofStatement): string {
    const { kind, audience, challenge, method, path, bodySha256, userId, deviceId } = statement;
    let origin: string | undefined;
    try {
        origin = new URL(audience).origin;
    } catch {
        origin = undefined;
    }
    if (
        origin !== audience ||
        !BASE64URL_43.test(challenge) ||
        !/^[A-Z]{1,16}$/.test(method) ||
        !isProofPath(path) ||
        !BASE64URL_43.test(bodySha256) ||
        !PERSON.test(userId) ||
        !DEVICE_ID.test(deviceId)
    )
        throw new WriteProofUnavailable("invalid_field");
    const first = kind === "session" ? SESSION_PROOF : WRITE_PROOF;
    return [first, audience, challenge, method, path, bodySha256, userId, deviceId].map((line) => `${line}\n`).join("");
}

/** `v1.<challenge>.<signature>.<device_id>`. */
export function proofHeader(challenge: string, signature: string, deviceId: string): string {
    return `v1.${challenge}.${signature}.${deviceId}`;
}

/** The statement and signature of a proof by this device, for `kind`, `method`, `path` and `body`. */
async function prove(
    client: MatrixClient,
    statement: Omit<ProofStatement, "audience" | "userId" | "deviceId" | "bodySha256">,
    body: string,
): Promise<string> {
    const deviceId = client.getDeviceId();
    if (!deviceId) throw new WriteProofUnavailable("no_device");
    const text = proofText({
        ...statement,
        audience: window.location.origin,
        bodySha256: await sha256Base64Url(body),
        userId: client.getSafeUserId(),
        deviceId,
    });
    return proofHeader(statement.challenge, await signWithDevice(client, text), deviceId);
}

/**
 * The proof header of a session exchange (7.2). `tokenDigest` is the SHA-256 of the OpenID token, which only
 * `fetchAgentsApi` holds: the token itself never reaches this module, nor the code that called the exchange.
 */
export function sessionProofHeader(client: MatrixClient, tokenDigest: string, body: string): Promise<string> {
    return prove(client, { kind: "session", challenge: tokenDigest, method: "POST", path: SESSION_ROUTE }, body);
}

/**
 * One write of the agents center with its proof: a challenge asked with the session, the proof of this device over
 * that exact method, path and body, and the write itself. A `challenge_expired` answer gets one new attempt with a new
 * challenge and the same body (design, section 2), so a write the first attempt recorded answers 409 the second time.
 * @throws {@link WriteProofUnavailable} when this device cannot sign; nothing is sent then.
 */
export async function fetchWithProof(
    client: MatrixClient,
    session: string,
    init: { method: "POST" | "PUT" | "DELETE"; path: string; body: string; signal: AbortSignal },
): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
        const asked = await fetch(CHALLENGE_ROUTE, {
            method: "POST",
            headers: { Authorization: `Bearer ${session}` },
            signal: init.signal,
        });
        // An API without the proof answers 404: "escrita indisponível nesta versão do serviço".
        if (!asked.ok) return asked;
        const { challenge } = (await asked.json()) as { challenge?: unknown };
        if (typeof challenge !== "string") throw new WriteProofUnavailable("invalid_field");
        const header = await prove(
            client,
            { kind: "write", challenge, method: init.method, path: init.path },
            init.body,
        );
        const response = await fetch(init.path, {
            method: init.method,
            headers: {
                "Authorization": `Bearer ${session}`,
                "Content-Type": "application/json",
                [PROOF_HEADER]: header,
            },
            body: init.body,
            signal: init.signal,
        });
        if (response.status !== 403 || attempt > 0) return response;
        const refusal = (await response
            .clone()
            .json()
            .catch(() => ({}))) as { error?: unknown };
        if (refusal.error !== "challenge_expired") return response;
    }
}
