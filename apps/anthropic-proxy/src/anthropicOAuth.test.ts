/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
    ANTHROPIC_OAUTH,
    createAuthorization,
    exchangeCode,
    LoginError,
    refreshTokens,
    type Authorization,
} from "./anthropicOAuth.ts";
import { href, NEW_ACCESS, NEW_REFRESH, REFRESH, tokenServer } from "./testSupport.ts";

function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A token endpoint that records each request body and answers with `reply`. */
function endpoint(reply: (body: Record<string, unknown>) => Response | Promise<Response>): {
    transport: typeof fetch;
    requests: Record<string, unknown>[];
} {
    const requests: Record<string, unknown>[] = [];
    const transport = (async (url: string | URL | Request, init?: RequestInit) => {
        assert.equal(href(url), ANTHROPIC_OAUTH.tokenUrl);
        assert.equal(init?.redirect, "error");
        assert.equal(init?.method, "POST");
        const body = JSON.parse(init?.body as string);
        requests.push(body);
        return reply(body);
    }) as typeof fetch;
    return { transport, requests };
}

void test("the client matches Pi 1.5.2's Anthropic OAuth module: id, scopes, endpoints and redirect", () => {
    const pi = readFileSync(
        fileURLToPath(import.meta.resolve("@earendil-works/pi-ai/providers/anthropic")).replace(
            /providers\/anthropic\.js$/u,
            "auth/oauth/anthropic.js",
        ),
        "utf8",
    );
    assert.ok(pi.includes(`decode("${Buffer.from(ANTHROPIC_OAUTH.clientId).toString("base64")}")`));
    assert.ok(pi.includes(`AUTHORIZE_URL = "${ANTHROPIC_OAUTH.authorizeUrl}"`));
    assert.ok(pi.includes(`TOKEN_URL = "${ANTHROPIC_OAUTH.tokenUrl}"`));
    assert.ok(pi.includes(`COPY_CODE_REDIRECT_URI = "${ANTHROPIC_OAUTH.redirectUri}"`));
    assert.ok(pi.includes(`SCOPES = "${ANTHROPIC_OAUTH.scopes}"`));
    assert.ok(pi.includes('code: "true"'));
});

void test("the authorization URL carries the S256 challenge and a state independent of the verifier", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) {
        const { url, state, verifier } = createAuthorization();
        const parsed = new URL(url);
        assert.equal(`${parsed.origin}${parsed.pathname}`, ANTHROPIC_OAUTH.authorizeUrl);
        const params = Object.fromEntries(parsed.searchParams);
        assert.deepEqual(params, {
            code: "true",
            client_id: ANTHROPIC_OAUTH.clientId,
            response_type: "code",
            redirect_uri: ANTHROPIC_OAUTH.redirectUri,
            scope: ANTHROPIC_OAUTH.scopes,
            code_challenge: createHash("sha256").update(verifier).digest("base64url"),
            code_challenge_method: "S256",
            state,
        });
        assert.match(verifier, /^[A-Za-z0-9_-]{43}$/u);
        assert.notEqual(state, verifier);
        assert.ok(!url.includes(verifier), "the verifier must not appear in the URL");
        seen.add(state);
        seen.add(verifier);
    }
    assert.equal(seen.size, 40);
});

