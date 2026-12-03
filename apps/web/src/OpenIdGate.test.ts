/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type MatrixClient } from "matrix-js-sdk/src/matrix";

import { type AgentsApiRoute, fetchAgentsApi, guardOpenIdFetch, OpenIdTokenRefusedError } from "./OpenIdGate";
import { createClientWithCreds } from "./utils/createMatrixClient";
import { PROOF_HEADER, sha256Base64Url } from "./AgentsWriteProof";

const HOMESERVER = "https://hs.test";
const OWNER = "@owner:hs.test";
const TOKEN_PATH = `/_matrix/client/v3/user/${encodeURIComponent(OWNER)}/openid/request_token`;

interface Call {
    url: string;
    method?: string;
    headers: Headers;
    body?: unknown;
}

/** A stand-in for the network: the homeserver mints OpenID tokens, the agents API creates agents. */
function network(): { calls: Call[]; fetch: typeof globalThis.fetch } {
    const calls: Call[] = [];
    let minted = 0;
    const json = (status: number, body: object): Response =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        calls.push({ url, method: init?.method, headers: new Headers(init?.headers), body: init?.body });
        if (url.endsWith("/openid/request_token"))
            return json(200, {
                access_token: `MintedOpenIdToken${++minted}`,
                token_type: "Bearer",
                matrix_server_name: "hs.test",
                expires_in: 3600,
            });
        if (url === "/clawdia/agents") return json(200, { status: "ready" });
        if (url === "/clawdia/session") return json(200, { session: "eas1_x", userId: OWNER, expiresIn: 900 });
        return json(404, { errcode: "M_UNRECOGNIZED", error: "Unrecognized request" });
    };
    return { calls, fetch };
}

