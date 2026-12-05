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

const HOMESERVER = "https://hs.test";
const OWNER = "@owner:hs.test";
const TOKEN_PATH = `/_matrix/client/v3/user/${encodeURIComponent(OWNER)}/openid/request_token`;

interface Call {
    url: string;
    method?: string;
    headers: Headers;
    /** The headers exactly as given to fetch: a `Headers` merges or replaces names that differ only in case. */
    rawHeaders?: HeadersInit;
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
        calls.push({
            url,
            method: init?.method,
            headers: new Headers(init?.headers),
            rawHeaders: init?.headers,
            body: init?.body,
        });
        if (url.endsWith("/openid/request_token"))
            return json(200, {
                access_token: `MintedOpenIdToken${++minted}`,
                token_type: "Bearer",
                matrix_server_name: "hs.test",
                expires_in: 3600,
            });
        if (url === "/clawdia/session") return json(200, {});
        if (url === "/clawdia/agents") return json(200, { status: "ready" });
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
        }).then(({ response }) => response);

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
            for (const name of ["authorization", "AUTHORIZATION", "Authorization"]) {
                net = network();
                vi.stubGlobal("fetch", net.fetch);
                await create(sessionClient(), { [name]: "Bearer test-only-access-token" });
                // Read from the object fetch receives, not through Headers: happy-dom's Headers keeps only the last of
                // two spellings, where a browser joins them ("Bearer …, MatrixOpenID …") and sends both tokens.
                const raw = net.calls[1].rawHeaders as Record<string, string>;
                expect(Object.entries(raw).filter(([key]) => key.toLowerCase() === "authorization")).toEqual([
                    ["Authorization", "MatrixOpenID MintedOpenIdToken1"],
                ]);
                expect(JSON.stringify(raw)).not.toContain("test-only-access-token");
            }
        });

        it("refuses a route that is not on its list, without asking the homeserver", async () => {
            for (const route of ["/clawdia/session/", "/elsewhere", "//attacker.example/clawdia/agents"]) {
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

    describe("opening an agents session", () => {
        const exchange = (client: MatrixClient, body = "") =>
            fetchAgentsApi(client, "/clawdia/session", {
                body,
                signal: new AbortController().signal,
                headers: { "x-element-agents-proof": "forged", "Authorization": "ignored" },
            });

        it("signs without local verification and gives the signer only the digest", async () => {
            const client = sessionClient();
            vi.spyOn(client, "getDeviceId").mockReturnValue("DEVICE");
            const signature = "A".repeat(86);
            const sign = vi.fn(async (_text: string) => ({
                asJSON: () =>
                    JSON.stringify({
                        [OWNER]: { "ed25519:master": "g".repeat(86), "ed25519:DEVICE": signature },
                    }),
            }));
            const trust = vi.fn(() => ({ crossSigningVerified: false }));
            vi.spyOn(client, "getCrypto").mockReturnValue({
                olmMachine: { sign },
                getDeviceVerificationStatus: trust,
            } as unknown as ReturnType<MatrixClient["getCrypto"]>);
            const result = await exchange(client);
            expect(result.response.ok).toBe(true);
            expect(result.signingFailure).toBeUndefined();
            expect(trust).not.toHaveBeenCalled();
            expect(sign).toHaveBeenCalledOnce();
            const text = String(sign.mock.calls[0]);
            expect(text).not.toContain("MintedOpenIdToken1");
            const [, , digest] = text.split("\n");
            expect(net.calls.at(-1)?.headers.get("X-Element-Agents-Proof")).toBe(`v1.${digest}.${signature}.DEVICE`);
        });

        it("sends the exchange without proof when the signer throws, and preserves the reason", async () => {
            const client = sessionClient();
            vi.spyOn(client, "getDeviceId").mockReturnValue("DEVICE");
            vi.spyOn(client, "getCrypto").mockReturnValue({
                olmMachine: {
                    sign: () => {
                        throw new Error("SDK error");
                    },
                },
            } as unknown as ReturnType<MatrixClient["getCrypto"]>);
            const result = await exchange(client);
            expect(result.response.ok).toBe(true);
            expect(result.signingFailure).toBe("signing_failed");
            expect(net.calls.at(-1)?.headers.has("X-Element-Agents-Proof")).toBe(false);
        });

        it("does not ask for a token for a nonempty exchange", async () => {
            await expect(exchange(sessionClient(), "{}")).rejects.toThrow("invalid_session_body");
            expect(net.calls).toEqual([]);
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
                // An invalid escape elsewhere in the path must not stop the decoding (review 2, B2-3).
                `${HOMESERVER}/_matrix/client/v3/user/%zz/openid%2Frequest_token`,
                `${HOMESERVER}/_matrix/client/v3/user/%E0%A4/openid%2Frequest%5Ftoken`,
                `${HOMESERVER}/_matrix/client/v3/user/%/openid%252Frequest_token`,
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
                `${HOMESERVER}/_matrix/client/v3/rooms/!a%zz:hs.test/state/m.room.topic/%E2%82%AC%`,
                `${HOMESERVER}/_matrix/client/v3/profile/${encodeURIComponent("@openid:hs.test")}/displayname`,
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
    /** The only places allowed to mention them, and why: a whole file (`"*"`), or exactly the lines listed. */
    const allowed: Record<string, "*" | string[]> = {
        // The control point itself.
        "apps/web/src/OpenIdGate.ts": "*",
        // Jitsi's own page, which runs as a widget and asks its host, which refuses it (ElementWidgetDriver.askOpenID).
        "apps/web/src/vector/jitsi/identity.ts": ["return await widgetApi.requestOpenIDConnectToken();"],
        // The mock client of the tests, which never reaches a network.
        "apps/web/src/test/test-utils/test-utils.ts": ["getOpenIdToken: vi.fn().mockResolvedValue(undefined),"],
    };

    /** Every script under `directory` but dependencies and test or story files; build folders included. */
    function sources(directory: string): string[] {
        return readdirSync(directory).flatMap((name) => {
            const file = path.join(directory, name);
            if (statSync(file).isDirectory()) return name === "node_modules" ? [] : sources(file);
            return /\.[cm]?[jt]sx?$/.test(name) && !/\.test\.|\.stories\./.test(name) ? [file] : [];
        });
    }

    /** The `sub` folder of each folder in `root` that has one, such as every package's `src`. */
    const each = (root: string, sub: string): string[] =>
        readdirSync(path.join(repository, root))
            .map((name) => `${root}/${name}/${sub}`)
            .filter(
                (dir) => existsSync(path.join(repository, dir)) && statSync(path.join(repository, dir)).isDirectory(),
            );

    it("finds requests only in the OpenID gate", () => {
        const roots = [
            "apps/web/src",
            // Every workspace package (shared-utils, shared-components, module-api…); shared-types keeps its code in lib.
            ...each("packages", "src"),
            "packages/shared-types/lib",
            ...each("modules", "src"),
        ];
        expect(roots).toEqual(expect.arrayContaining(["packages/shared-utils/src", "packages/shared-components/src"]));
        const found = new Map<string, string[]>();
        for (const root of roots) {
            for (const file of sources(path.join(repository, root))) {
                const lines = readFileSync(file, "utf8")
                    .split("\n")
                    .flatMap((line) => (asks.test(line) ? [line.trim()] : []));
                if (lines.length) found.set(path.relative(repository, file), lines);
            }
        }
        const unexpected = [...found].flatMap(([file, lines]) => {
            const allowance = allowed[file];
            if (allowance === "*") return [];
            const extra = [...lines];
            for (const line of allowance ?? []) {
                const at = extra.indexOf(line);
                if (at >= 0) extra.splice(at, 1);
            }
            return extra.map((line) => `${file}: ${line}`);
        });
        expect(unexpected).toEqual([]);
        // The scan reads what it should, and the list above has nothing stale: each allowance is still in use.
        expect([...found.keys()].sort()).toEqual(Object.keys(allowed).sort());
        for (const [file, allowance] of Object.entries(allowed))
            if (allowance !== "*") expect(found.get(file)).toEqual(allowance);
        expect(found.get("apps/web/src/OpenIdGate.ts")?.some((line) => line.includes("openid/request_token"))).toBe(
            true,
        );
    });

    it("only lets the gate invoke the session proof signer", () => {
        const roots = ["apps/web/src", ...each("packages", "src"), ...each("modules", "src")];
        const files = roots.flatMap((root) => sources(path.join(repository, root)));
        const importers = files
            .filter((file) => /\bsessionProofHeader\b/.test(readFileSync(file, "utf8")))
            .map((file) => path.relative(repository, file));
        expect(importers.sort()).toEqual(["apps/web/src/AgentsWriteProof.ts", "apps/web/src/OpenIdGate.ts"]);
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