void test("the code exchange sends the verifier once and accepts only this attempt's state", async () => {
    const authorization: Authorization = createAuthorization();
    const { transport, requests } = endpoint(() =>
        json(200, { access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600 }),
    );
    const tokens = await exchangeCode(
        ` authcode123#${authorization.state}\n`,
        authorization,
        transport,
        AbortSignal.timeout(5000),
    );
    assert.equal(tokens.access, NEW_ACCESS);
    assert.equal(tokens.refresh, NEW_REFRESH);
    assert.ok(tokens.expires > Date.now() + 3_000_000 && tokens.expires < Date.now() + 3_600_000);
    assert.deepEqual(requests, [
        {
            grant_type: "authorization_code",
            client_id: ANTHROPIC_OAUTH.clientId,
            code: "authcode123",
            state: authorization.state,
            redirect_uri: ANTHROPIC_OAUTH.redirectUri,
            code_verifier: authorization.verifier,
        },
    ]);
    const other = createAuthorization();
    for (const pasted of [
        `authcode123#${other.state}`,
        `authcode123#${authorization.verifier}`,
        "authcode123",
        `#${authorization.state}`,
        `auth code#${authorization.state}`,
        "",
    ]) {
        const attempt = endpoint(() => assert.fail("no exchange for a foreign code"));
        await assert.rejects(
            exchangeCode(pasted, authorization, attempt.transport, AbortSignal.timeout(5000)),
            (error: unknown) => error instanceof LoginError && error.reason === "state_mismatch",
        );
        assert.equal(attempt.requests.length, 0);
    }
});

void test("login refusals map to fixed reasons without token text", async () => {
    for (const [response, reason] of [
        [json(400, { error: "invalid_grant", echoed: NEW_REFRESH }), "rejected"],
        [json(401, {}), "rejected"],
        [json(403, {}), "forbidden"],
        [json(429, {}), "rate_limited"],
        [json(500, {}), "failed"],
        [json(200, { refresh_token: NEW_REFRESH, expires_in: 3600 }), "failed"],
        [json(200, { access_token: NEW_ACCESS, expires_in: -3600 }), "failed"],
    ] as const) {
        const authorization = createAuthorization();
        const { transport } = endpoint(() => response.clone());
        await assert.rejects(
            exchangeCode(`c#${authorization.state}`, authorization, transport, AbortSignal.timeout(5000)),
            (error: unknown) => {
                assert.ok(error instanceof LoginError);
                assert.equal(error.reason, reason);
                assert.doesNotMatch(`${error.message} ${String(error.stack)}`, /sk-ant/);
                return true;
            },
        );
    }
});

const usable = { access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 28_800 };

function reply(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
}

void test("a refresh sends Pi's request once over HTTPS and returns the rotated login", async (t) => {
    const server = await tokenServer(t, (_, response) => reply(response, 200, usable));
    const outcome = await refreshTokens(REFRESH, server.target, AbortSignal.timeout(5000));
    assert.equal(outcome.kind, "ok");
    assert.equal(outcome.kind === "ok" && outcome.tokens.access, NEW_ACCESS);
    assert.equal(outcome.kind === "ok" && outcome.tokens.refresh, NEW_REFRESH);
    assert.ok(outcome.kind === "ok" && outcome.tokens.expires > Date.now() + 28_000_000);
    assert.deepEqual(server.bodies, [
        { grant_type: "refresh_token", client_id: ANTHROPIC_OAUTH.clientId, refresh_token: REFRESH },
    ]);
    assert.equal(server.connections(), 1);
});

void test("the reviewer's case: body received, 421 and the port closed is ambiguous and never retried", async (t) => {
    const server = await tokenServer(t, (_, response, self) => {
        reply(response, 421, { error: "misdirected" }, { connection: "close" });
        void self.close();
    });
    assert.deepEqual(await refreshTokens(REFRESH, server.target, AbortSignal.timeout(5000)), { kind: "unconfirmed" });
    assert.equal(server.bodies.length, 1);
    assert.equal(server.connections(), 1);
});

void test("every HTTP answer other than a usable 200 or a definitive refusal is ambiguous", async (t) => {
    const cases: [number, unknown, string, Record<string, string>?][] = [
        [400, { error: "invalid_grant", error_description: `bad ${REFRESH}` }, "rejected"],
        [400, { error: { type: "invalid_grant" } }, "rejected"],
        [401, { error: "unauthorized" }, "rejected"],
        [403, { error: "forbidden" }, "rejected"],
        [400, { error: "invalid_request" }, "unconfirmed"],
        [302, {}, "unconfirmed", { location: "https://127.0.0.1:1/elsewhere" }],
        [307, {}, "unconfirmed", { location: "/v1/oauth/token" }],
        [421, {}, "unconfirmed"],
        [429, { error: "rate_limited" }, "unconfirmed"],
        [500, { error: "server" }, "unconfirmed"],
        [200, `not json ${NEW_ACCESS}`, "unconfirmed"],
    ];
    for (const [status, body, kind, headers] of cases) {
        const server = await tokenServer(t, (_, response) => reply(response, status, body, headers));
        assert.deepEqual(
            await refreshTokens(REFRESH, server.target, AbortSignal.timeout(5000)),
            { kind },
            `status ${status}`,
        );
        assert.equal(server.bodies.length, 1, `exactly one request for ${status}`);
    }
});

