/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
    isLocalUser,
    isOpenIdToken,
    OPENID_LIFETIME_MS,
    OpenIdUnavailable,
    openIdUser,
    SpentOpenIdTokens,
} from "./openid.ts";

interface Seen {
    method: string;
    url: string;
    headers: IncomingHttpHeaders;
}

/** A homeserver stand-in on loopback: `answer` decides each response, and every request is recorded. */
async function homeserver(
    answer: (url: URL) => { status: number; body?: unknown; raw?: string; headers?: Record<string, string> },
): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
    const seen: Seen[] = [];
    const server: Server = createServer((request, response) => {
        seen.push({ method: request.method!, url: request.url!, headers: request.headers });
        const result = answer(new URL(request.url!, "http://homeserver.test"));
        response.writeHead(result.status, { "Content-Type": "application/json", ...result.headers });
        response.end(result.raw ?? JSON.stringify(result.body ?? {}));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        seen,
        close: () => new Promise<void>((done) => server.close(() => done())),
    };
}

void test("userinfo receives the token only in its query parameter and names the user", async () => {
    const hs = await homeserver((url) =>
        url.searchParams.get("access_token") === "kHjQwErTyUiOpAsDfGhJkLzX"
            ? { status: 200, body: { sub: "@owner:test" } }
            : { status: 401, body: { errcode: "M_UNKNOWN_TOKEN", error: "Access Token unknown or expired" } },
    );
    try {
        assert.equal(await openIdUser(hs.url, "kHjQwErTyUiOpAsDfGhJkLzX"), "@owner:test");
        assert.equal(hs.seen.length, 1);
        const [request] = hs.seen;
        assert.equal(request.method, "GET");
        assert.equal(request.url, "/_matrix/federation/v1/openid/userinfo?access_token=kHjQwErTyUiOpAsDfGhJkLzX");
        assert.equal(request.headers.authorization, undefined);
    } finally {
        await hs.close();
    }
});

void test("a token the homeserver does not know, or that expired, is no user", async () => {
    // Synapse answers both cases alike: 401 M_UNKNOWN_TOKEN, "Access Token unknown or expired".
    const hs = await homeserver(() => ({
        status: 401,
        body: { errcode: "M_UNKNOWN_TOKEN", error: "Access Token unknown or expired" },
    }));
    try {
        assert.equal(await openIdUser(hs.url, "unknown"), null);
    } finally {
        await hs.close();
    }
});

void test("any other answer is unavailability, with a code that carries neither token nor URL", async () => {
    const cases: [ReturnType<Parameters<typeof homeserver>[0]>, string][] = [
        [{ status: 404, body: { errcode: "M_UNRECOGNIZED", error: "Unrecognized request" } }, "openid_404"],
        [{ status: 500, raw: "<html>error</html>" }, "openid_500"],
        [{ status: 401, body: { errcode: "M_MISSING_TOKEN" } }, "openid_401"],
        [{ status: 401, raw: "Unauthorized" }, "openid_401"],
        [{ status: 200, body: { user: "@owner:test" } }, "openid_invalid_answer"],
        [{ status: 200, body: { sub: 42 } }, "openid_invalid_answer"],
        [{ status: 200, raw: "not json" }, "openid_invalid_answer"],
    ];
    for (const [answer, code] of cases) {
        const hs = await homeserver(() => answer);
        try {
            await assert.rejects(openIdUser(hs.url, "secretTokenValue"), (error: unknown) => {
                assert.ok(error instanceof OpenIdUnavailable);
                assert.equal(error.code, code);
                assert.doesNotMatch(`${error.message} ${error.stack}`, /secretTokenValue|127\.0\.0\.1/);
                return true;
            });
        } finally {
            await hs.close();
        }
    }
});

