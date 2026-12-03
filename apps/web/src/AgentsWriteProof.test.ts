/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Node environment on purpose: `@matrix-org/matrix-sdk-crypto-wasm` loads its real WebAssembly under Node's
// conditions, so the first tests below run the SDK this Element ships, not a mock.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, type MatrixClient } from "matrix-js-sdk/src/matrix";

import {
    canSign,
    fetchWithProof,
    PROOF_HEADER,
    proofReadiness,
    proofText,
    sessionProofHeader,
    sha256Base64Url,
    signWithDevice,
    WriteProofUnavailable,
    type ProofStatement,
} from "./AgentsWriteProof";

const HOMESERVER = "https://hs.test";
const USER = "@pessoa:hs.test";
const DEVICE = "PROTODEVICE";
const ORIGIN = "https://agentes.hs.test";

/** Just enough homeserver for the crypto machine to start: key upload and queries answer, everything else 404. */
async function homeserver(input: RequestInfo | URL): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const json = (status: number, body: object): Response =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.pathname.endsWith("/keys/upload")) return json(200, { one_time_key_counts: { signed_curve25519: 50 } });
    if (url.pathname.endsWith("/keys/query")) return json(200, { device_keys: {}, failures: {} });
    return json(404, { errcode: "M_NOT_FOUND", error: "Not found" });
}

/** A client of the real SDK with the real crypto machine, in memory. */
async function realClient(): Promise<MatrixClient> {
    const client = createClient({
        baseUrl: HOMESERVER,
        userId: USER,
        deviceId: DEVICE,
        accessToken: "test-only-access-token",
        fetchFn: homeserver as typeof fetch,
    });
    await client.initRustCrypto({ useIndexedDB: false });
    // initRustCrypto starts a key backup check in the background; let it end before a test stops (frees) the machine.
    await client.getCrypto()!.checkKeyBackupAndEnable();
    return client;
}