void test("a malformed 200 is ambiguous: lifetimes and token characters are checked", async (t) => {
    const malformed = [
        { ...usable, expires_in: 28_800.5 },
        { ...usable, expires_in: "28800" },
        { ...usable, expires_in: 0 },
        { ...usable, expires_in: -3600 },
        { ...usable, expires_in: 300 },
        { ...usable, expires_in: 400_000_000 },
        { ...usable, access_token: undefined },
        { ...usable, access_token: "short" },
        { ...usable, access_token: `${NEW_ACCESS} x` },
        { ...usable, access_token: `${NEW_ACCESS}\r\nx-injected: 1` },
        { ...usable, access_token: "a".repeat(4097) },
        { ...usable, refresh_token: `${NEW_REFRESH}\u0000` },
        { ...usable, refresh_token: "" },
        { ...usable, refresh_token: 42 },
    ];
    for (const body of malformed) {
        const server = await tokenServer(t, (_, response) => reply(response, 200, body));
        assert.deepEqual(
            await refreshTokens(REFRESH, server.target, AbortSignal.timeout(5000)),
            { kind: "unconfirmed" },
            JSON.stringify(body).slice(0, 80),
        );
    }
    // A valid 200 without a refresh token is an access-only login, not an error.
    const accessOnly = await tokenServer(t, (_, response) =>
        reply(response, 200, { access_token: NEW_ACCESS, expires_in: 28_800 }),
    );
    const outcome = await refreshTokens(REFRESH, accessOnly.target, AbortSignal.timeout(5000));
    assert.equal(outcome.kind === "ok" && outcome.tokens.refresh, "");
});

void test("not sent only before the handshake: refused connection, failed TLS or an early abort", async (t) => {
    // Refused: a port nobody listens on any more.
    const gone = await tokenServer(t, (_, response) => response.end());
    await gone.close();
    assert.deepEqual(await refreshTokens(REFRESH, gone.target, AbortSignal.timeout(5000)), { kind: "not_sent" });
    // TLS fails (certificate not trusted): the body is never written.
    const untrusted = await tokenServer(t, (_, response) => response.end());
    assert.deepEqual(await refreshTokens(REFRESH, { url: untrusted.target.url }, AbortSignal.timeout(5000)), {
        kind: "not_sent",
    });
    assert.equal(untrusted.bodies.length, 0);
    // Aborted before starting.
    const aborted = new AbortController();
    aborted.abort();
    const idle = await tokenServer(t, (_, response) => response.end());
    assert.deepEqual(await refreshTokens(REFRESH, idle.target, aborted.signal), { kind: "not_sent" });
    assert.equal(idle.connections(), 0);
});

void test("after the handshake every failure is ambiguous: a close right away, or a timeout with no answer", async (t) => {
    // Closed as soon as the handshake is done (and, if the body still got through, before any answer).
    const slammed = await tokenServer(t, (_, response) => response.socket?.destroy(), {
        onSecureConnection: (socket) => setImmediate(() => socket.destroy()),
    });
    assert.deepEqual(await refreshTokens(REFRESH, slammed.target, AbortSignal.timeout(5000)), { kind: "unconfirmed" });
    assert.equal(slammed.connections(), 1);
    const silent = await tokenServer(t, () => {});
    assert.deepEqual(await refreshTokens(REFRESH, silent.target, AbortSignal.timeout(300)), { kind: "unconfirmed" });
    assert.equal(silent.bodies.length, 1);
});
