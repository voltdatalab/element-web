/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ServiceCodexCredentials } from "./ServiceCodexCredentials.ts";

import { runDeviceLogin } from "./codex-device-login.ts";

const verify = "https://auth.openai.com/codex/device";
const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }));
const access = `x.${payload.toString("base64")}.x`;
const challenge = { user_code: "TEST-1234", device_auth_id: "fixture-id", interval: 1 };
const exchange = { authorization_code: "fixture-grant", code_verifier: "fixture-verifier" };
const tokens = { access_token: access, refresh_token: "fixture-refresh", expires_in: 3600 };

function fixture(responses: Response[]) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const writes: string[] = [];
    const installed: unknown[] = [];
    const options = {
        privateTty: true,
        write: (text: string) => writes.push(text),
        install: async (credential: unknown) => {
            installed.push(credential);
        },
        transport: async (url: RequestInfo | URL, init?: RequestInit) => {
            calls.push({ url: typeof url === "string" ? url : url instanceof URL ? url.href : url.url, init });
            return responses.shift() ?? Promise.reject(new Error("unexpected request"));
        },
    };
    return { options, calls, writes, installed };
}

void test("native device flow installs only after completion and prints only the private challenge", async () => {
    const f = fixture([
        Response.json(challenge),
        new Response(null, { status: 403 }),
        Response.json(exchange),
        Response.json(tokens),
    ]);
    await runDeviceLogin(f.options);
    assert.deepEqual(f.writes, [`${verify}\nTEST-1234\n`]);
    assert.deepEqual(
        f.calls.map((c) => c.url),
        [
            "/api/accounts/deviceauth/usercode",
            "/api/accounts/deviceauth/token",
            "/api/accounts/deviceauth/token",
            "/oauth/token",
        ].map((path) => `https://auth.openai.com${path}`),
    );
    assert.ok(f.calls.every((c) => c.init?.redirect === "error" && c.init.method === "POST" && c.init.signal));
    assert.equal(f.installed.length, 1);
    assert.partialDeepStrictEqual(f.installed[0], { access, refresh: "fixture-refresh", accountId: "fixture" });
});

void test("refuses noninteractive invocation before contacting the issuer", async () => {
    const f = fixture([]);
    await assert.rejects(runDeviceLogin({ ...f.options, privateTty: false }), /^Error: private_tty_required$/);
    assert.deepEqual([f.calls, f.writes, f.installed], [[], [], []]);
});

for (const code of ["TEST-1234\n", "TEST\u001b[2J", "https://elsewhere.invalid", "A".repeat(33), { text: "X" }]) {
    void test(`rejects unsafe challenge (fixture ${typeof code}, length ${typeof code === "string" ? code.length : 0})`, async () => {
        const f = fixture([Response.json({ ...challenge, user_code: code })]);
        await assert.rejects(runDeviceLogin(f.options), /^Error: device_login_failed$/);
        assert.deepEqual([f.calls.length, f.writes, f.installed], [1, [], []]);
    });
}

for (const stage of [0, 1, 2]) {
    void test(`rejects redirects at stage ${stage} without installing credentials`, async () => {
        const responses = [challenge, exchange].slice(0, stage).map((body) => Response.json(body));
        responses.push(Response.redirect("https://elsewhere.invalid", 307));
        const f = fixture(responses);
        await assert.rejects(runDeviceLogin(f.options), /^Error: device_login_failed$/);
        assert.equal(f.calls.length, stage + 1);
        assert.ok(f.calls.every((c) => c.init?.redirect === "error"));
        assert.deepEqual(f.installed, []);
    });
}

void test("does not disclose response bodies, store errors or malformed credentials", async () => {
    for (const result of [
        new Response("fixture-private", { status: 500 }),
        Response.json({ ...tokens, expires_in: -10 }),
        Response.json(tokens),
    ]) {
        const valid = result.ok && (await result.clone().json()).expires_in > 0;
        const f = fixture([Response.json(challenge), Response.json(exchange), result]);
        let installs = 0;
        const install = async () => {
            installs++;
            throw new Error("fixture-store-private");
        };
        await assert.rejects(runDeviceLogin({ ...f.options, install }), /^Error: device_login_failed$/);
        assert.equal(installs, valid ? 1 : 0);
        assert.deepEqual(f.writes, [`${verify}\nTEST-1234\n`]);
    }
});

void test("an in-flight HTTP operation observes the deadline; no code or token escapes", async (t) => {
    const f = fixture([]);
    const controller = new AbortController();
    const deadlines: number[] = [];
    let requestAborted = false;
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
        deadlines.push(ms);
        return controller.signal;
    });
    const transport: typeof fetch = async (_url, init) => {
        controller.abort();
        requestAborted = init?.signal?.aborted === true;
        init?.signal?.throwIfAborted();
        throw new Error("unreachable");
    };
    await assert.rejects(runDeviceLogin({ ...f.options, transport }), /^Error: device_login_failed$/);
    assert.equal(requestAborted, true);
    assert.deepEqual(deadlines, [900_000, 30_000]);
    assert.deepEqual([f.writes, f.installed], [[], []]);
});

void test("CLI distinguishes an installed credential only at the store boundary", async (t) => {
    const volume = await mkdtemp(path.join(tmpdir(), "device-cli-"));
    t.after(() => rm(volume, { recursive: true, force: true }));
    const file = path.join(volume, "service", "oauth.json");
    const legacy = path.join(volume, "legacy");
    await new ServiceCodexCredentials(file, legacy).installLogin({
        access: "fixture-existing",
        refresh: "fixture-existing",
        expires: Date.now() + 3600000,
    });
    const initial = await readFile(file);
    for (const stage of ["installed", "issuer", "store"]) {
        // Only the private TTY and issuer transport are synthetic. Run the real CLI and locked store.
        const preload = `import tty from 'node:tty'; import {syncBuiltinESMExports} from 'node:module';
            tty.isatty = () => true; syncBuiltinESMExports();
            const bodies = ${JSON.stringify([challenge, exchange, tokens])};
            globalThis.fetch = async () => {
                if (${JSON.stringify(stage)} === 'issuer') throw new Error('model_credential_already_installed');
                if (!bodies.length) throw new Error('unexpected_request');
                return Response.json(bodies.shift());
            };`;
        const cli = spawnSync(
            process.execPath,
            [
                "--import",
                `data:text/javascript,${encodeURIComponent(preload)}`,
                path.join(import.meta.dirname, "codex-device-login.ts"),
            ],
            {
                encoding: "utf8",
                timeout: 15000,
                env: {
                    PATH: process.env.PATH,
                    NODE_NO_WARNINGS: "1",
                    PI_CODEX_ACCESS_FILE: legacy,
                    PI_CODEX_OAUTH_FILE: stage === "store" ? legacy : file,
                },
            },
        );
        assert.equal(cli.status, 1);
        assert.equal(
            cli.stderr,
            stage === "installed"
                ? "Credencial já instalada. Consulte apps/agents/README.md#substituir-o-login-codex-instalado.\n"
                : "Falha no login do dispositivo.\n",
        );
        assert.equal(cli.stdout, stage === "issuer" ? "" : `${verify}\nTEST-1234\n`);
        assert.deepEqual(await readFile(file), initial);
    }
});
