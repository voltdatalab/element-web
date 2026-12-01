/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";

import { ANTHROPIC_TOKEN_URL, LoginError, loginWithPi, refreshWithPi } from "./piOAuth.ts";
import { ACCESS, href, NEW_ACCESS, NEW_REFRESH, REFRESH } from "./testSupport.ts";

const credential = { access: ACCESS, refresh: REFRESH, expires: Date.now() - 1 };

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
        assert.equal(href(url), ANTHROPIC_TOKEN_URL);
        assert.equal(init?.redirect, "error");
        const body = JSON.parse(init?.body as string);
        requests.push(body);
        return reply(body);
    }) as typeof fetch;
    return { transport, requests };
}

void test("Pi's own refresh sends the refresh token once and returns the rotated login", async () => {
    const before = globalThis.fetch;
    const { transport, requests } = endpoint(() =>
        json(200, { access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600 }),
    );
    const outcome = await refreshWithPi(credential, transport, AbortSignal.timeout(5000));
    assert.equal(outcome.kind, "ok");
    assert.equal(outcome.kind === "ok" && outcome.credential.access, NEW_ACCESS);
    assert.equal(outcome.kind === "ok" && outcome.credential.refresh, NEW_REFRESH);
    assert.ok(outcome.kind === "ok" && outcome.credential.expires > Date.now() + 3_000_000);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].grant_type, "refresh_token");
    assert.equal(requests[0].refresh_token, REFRESH);
    assert.equal(globalThis.fetch, before);
});

void test("refusals are classified from the status alone and never carry the token response", async () => {
    const cases: [Response | (() => never), string][] = [
        [json(400, { error: "invalid_grant", error_description: `bad ${REFRESH}` }), "rejected"],
        [json(400, { error: { type: "invalid_grant" } }), "rejected"],
        [json(401, { error: "unauthorized" }), "rejected"],
        [json(403, { error: "forbidden" }), "rejected"],
        [json(400, { error: "invalid_request" }), "unconfirmed"],
        [json(429, { error: "rate_limited" }), "unconfirmed"],
        [json(500, { error: "server" }), "unconfirmed"],
        [json(503, {}), "unconfirmed"],
        [new Response(`not json ${NEW_ACCESS}`, { status: 200 }), "unconfirmed"],
        [json(200, { refresh_token: NEW_REFRESH, expires_in: 3600 }), "unconfirmed"],
        [json(200, { access_token: NEW_ACCESS, refresh_token: NEW_REFRESH }), "unconfirmed"],
    ];
    for (const [response, kind] of cases) {
        const { transport, requests } = endpoint(() => (response as Response).clone());
        const outcome = await refreshWithPi(credential, transport, AbortSignal.timeout(5000));
        assert.deepEqual(outcome, { kind }, `status ${(response as Response).status}`);
        assert.equal(requests.length, 1);
    }
});

void test("transport failures are unsent only when the connection provably never opened", async () => {
    const failure = (cause: unknown): typeof fetch =>
        (async () => {
            throw Object.assign(new TypeError("fetch failed"), { cause });
        }) as typeof fetch;
    assert.deepEqual(await refreshWithPi(credential, failure({ code: "ECONNREFUSED" }), AbortSignal.timeout(5000)), {
        kind: "not_sent",
    });
    assert.deepEqual(await refreshWithPi(credential, failure({ code: "ENOTFOUND" }), AbortSignal.timeout(5000)), {
        kind: "not_sent",
    });
    assert.deepEqual(
        await refreshWithPi(
            credential,
            failure({ errors: [{ code: "ECONNREFUSED" }, { code: "EAI_AGAIN" }] }),
            AbortSignal.timeout(5000),
        ),
        { kind: "not_sent" },
    );
    for (const cause of [{ code: "ECONNRESET" }, { code: "UND_ERR_HEADERS_TIMEOUT" }, undefined])
        assert.deepEqual(await refreshWithPi(credential, failure(cause), AbortSignal.timeout(5000)), {
            kind: "unconfirmed",
        });
    const aborted = new AbortController();
    aborted.abort();
    const { transport, requests } = endpoint(() => json(200, {}));
    assert.deepEqual(await refreshWithPi(credential, transport, aborted.signal), { kind: "not_sent" });
    assert.equal(requests.length, 0);
});

/** Pi's copy-code flow driven like the operator: read the URL's state and paste `code#state`. */
async function login(
    reply: (body: Record<string, unknown>) => Response,
    paste: (state: string) => string = (state) => `authcode123#${state}`,
): Promise<{ result: Promise<unknown>; requests: Record<string, unknown>[]; shown: string[] }> {
    const { transport, requests } = endpoint(reply);
    const shown: string[] = [];
    let state = "";
    const result = loginWithPi(
        {
            signal: AbortSignal.timeout(5000),
            showUrl: (url) => {
                shown.push(url);
                state = new URL(url).searchParams.get("state")!;
            },
            readCode: async () => paste(state),
        },
        transport,
    );
    return { result, requests, shown };
}

void test("login uses Pi's copy-code PKCE flow and accepts only this attempt's state", async () => {
    const { result, requests, shown } = await login(() =>
        json(200, { access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600 }),
    );
    const credential = (await result) as { access: string; refresh: string };
    assert.equal(credential.access, NEW_ACCESS);
    assert.equal(credential.refresh, NEW_REFRESH);
    assert.equal(shown.length, 1);
    const url = new URL(shown[0]);
    assert.equal(url.searchParams.get("redirect_uri"), "https://platform.claude.com/oauth/code/callback");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].grant_type, "authorization_code");
    assert.equal(requests[0].code, "authcode123");
    assert.equal(requests[0].state, url.searchParams.get("state"));

    for (const paste of [() => "authcode123#other-state", () => "authcode123", () => ""]) {
        const attempt = await login(() => assert.fail("no exchange for a foreign code"), paste);
        await assert.rejects(
            attempt.result,
            (error: unknown) => error instanceof LoginError && error.reason === "state_mismatch",
        );
        assert.equal(attempt.requests.length, 0);
    }
});

void test("login failures map to fixed reasons without token text", async () => {
    for (const [status, reason] of [
        [400, "rejected"],
        [401, "rejected"],
        [403, "forbidden"],
        [429, "rate_limited"],
        [500, "failed"],
    ] as const) {
        const { result } = await login(() => json(status, { error: "x", echoed: NEW_REFRESH }));
        await assert.rejects(result, (error: unknown) => {
            assert.ok(error instanceof LoginError);
            assert.equal(error.reason, reason);
            assert.doesNotMatch(`${error.message} ${String(error.stack)} ${String(error.cause)}`, /sk-ant/);
            return true;
        });
    }
});
