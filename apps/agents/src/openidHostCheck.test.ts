/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// The README tells the operator to run a read-only command inside the API container before turning on
// ELEMENT_AGENTS_OPENID. These tests run that exact command, taken from the README, against loopback stand-ins.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";

/** The script of `node -e '…'` in the README's host check, as the operator would paste it. */
function hostCheckScript(): string {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").split("\n");
    const start = readme.findIndex(
        (line) => line.includes("element-agents | head -n 1)") && line.endsWith("node -e '"),
    );
    assert.ok(start >= 0, "the README has the host check");
    const end = readme.findIndex((line, index) => index > start && line.trim() === "'");
    assert.ok(end > start, "the host check ends");
    const script = readme.slice(start + 1, end).join("\n");
    assert.match(script, /openid\/userinfo/);
    return script;
}

/** Run the host check with `MATRIX_HOMESERVER` set to `homeserver` (or unset) and parse its one line of output. */
async function runHostCheck(homeserver?: string): Promise<{ output: Record<string, unknown>; raw: string }> {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    if (homeserver !== undefined) env.MATRIX_HOMESERVER = homeserver;
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ["-e", hostCheckScript()], {
        env,
        timeout: 20_000,
    });
    assert.equal(stderr, "");
    const lines = stdout.trim().split("\n");
    assert.equal(lines.length, 1, "one line of output");
    return { output: JSON.parse(lines[0]) as Record<string, unknown>, raw: stdout };
}

/** A loopback server that records each request and answers with `answer`. */
async function standIn(answer: (response: ServerResponse) => void) {
    const seen: { method: string; url: string; headers: IncomingHttpHeaders }[] = [];
    const server = createServer((request, response) => {
        seen.push({ method: request.method!, url: request.url!, headers: request.headers });
        answer(response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        seen,
        close: () => new Promise<void>((done) => server.close(() => done())),
    };
}

const json = (status: number, body: unknown) => (response: ServerResponse) => {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
};

void test("the host check makes one credential-free GET with a random invalid token and prints status and errcode", async () => {
    const hs = await standIn(json(401, { errcode: "M_UNKNOWN_TOKEN", error: "Access Token unknown or expired" }));
    try {
        const { output, raw } = await runHostCheck(`${hs.url}/`);
        assert.deepEqual(output, { homeserver: hs.url, status: 401, errcode: "M_UNKNOWN_TOKEN" });
        assert.equal(hs.seen.length, 1);
        const [request] = hs.seen;
        assert.equal(request.method, "GET");
        assert.equal(request.headers.authorization, undefined);
        const url = new URL(request.url, hs.url);
        assert.equal(url.pathname, "/_matrix/federation/v1/openid/userinfo", "no double slash from MATRIX_HOMESERVER");
        const probe = url.searchParams.get("access_token") ?? "";
        assert.match(probe, /^invalid[0-9a-f]{24}$/);
        assert.equal(raw.includes(probe), false, "the probe token is not printed");
    } finally {
        await hs.close();
    }
});

void test("the host check shows a listener without the endpoint as 404", async () => {
    const hs = await standIn(json(404, { errcode: "M_UNRECOGNIZED", error: "Unrecognized request" }));
    try {
        assert.deepEqual((await runHostCheck(hs.url)).output, {
            homeserver: hs.url,
            status: 404,
            errcode: "M_UNRECOGNIZED",
        });
    } finally {
        await hs.close();
    }
});

void test("the host check prints the cause of a network failure, not just its type", async () => {
    const closed = await standIn(json(200, {}));
    await closed.close();
    assert.deepEqual((await runHostCheck(closed.url)).output, { homeserver: closed.url, error: "ECONNREFUSED" });

    const redirecting = await standIn((response) => {
        response.writeHead(307, { Location: "http://127.0.0.1:1/elsewhere" });
        response.end();
    });
    try {
        assert.deepEqual((await runHostCheck(redirecting.url)).output, {
            homeserver: redirecting.url,
            error: "unexpected redirect",
        });
    } finally {
        await redirecting.close();
    }

    // Without the variable (or with an unusable one) it still prints one line, with no homeserver.
    for (const homeserver of [undefined, "", "not a url"])
        assert.deepEqual((await runHostCheck(homeserver)).output, { homeserver: null, error: "ERR_INVALID_URL" });
});