void test("an answer over 64 KiB is unavailability, and the read stops at that size", async () => {
    const cap = 64 * 1024;
    const padded = (size: number): string => JSON.stringify({ sub: "@owner:test", padding: "x".repeat(size) });
    const fits = await homeserver(() => ({ status: 200, raw: padded(cap - 100) }));
    try {
        assert.equal(await openIdUser(fits.url, "secretTokenValue"), "@owner:test");
    } finally {
        await fits.close();
    }
    const declared = await homeserver(() => ({ status: 200, raw: padded(cap) }));
    try {
        await assert.rejects(openIdUser(declared.url, "secretTokenValue"), { code: "openid_answer_too_large" });
    } finally {
        await declared.close();
    }
    // Streamed without a length and never finished: refused at the size, long before the 10 s deadline.
    const endless = createServer((_request, response) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.write('{"sub":"@owner:test","padding":"');
        const timer = setInterval(() => response.write("x".repeat(16 * 1024)), 5);
        response.once("close", () => clearInterval(timer));
    });
    endless.listen(0, "127.0.0.1");
    await once(endless, "listening");
    try {
        const started = Date.now();
        await assert.rejects(
            openIdUser(`http://127.0.0.1:${(endless.address() as AddressInfo).port}`, "secretTokenValue"),
            { code: "openid_answer_too_large" },
        );
        assert.ok(Date.now() - started < 5_000, "the read stopped at the size");
    } finally {
        endless.closeAllConnections();
        await new Promise<void>((done) => endless.close(() => done()));
    }
});

void test("a redirect is refused, so the token never reaches another origin", async () => {
    const elsewhere = await homeserver(() => ({ status: 200, body: { sub: "@owner:test" } }));
    const hs = await homeserver(() => ({
        status: 302,
        headers: { Location: `${elsewhere.url}/_matrix/federation/v1/openid/userinfo?access_token=secretTokenValue` },
    }));
    try {
        await assert.rejects(openIdUser(hs.url, "secretTokenValue"), { code: "openid_unreachable" });
        assert.equal(hs.seen.length, 1);
        assert.equal(elsewhere.seen.length, 0);
    } finally {
        await hs.close();
        await elsewhere.close();
    }
});

void test("an unreachable homeserver is unavailability", async () => {
    const hs = await homeserver(() => ({ status: 200 }));
    await hs.close();
    await assert.rejects(openIdUser(hs.url, "secretTokenValue"), { code: "openid_unreachable" });
});

void test("only user IDs of exactly this server are local", () => {
    assert.ok(isLocalUser("@owner:clawdia-lab.local", "clawdia-lab.local"));
    assert.ok(isLocalUser("@owner:example.org:8448", "example.org:8448"));
    for (const userId of [
        "@owner:other.test",
        "@owner:clawdia-lab.local.evil",
        "@owner:evil:clawdia-lab.local",
        "@owner:clawdia-lab.locaL",
        "owner:clawdia-lab.local",
        "@:clawdia-lab.local",
        "@owner",
        `@${"a".repeat(250)}:clawdia-lab.local`,
    ])
        assert.equal(isLocalUser(userId, "clawdia-lab.local"), false, userId);
});

void test("token shape is checked before the homeserver is asked", () => {
    assert.ok(isOpenIdToken("kHjQwErTyUiOpAsDfGhJkLzX"));
    for (const token of ["", "has space", "line\nbreak", "a&access_token=b", "x".repeat(513), "ção"])
        assert.equal(isOpenIdToken(token), false, JSON.stringify(token));
});

void test("an OpenID token is spent once, remembered while it can be valid, and a full share refuses only its person", () => {
    let now = 1_000;
    const spent = new SpentOpenIdTokens(() => now, 2);
    assert.equal(spent.spend("first", "@a:test"), "spent");
    assert.equal(spent.has("first"), true);
    assert.equal(spent.spend("first", "@a:test"), "reused");
    assert.equal(spent.spend("first", "@b:test"), "reused", "a token is spent whoever presents it");
    now += 60_000;
    assert.equal(spent.spend("second", "@a:test"), "spent");
    assert.equal(
        spent.spend("third", "@a:test"),
        (OPENID_LIFETIME_MS - 60_000) / 1000,
        "seconds until the oldest expires",
    );
    assert.equal(spent.has("third"), false, "a refused token stays unspent");
    for (const token of ["b1", "b2"]) assert.equal(spent.spend(token, "@b:test"), "spent", "another person has room");
    assert.equal(spent.spend("b3", "@b:test"), OPENID_LIFETIME_MS / 1000);
    now += OPENID_LIFETIME_MS - 60_000;
    assert.equal(spent.has("first"), false);
    assert.equal(spent.has("second"), true);
    assert.equal(spent.spend("third", "@a:test"), "spent");
    assert.equal(spent.spend("fourth", "@a:test"), 60);
    now += 60_000;
    assert.equal(spent.spend("fourth", "@a:test"), "spent");
    assert.equal(spent.spend("b3", "@b:test"), "spent");
});