describe("OpenIdGate", () => {
    let net: ReturnType<typeof network>;

    beforeEach(() => {
        net = network();
        vi.stubGlobal("fetch", net.fetch);
        vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() });
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    /** The session's client, as `MatrixClientPeg` creates it: with the guard in front of its fetch. */
    const sessionClient = (): MatrixClient =>
        createClientWithCreds({ homeserverUrl: HOMESERVER, userId: OWNER, accessToken: "test-only-access-token" });

    const create = (client: MatrixClient, headers?: Record<string, string>): Promise<Response> =>
        fetchAgentsApi(client, "/clawdia/agents", {
            headers: { "Content-Type": "application/json", "Idempotency-Key": "request-1", ...headers },
            body: JSON.stringify({ name: "Analista" }),
            signal: new AbortController().signal,
        });

    describe("agent creation", () => {
        it("gets a new token from the homeserver, which only the agents API receives", async () => {
            const client = sessionClient();
            expect((await create(client)).ok).toBe(true);
            expect((await create(client)).ok).toBe(true);

            expect(net.calls.map((call) => [call.method, call.url])).toEqual([
                ["POST", HOMESERVER + TOKEN_PATH],
                ["POST", "/clawdia/agents"],
                ["POST", HOMESERVER + TOKEN_PATH],
                ["POST", "/clawdia/agents"],
            ]);
            const [mint, api, , retry] = net.calls;
            // The homeserver sees the session's access token and nothing of the gate.
            expect(mint.headers.get("Authorization")).toBe("Bearer test-only-access-token");
            expect([...mint.headers.keys()].filter((name) => name.includes("permit"))).toEqual([]);
            // The agents API sees the OpenID token, never the access token; each request gets its own.
            expect(api.headers.get("Authorization")).toBe("MatrixOpenID MintedOpenIdToken1");
            expect(retry.headers.get("Authorization")).toBe("MatrixOpenID MintedOpenIdToken2");
            expect(api.headers.get("Idempotency-Key")).toBe("request-1");
            expect(JSON.stringify([...api.headers.entries()])).not.toContain("test-only-access-token");
        });

        it("replaces an Authorization header the caller gives with the OpenID token", async () => {
            await create(sessionClient(), { authorization: "Bearer test-only-access-token" });
            const api = net.calls[1];
            expect(api.headers.get("Authorization")).toBe("MatrixOpenID MintedOpenIdToken1");
        });

        it("refuses a route that is not on its list, without asking the homeserver", async () => {
            for (const route of [
                "/clawdia/sessions",
                "/clawdia/proof-challenges",
                "/elsewhere",
                "//attacker.example/clawdia/agents",
            ]) {
                await expect(
                    fetchAgentsApi(sessionClient(), route as AgentsApiRoute, {
                        body: "{}",
                        signal: new AbortController().signal,
                    }),
                ).rejects.toBeInstanceOf(OpenIdTokenRefusedError);
            }
            expect(net.calls).toEqual([]);
        });
    });

    describe("the session exchange, with this device's proof (write proof 7.2, prototype)", () => {
        const DEVICE = "PROTODEVICE";
        const DEVICE_SIGNATURE = "S".repeat(86);
        const MASTER_SIGNATURE = "M".repeat(86);

        /** The session's client, with a stand-in for the SDK's signer that records every text it signs. */
        const provingClient = (signed: string[], sign?: (message: string) => Promise<unknown>): MatrixClient => {
            const client = createClientWithCreds({
                homeserverUrl: HOMESERVER,
                userId: OWNER,
                deviceId: DEVICE,
                accessToken: "test-only-access-token",
            });
            const olmMachine = {
                sign:
                    sign ??
                    (async (message: string) => {
                        signed.push(message);
                        return {
                            asJSON: () =>
                                JSON.stringify({
                                    [OWNER]: {
                                        [`ed25519:${DEVICE}`]: DEVICE_SIGNATURE,
                                        "ed25519:MASTER": MASTER_SIGNATURE,
                                    },
                                }),
                        };
                    }),
            };
            vi.spyOn(client, "getCrypto").mockReturnValue({ olmMachine } as unknown as ReturnType<
                MatrixClient["getCrypto"]
            >);
            return client;
        };
        const exchange = (client: MatrixClient, headers?: Record<string, string>): Promise<Response> =>
            fetchAgentsApi(client, "/clawdia/session", { headers, body: "", signal: new AbortController().signal });

        it("signs over the SHA-256 of its own token, asked from inside the gate; the signer never sees the token", async () => {
            const signed: string[] = [];
            const response = await exchange(provingClient(signed));
            expect(response.ok).toBe(true);
            expect(net.calls.map((call) => [call.method, call.url])).toEqual([
                ["POST", HOMESERVER + TOKEN_PATH],
                ["POST", "/clawdia/session"],
            ]);
            const digest = await sha256Base64Url("MintedOpenIdToken1");
            const api = net.calls[1];
            expect(api.headers.get("Authorization")).toBe("MatrixOpenID MintedOpenIdToken1");
            expect(api.headers.get(PROOF_HEADER)).toBe(`v1.${digest}.${DEVICE_SIGNATURE}.${DEVICE}`);
            expect(signed).toEqual([
                [
                    "chat.agentes.session_proof.v1",
                    "http://localhost",
                    digest,
                    "POST",
                    "/clawdia/session",
                    await sha256Base64Url(""),
                    OWNER,
                    DEVICE,
                    "",
                ].join("\n"),
            ]);
            expect(signed.join()).not.toContain("MintedOpenIdToken1");
            // Only the device's signature leaves; the master key's, which the SDK adds, does not.
            expect(JSON.stringify([...api.headers.entries()])).not.toContain(MASTER_SIGNATURE);
        });

        it("signs each exchange over its own token", async () => {
            const signed: string[] = [];
            const client = provingClient(signed);
            await exchange(client);
            await exchange(client);
            expect(net.calls[1].headers.get(PROOF_HEADER)).not.toBe(net.calls[3].headers.get(PROOF_HEADER));
            expect(signed.map((text) => text.split("\n")[2])).toEqual([
                await sha256Base64Url("MintedOpenIdToken1"),
                await sha256Base64Url("MintedOpenIdToken2"),
            ]);
        });

        it("exchanges without a proof when this device cannot sign, and lets the API decide", async () => {
            expect((await exchange(sessionClient())).ok).toBe(true);
            expect(net.calls[1].headers.has(PROOF_HEADER)).toBe(false);
        });

        it("sends nothing to the API when signing fails", async () => {
            const client = provingClient([], async () => {
                throw new Error("locked");
            });
            await expect(exchange(client)).rejects.toThrow("locked");
            expect(net.calls.map((call) => call.url)).toEqual([HOMESERVER + TOKEN_PATH]);
        });

        it("keeps a proof the caller made out of both routes", async () => {
            const forged = `v1.${"F".repeat(43)}.${"F".repeat(86)}.FORGED`;
            await exchange(provingClient([]), { [PROOF_HEADER]: forged, "x-element-agents-proof": forged });
            await create(provingClient([]), { [PROOF_HEADER]: forged });
            expect(net.calls[1].headers.get(PROOF_HEADER)).not.toContain("FORGED");
            expect(net.calls[3].headers.has(PROOF_HEADER)).toBe(false);
        });
    });

    describe("the guard on the session's client", () => {
        it("refuses getOpenIdToken, called from anywhere else, without reaching the homeserver", async () => {
            await expect(sessionClient().getOpenIdToken()).rejects.toMatchObject({
                httpStatus: 403,
                errcode: "M_FORBIDDEN",
            });
            expect(net.calls).toEqual([]);
        });

        it("refuses every spelling of the endpoint that did not come from the gate", async () => {
            const inner = vi.fn(net.fetch);
            const guarded = guardOpenIdFetch(inner);
            const spellings: (string | URL | Request)[] = [
                HOMESERVER + TOKEN_PATH,
                `${HOMESERVER}/_matrix/client/r0/user/${encodeURIComponent(OWNER)}/openid/request_token`,
                `${HOMESERVER}/_matrix/client/unstable/user/${OWNER}/openid/request_token?access_token=x`,
                `${HOMESERVER}/_matrix/client/v3/user/x//openid//request_token/`,
                `${HOMESERVER}/_matrix/client/v3/user/x/OpenID/Request_Token`,
                `${HOMESERVER}/_matrix/client/v3/user/x/openid%2Frequest_token`,
                `${HOMESERVER}/_matrix/client/v3/user/x/openid%252Frequest%255Ftoken`,
                `${HOMESERVER}/_matrix/client/v3/user/x/./openid/../openid/request_token`,
                TOKEN_PATH,
                new URL(HOMESERVER + TOKEN_PATH),
                new Request(HOMESERVER + TOKEN_PATH, { method: "POST", headers: { "X-Element-OpenID-Permit": "x" } }),
            ];
            const permits: Record<string, string>[] = [{}, { "X-Element-OpenID-Permit": "forged" }];
            for (const spelling of spellings) {
                for (const headers of permits) {
                    const response = await guarded(spelling, { method: "POST", headers, body: "{}" });
                    expect(response.status).toBe(403);
                    expect(await response.json()).toMatchObject({ errcode: "M_FORBIDDEN" });
                }
            }
            expect(inner).not.toHaveBeenCalled();
        });

        it("lets everything else through untouched", async () => {
            const inner = vi.fn(net.fetch);
            const guarded = guardOpenIdFetch(inner);
            const init = { method: "GET", headers: { Authorization: "Bearer test-only-access-token" } };
            for (const url of [
                `${HOMESERVER}/_matrix/client/v3/account/whoami`,
                `${HOMESERVER}/_matrix/client/v3/sync?since=s1`,
                `${HOMESERVER}/_matrix/federation/v1/openid/userinfo?access_token=x`,
                "/clawdia/agents",
            ]) {
                await guarded(url, init);
                expect(inner).toHaveBeenLastCalledWith(url, init);
            }
        });

        it("opens the endpoint only for the gate's own request, and only while it is in flight", async () => {
            const guarded = guardOpenIdFetch(net.fetch);
            let permit: [string, string] | undefined;
            // A client whose HTTP layer shows what the gate hands it before the guarded fetch.
            const client = {
                getSafeUserId: () => OWNER,
                http: {
                    authedRequest: async (
                        method: string,
                        path: string,
                        _query: unknown,
                        body: unknown,
                        opts: { headers: Record<string, string> },
                    ) => {
                        permit = Object.entries(opts.headers).find(([name]) => /permit/i.test(name));
                        const response = await guarded(`${HOMESERVER}/_matrix/client/v3${path}`, {
                            method,
                            headers: opts.headers,
                            body: JSON.stringify(body),
                        });
                        return response.json();
                    },
                },
            } as unknown as MatrixClient;

            expect((await create(client)).ok).toBe(true);
            expect(permit).toBeDefined();
            expect(net.calls[0].headers.has(permit![0])).toBe(false);
            // Replayed after its request, the same permit opens nothing.
            const replay = await guarded(HOMESERVER + TOKEN_PATH, { method: "POST", headers: [permit!], body: "{}" });
            expect(replay.status).toBe(403);
            expect(net.calls).toHaveLength(2);
        });
    });
});

