/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
import { href, NEW_ACCESS, NEW_REFRESH, REFRESH } from "./testSupport.ts";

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

void test("a refresh sends Pi's request and returns the rotated login", async () => {
    const { transport, requests } = endpoint(() =>
        json(200, { access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600 }),
    );
    const outcome = await refreshTokens(REFRESH, transport, AbortSignal.timeout(5000));
    assert.equal(outcome.kind, "ok");
    assert.equal(outcome.kind === "ok" && outcome.tokens.access, NEW_ACCESS);
    assert.equal(outcome.kind === "ok" && outcome.tokens.refresh, NEW_REFRESH);
    assert.deepEqual(requests, [
        { grant_type: "refresh_token", client_id: ANTHROPIC_OAUTH.clientId, refresh_token: REFRESH },
    ]);
});

void test("refresh refusals are classified from the status and OAuth code alone", async () => {
    const cases: [Response, string][] = [
        [json(400, { error: "invalid_grant", error_description: `bad ${REFRESH}` }), "rejected"],
        [json(400, { error: { type: "invalid_grant" } }), "rejected"],
        [json(401, { error: "unauthorized" }), "rejected"],
        [json(403, { error: "forbidden" }), "rejected"],
        [json(400, { error: "invalid_request" }), "unconfirmed"],
        [json(429, { error: "rate_limited" }), "unconfirmed"],
        [json(500, { error: "server" }), "unconfirmed"],
        [new Response(`not json ${NEW_ACCESS}`, { status: 200 }), "unconfirmed"],
        [json(200, { refresh_token: NEW_REFRESH, expires_in: 3600 }), "unconfirmed"],
        [json(200, { access_token: NEW_ACCESS, refresh_token: NEW_REFRESH }), "unconfirmed"],
        [json(200, { access_token: NEW_ACCESS, refresh_token: 42, expires_in: 3600 }), "unconfirmed"],
    ];
    for (const [response, kind] of cases) {
        const { transport, requests } = endpoint(() => response.clone());
        assert.deepEqual(
            await refreshTokens(REFRESH, transport, AbortSignal.timeout(5000)),
            { kind },
            `status ${response.status}`,
        );
        assert.equal(requests.length, 1);
    }
});

void test("transport failures are unsent only when the connection provably never opened", async () => {
    const failure = (cause: unknown): typeof fetch =>
        (async () => {
            throw Object.assign(new TypeError("fetch failed"), { cause });
        }) as typeof fetch;
    for (const cause of [
        { code: "ECONNREFUSED" },
        { code: "ENOTFOUND" },
        { errors: [{ code: "ECONNREFUSED" }, { code: "EAI_AGAIN" }] },
    ])
        assert.deepEqual(await refreshTokens(REFRESH, failure(cause), AbortSignal.timeout(5000)), { kind: "not_sent" });
    for (const cause of [
        { code: "ECONNRESET" },
        { code: "UND_ERR_HEADERS_TIMEOUT" },
        { errors: [{ code: "ECONNREFUSED" }, { code: "ECONNRESET" }] },
        undefined,
    ])
        assert.deepEqual(await refreshTokens(REFRESH, failure(cause), AbortSignal.timeout(5000)), {
            kind: "unconfirmed",
        });
    const aborted = new AbortController();
    aborted.abort();
    const { transport, requests } = endpoint(() => json(200, {}));
    assert.deepEqual(await refreshTokens(REFRESH, transport, aborted.signal), { kind: "not_sent" });
    assert.equal(requests.length, 0);
});
