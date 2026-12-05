/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Node environment on purpose: `@matrix-org/matrix-sdk-crypto-wasm` loads its real WebAssembly under Node's
// conditions, so the first tests below run the SDK this Element ships, not a mock.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, type MatrixClient } from "matrix-js-sdk/src/matrix";
import { CryptoEvent } from "matrix-js-sdk/src/crypto-api";

import { sessionProofHeader, watchProofReadiness } from "./AgentsWriteProof";

const HOMESERVER = "https://hs.test";
const USER = "@pessoa:lab.test";
const DEVICE = "DEV";
const ORIGIN = "https://agentes.exemplo.org";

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

const DIGEST = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const VECTOR =
    "chat.agentes.session_proof.v1\nhttps://agentes.exemplo.org\nAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\nPOST\n/clawdia/session\n47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU\n@pessoa:lab.test\nDEV\n";

afterEach(() => vi.unstubAllGlobals());

describe("the SDK's session proof signer", () => {
    it("signs the fixed API vector with the device's published key using the real SDK", async () => {
        vi.stubGlobal("window", { location: { origin: ORIGIN } });
        const client = await realClient();
        try {
            const { ed25519 } = await client.getCrypto()!.getOwnDeviceKeys();
            const header = await sessionProofHeader(client, DIGEST);
            const [version, challenge, signature, device] = header.split(".");
            expect([version, challenge, device]).toEqual(["v1", DIGEST, DEVICE]);
            expect(await verifies(VECTOR, signature, ed25519)).toBe(true);
            expect(await verifies(VECTOR.replace("POST", "GET"), signature, ed25519)).toBe(false);
        } finally {
            client.stopClient();
        }
    });

    it("selects the device signature even when the master signature comes first", async () => {
        vi.stubGlobal("window", { location: { origin: ORIGIN } });
        const deviceSignature = "A".repeat(86);
        const free = vi.fn();
        const sign = vi.fn(async (_text: string) => ({
            asJSON: () =>
                JSON.stringify({ [USER]: { "ed25519:leader": "B".repeat(86), "ed25519:DEV": deviceSignature } }),
            free,
        }));
        const client = {
            getDeviceId: () => DEVICE,
            getSafeUserId: () => USER,
            getCrypto: () => ({ olmMachine: { sign } }),
        } as unknown as MatrixClient;
        expect(await sessionProofHeader(client, DIGEST)).toBe(`v1.${DIGEST}.${deviceSignature}.DEV`);
        expect(sign).toHaveBeenCalledWith(VECTOR);
        expect(free).toHaveBeenCalledOnce();
    });

    it.each(["not.valid", "device 1", "A".repeat(65), "a:b"])("reports invalid device ID %s", async (id) => {
        const client = { getDeviceId: () => id } as unknown as MatrixClient;
        await expect(sessionProofHeader(client, DIGEST)).rejects.toMatchObject({ reason: "no_device" });
    });

    it("rechecks cross-signing readiness on trust and key events and removes listeners", async () => {
        const client = createClient({ baseUrl: HOMESERVER, userId: USER, deviceId: DEVICE });
        const update = vi.fn();
        let crossSigningVerified = false;
        vi.spyOn(client, "getCrypto").mockReturnValue({
            olmMachine: { sign: () => undefined },
            getDeviceVerificationStatus: async () => ({ signedByOwner: true, crossSigningVerified }),
        } as unknown as ReturnType<MatrixClient["getCrypto"]>);
        const stop = watchProofReadiness(client, update);
        try {
            await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith("not_verified"));
            crossSigningVerified = true;
            client.emit(CryptoEvent.UserTrustStatusChanged, USER, {} as never);
            await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith("ready"));
            crossSigningVerified = false;
            client.emit(CryptoEvent.KeysChanged, {});
            await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith("not_verified"));
        } finally {
            stop();
        }
        expect(client.listenerCount(CryptoEvent.UserTrustStatusChanged)).toBe(0);
        expect(client.listenerCount(CryptoEvent.KeysChanged)).toBe(0);
        expect(client.listenerCount(CryptoEvent.DevicesUpdated)).toBe(0);
    });
});