describe("nothing else in this Element asks for a Matrix OpenID token", () => {
    /** The monorepo's root, wherever vitest runs from. */
    let repository = process.cwd();
    while (!existsSync(path.join(repository, "pnpm-workspace.yaml")) && path.dirname(repository) !== repository)
        repository = path.dirname(repository);
    /** The requests for a token, and the one widget-side request for one, that the scan looks for. */
    const asks = /\bgetOpenIdToken\b|request_token|requestOpenIDConnectToken/;
    /** The only places allowed to mention them, and why. */
    const allowed: Record<string, string> = {
        // The control point itself.
        "apps/web/src/OpenIdGate.ts": "the OpenID gate",
        // Jitsi's own page, which runs as a widget and asks its host, which refuses it (ElementWidgetDriver.askOpenID).
        "apps/web/src/vector/jitsi/identity.ts": "widget side",
    };

    function sources(directory: string): string[] {
        return readdirSync(directory).flatMap((name) => {
            const file = path.join(directory, name);
            if (statSync(file).isDirectory())
                return ["node_modules", "test", "__snapshots__", "i18n", "lib", "dist"].includes(name)
                    ? []
                    : sources(file);
            return /\.(m?[jt]sx?)$/.test(name) && !/\.test\.|\.stories\./.test(name) ? [file] : [];
        });
    }

    it("finds requests only in the OpenID gate", () => {
        const roots = ["apps/web/src", "packages/shared-components/src", "packages/module-api/src"];
        const modules = readdirSync(path.join(repository, "modules"))
            .map((name) => `modules/${name}/src`)
            .filter((root) => {
                try {
                    return statSync(path.join(repository, root)).isDirectory();
                } catch {
                    return false;
                }
            });
        const found = new Map<string, string[]>();
        for (const root of [...roots, ...modules]) {
            for (const file of sources(path.join(repository, root))) {
                const lines = readFileSync(file, "utf8")
                    .split("\n")
                    .flatMap((line, index) => (asks.test(line) ? [`${index + 1}: ${line.trim()}`] : []));
                if (lines.length) found.set(path.relative(repository, file), lines);
            }
        }
        const unexpected = [...found].filter(([file]) => !(file in allowed));
        expect(unexpected).toEqual([]);
        // The scan reads what it should, and the list above has nothing stale: the gate is where the endpoint is.
        expect([...found.keys()].sort()).toEqual(Object.keys(allowed).sort());
        expect(found.get("apps/web/src/OpenIdGate.ts")?.some((line) => line.includes("openid/request_token"))).toBe(
            true,
        );
    });

    it("finds that matrix-js-sdk asks only through MatrixClient.getOpenIdToken, which the guard covers", () => {
        const sdk = path.join(repository, "apps/web/node_modules/matrix-js-sdk/src");
        const endpoint: string[] = [];
        const calls: string[] = [];
        for (const file of sources(sdk)) {
            const text = readFileSync(file, "utf8");
            if (text.includes("request_token")) endpoint.push(path.relative(sdk, file));
            if (/\.getOpenIdToken\s*\(/.test(text)) calls.push(path.relative(sdk, file));
        }
        expect(endpoint).toEqual(["client.ts"]);
        expect(calls).toEqual([]);
    });

    it("finds that the Element Call component asks only through the client Element gives it, which the guard covers", () => {
        // With feature_element_call_react, Element Call runs in this page as a React component and asks the client it
        // is given (ElementCallAppTileViewModel passes the session's) for the token its media server needs.
        const dist = path.join(repository, "apps/web/node_modules/@element-hq/element-call-component/dist");
        const bundles = readdirSync(dist).filter((name) => name.endsWith(".js"));
        const text = (name: string): string => readFileSync(path.join(dist, name), "utf8");
        expect(bundles.filter((name) => text(name).includes("request_token"))).toEqual([]);
        expect(bundles.filter((name) => /\.getOpenIdToken\(\)/.test(text(name)))).not.toEqual([]);
        // No MatrixClient of its own to ask with: only its IndexedDB worker, in assets/, bundles one, and makes no requests.
        expect(bundles.filter((name) => /getOpenIdToken\(\)\s*\{/.test(text(name)))).toEqual([]);
    });
});