function base64(text: string): Uint8Array<ArrayBuffer> {
    return Uint8Array.from(atob(text.padEnd(Math.ceil(text.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
}

/** Ed25519 verification with WebCrypto: shares no code with the SDK or the module under test. */
async function verifies(text: string, signature: string, publicKey: string): Promise<boolean> {
    const key = await globalThis.crypto.subtle.importKey("raw", base64(publicKey), { name: "Ed25519" }, false, [
        "verify",
    ]);
    return globalThis.crypto.subtle.verify({ name: "Ed25519" }, key, base64(signature), new TextEncoder().encode(text));
}

function statement(overrides: Partial<ProofStatement> = {}): ProofStatement {
    return {
        kind: "write",
        audience: ORIGIN,
        challenge: "A".repeat(43),
        method: "PUT",
        path: "/clawdia/agents/a1b2/soul",
        bodySha256: "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU",
        userId: USER,
        deviceId: DEVICE,
        ...overrides,
    };
}

describe("the SDK's device signer, which this module reaches through a private field", () => {
    // These tests fail when an update of matrix-js-sdk or matrix-sdk-crypto-wasm removes, renames or changes
    // `RustCrypto.olmMachine` or `OlmMachine.sign`. Then the write proof needs plan B (design, section 8) or a new
    // access, before the update ships.
    it("is where the module expects it: RustCrypto.olmMachine.sign, an own property and a method", async () => {
        const client = await realClient();
        const crypto = client.getCrypto() as unknown as Record<string, unknown>;
        expect(crypto.constructor.name).toBe("RustCrypto");
        expect(Object.hasOwn(crypto, "olmMachine")).toBe(true);
        const machine = crypto.olmMachine as Record<string, unknown>;
        expect(typeof machine.sign).toBe("function");
        expect((machine.sign as (message: string) => unknown).length).toBe(1);
        expect(canSign(client)).toBe(true);
        client.stopClient();
    });

    it("signs the UTF-8 bytes of the text with the key the device publishes, and gives back only that signature", async () => {
        const client = await realClient();
        const { ed25519 } = await client.getCrypto()!.getOwnDeviceKeys();
        const text = proofText(statement());
        const started = performance.now();
        const signature = await signWithDevice(client, text);
        const elapsed = performance.now() - started;
        expect(signature).toMatch(/^[A-Za-z0-9+/]{86}$/);
        expect(await verifies(text, signature, ed25519)).toBe(true);
        expect(await verifies(text.replace("PUT", "POST"), signature, ed25519)).toBe(false);
        // Non-ASCII content is signed as UTF-8, the bytes the API rebuilds.
        const accented = "chat.agentes.write_proof.v1\nação\n";
        expect(await verifies(accented, await signWithDevice(client, accented), ed25519)).toBe(true);
        expect(elapsed).toBeLessThan(1000);
        client.stopClient();
    });

    it("returns what the SDK returns: a Signatures object whose JSON has the device key", async () => {
        const client = await realClient();
        const machine = (
            client.getCrypto() as unknown as { olmMachine: { sign(m: string): Promise<{ asJSON(): string }> } }
        ).olmMachine;
        const signatures = JSON.parse((await machine.sign("x")).asJSON());
        expect(Object.keys(signatures)).toEqual([USER]);
        expect(Object.keys(signatures[USER])).toContain(`ed25519:${DEVICE}`);
        client.stopClient();
    });

    it("says why when there is no crypto, and a device without cross-signing is not ready", async () => {
        const bare = createClient({
            baseUrl: HOMESERVER,
            userId: USER,
            deviceId: DEVICE,
            fetchFn: homeserver as typeof fetch,
        });
        expect(canSign(bare)).toBe(false);
        await expect(signWithDevice(bare, "x")).rejects.toMatchObject({ reason: "no_crypto" });
        expect(await proofReadiness(bare)).toBe("no_crypto");
        const client = await realClient();
        expect(await proofReadiness(client)).toBe("not_verified");
        client.stopClient();
    });
});

describe("the proof text", () => {
    it("is the eight lines of the API, each with a line feed", () => {
        expect(proofText(statement()).split("\n")).toEqual([
            "chat.agentes.write_proof.v1",
            ORIGIN,
            "A".repeat(43),
            "PUT",
            "/clawdia/agents/a1b2/soul",
            "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU",
            USER,
            DEVICE,
            "",
        ]);
    });

    it("refuses a field outside its grammar instead of signing it", () => {
        for (const overrides of [
            { userId: `${USER}\nX` },
            { deviceId: "A.B" },
            { path: "/clawdia/agents/../session" },
            { path: "/clawdia/agents?x" },
            { audience: `${ORIGIN}/` },
            { challenge: "short" },
            { method: "put" },
        ])
            expect(() => proofText(statement(overrides))).toThrow(WriteProofUnavailable);
    });

    it("hashes like the API: SHA-256, base64url, no padding", async () => {
        expect(await sha256Base64Url("")).toBe("47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU");
        expect(await sha256Base64Url('{"a":"ç"}')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });
});

describe("a write with its proof", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    /** A client whose signer is a stand-in that records what it signs. */
    function signingClient(signed: string[]): MatrixClient {
        const sign = async (message: string) => {
            signed.push(message);
            return {
                asJSON: () =>
                    JSON.stringify({
                        [USER]: { [`ed25519:${DEVICE}`]: "S".repeat(86), "ed25519:MASTERKEY": "M".repeat(86) },
                    }),
                free: vi.fn(),
            };
        };
        return {
            getCrypto: () => ({ olmMachine: { sign } }),
            getSafeUserId: () => USER,
            getDeviceId: () => DEVICE,
        } as unknown as MatrixClient;
    }

    it("asks a challenge with the session, signs that exact method, path and body, and sends only the device signature", async () => {
        vi.stubGlobal("window", { location: { origin: ORIGIN } });
        const calls: { url: string; init: RequestInit }[] = [];
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            calls.push({ url, init });
            if (url === "/clawdia/proof-challenges")
                return new Response(JSON.stringify({ challenge: "C".repeat(43), expiresIn: 60 }), { status: 200 });
            return new Response("{}", { status: 200 });
        });
        const signed: string[] = [];
        const body = JSON.stringify({ text: "Sou um agente.", version: 3 });
        await fetchWithProof(signingClient(signed), "eas1_session", {
            method: "PUT",
            path: "/clawdia/agents/a1b2/soul",
            body,
            signal: new AbortController().signal,
        });
        expect(calls.map((call) => [call.init.method, call.url])).toEqual([
            ["POST", "/clawdia/proof-challenges"],
            ["PUT", "/clawdia/agents/a1b2/soul"],
        ]);
        expect(signed).toEqual([
            proofText(statement({ challenge: "C".repeat(43), bodySha256: await sha256Base64Url(body) })),
        ]);
        const headers = calls[1].init.headers as Record<string, string>;
        expect(headers[PROOF_HEADER]).toBe(`v1.${"C".repeat(43)}.${"S".repeat(86)}.${DEVICE}`);
        expect(headers.Authorization).toBe("Bearer eas1_session");
        expect(JSON.stringify(headers)).not.toContain("M".repeat(86));
    });

    it("tries once more with a new challenge when the first expired, and not again", async () => {
        vi.stubGlobal("window", { location: { origin: ORIGIN } });
        let challenges = 0;
        let writes = 0;
        vi.stubGlobal("fetch", async (url: string) => {
            if (url === "/clawdia/proof-challenges")
                return new Response(JSON.stringify({ challenge: String(++challenges).repeat(43) }), { status: 200 });
            writes++;
            return new Response(JSON.stringify({ error: "challenge_expired" }), { status: 403 });
        });
        const response = await fetchWithProof(signingClient([]), "eas1_session", {
            method: "PUT",
            path: "/clawdia/agents/a1b2/soul",
            body: "{}",
            signal: new AbortController().signal,
        });
        expect(response.status).toBe(403);
        expect([challenges, writes]).toEqual([2, 2]);
    });

    it("signs a session proof over the digest it is given, never anything else", async () => {
        vi.stubGlobal("window", { location: { origin: ORIGIN } });
        const signed: string[] = [];
        const digest = await sha256Base64Url("the-openid-token");
        const header = await sessionProofHeader(signingClient(signed), digest, "");
        expect(header.startsWith(`v1.${digest}.`)).toBe(true);
        expect(signed[0].split("\n").slice(0, 6)).toEqual([
            "chat.agentes.session_proof.v1",
            ORIGIN,
            digest,
            "POST",
            "/clawdia/session",
            "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU",
        ]);
    });
});
