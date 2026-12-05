/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { type MatrixClient } from "matrix-js-sdk/src/matrix";
import { CryptoEvent } from "matrix-js-sdk/src/crypto-api";

/** The proof of possession used to open the agents center session (design rev. 7, section 7.2). */
export const PROOF_HEADER = "X-Element-Agents-Proof";
export const SESSION_ROUTE = "/clawdia/session";

const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/;
const BASE64_86 = /^[A-Za-z0-9+/]{86}$/;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PERSON = /^@[\x21-\x7e]{1,254}$/;

/** Why this device cannot prove a write. Each one is meant to become a message on the screen, before any click. */
export type SigningFailure =
    | "no_crypto"
    | "no_signer"
    | "no_device"
    | "no_device_signature"
    | "invalid_field"
    | "signing_failed";

export class WriteProofUnavailable extends Error {
    public readonly reason: SigningFailure;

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
/**
 * Whether a write from this device can pass the API, checked when the screen opens (design, sections 4 and 6), so a
 * device that cannot sign or is not verified shows why and leads to verification instead of failing on the click.
 * The API decides anyway: this only spares a refusal.
 */
async function proofReadiness(client: MatrixClient): Promise<"ready" | SigningFailure | "not_verified"> {
    const crypto = client.getCrypto();
    const deviceId = client.getDeviceId();
    if (!crypto) return "no_crypto";
    if (!deviceId || !DEVICE_ID.test(deviceId)) return "no_device";
    if (!deviceSigner(client)) return "no_signer";
    const status = await crypto.getDeviceVerificationStatus(client.getSafeUserId(), deviceId);
    return status?.crossSigningVerified ? "ready" : "not_verified";
}

/**
 * Sign `text` with this device's key and return only the `ed25519:<device_id>` signature (unpadded standard base64,
 * 86 characters). The master key's signature, if the SDK adds one, never leaves this function.
 */
async function signWithDevice(client: MatrixClient, text: string): Promise<string> {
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

/** Recheck what the SDK reports when the current user's device or cross-signing identity changes. */
export function watchProofReadiness(
    client: MatrixClient,
    onChange: (state: Awaited<ReturnType<typeof proofReadiness>>) => void,
): () => void {
    let generation = 0;
    const refresh = (): void => {
        const current = ++generation;
        void proofReadiness(client)
            .catch(() => "signing_failed" as const)
            .then((state) => {
                if (current === generation) onChange(state);
            });
    };
    const trustChanged = (userId: string): void => {
        if (userId === client.getUserId()) refresh();
    };
    const devicesChanged = (users: string[]): void => {
        if (users.includes(client.getSafeUserId())) refresh();
    };
    client.on(CryptoEvent.UserTrustStatusChanged, trustChanged);
    client.on(CryptoEvent.KeysChanged, refresh);
    client.on(CryptoEvent.DevicesUpdated, devicesChanged);
    refresh();
    return () => {
        generation++;
        client.off(CryptoEvent.UserTrustStatusChanged, trustChanged);
        client.off(CryptoEvent.KeysChanged, refresh);
        client.off(CryptoEvent.DevicesUpdated, devicesChanged);
    };
}

/** The port calls this with the summary of the OpenID token; the token itself never leaves the port. */
export async function sessionProofHeader(client: MatrixClient, tokenDigest: string): Promise<string> {
    const deviceId = client.getDeviceId();
    if (!deviceId || !DEVICE_ID.test(deviceId)) throw new WriteProofUnavailable("no_device");
    const audience = window.location.origin;
    const userId = client.getSafeUserId();
    if (!BASE64URL_43.test(tokenDigest) || !PERSON.test(userId)) throw new WriteProofUnavailable("invalid_field");
    const emptyBodyDigest = await sha256Base64Url("");
    const lines = [
        "chat.agentes.session_proof.v1",
        audience,
        tokenDigest,
        "POST",
        SESSION_ROUTE,
        emptyBodyDigest,
        userId,
        deviceId,
    ];
    const signature = await signWithDevice(client, lines.join("\n") + "\n");
    return `v1.${tokenDigest}.${signature}.${deviceId}`;
}
