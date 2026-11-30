/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { inspect } from "node:util";
import { realpathSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { AnthropicOAuthRejected, ANTHROPIC_TOKEN_URL } from "./anthropicRefresh.ts";
import {
    authorizationUrlWarning,
    LoginStateMismatch,
    loginFailureMessage,
    runAnthropicLogin,
} from "./anthropic-oauth-login.ts";
import { ServiceAnthropicCredentials } from "./ServiceAnthropicCredentials.ts";
import { CredentialAlreadyInstalled } from "./ServiceCodexCredentials.ts";

const tokens = {
    access_token: "sk-ant-oat01-fixture-login-access",
    refresh_token: "sk-ant-ort01-fixture-login-refresh",
    expires_in: 3600,
};
const secrets = ["fixture-sensitive", "fixture-code", tokens.access_token, tokens.refresh_token];

function fixture(responses: Response[], paste = (state: string) => `fixture-code#${state}`) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const writes: string[] = [];
    const installed: unknown[] = [];
    const options = {
        privateTty: true,
        write: (text: string) => writes.push(text),
        readCode: async () => paste(printedUrl(writes).searchParams.get("state")!),
        installed: async () => false,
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

const base64url = (bytes: Buffer): string => bytes.toString("base64url");

/** The CLI prints one block: the secrecy warning, then the authorization URL. */
function printedUrl(writes: string[]): URL {
    assert.equal(writes.length, 1);
    const [warning, url, end] = writes[0].split("\n");
    assert.deepEqual([warning, end], [authorizationUrlWarning, ""]);
    return new URL(url);
}

void test("copy-code login prints only the authorization URL, proves PKCE and state, and installs once", async () => {
    const f = fixture([Response.json(tokens)]);
    const previous = globalThis.fetch;
    await runAnthropicLogin(f.options);
    assert.equal(globalThis.fetch, previous);
    const url = printedUrl(f.writes);
    assert.equal(`${url.origin}${url.pathname}\n`, "https://claude.ai/oauth/authorize\n");
    const params = url.searchParams;
    assert.equal(params.get("code_challenge_method"), "S256");
    assert.equal(params.get("redirect_uri"), "https://platform.claude.com/oauth/code/callback");
    assert.deepEqual(
        f.calls.map((c) => [c.url, c.init?.method, c.init?.redirect, !!c.init?.signal]),
        [[ANTHROPIC_TOKEN_URL, "POST", "error", true]],
    );
    const body = JSON.parse(f.calls[0].init?.body as string);
    assert.equal(body.grant_type, "authorization_code");
    assert.equal(body.code, "fixture-code");
    assert.equal(body.state, params.get("state"));
    assert.equal(body.redirect_uri, params.get("redirect_uri"));
    // The verifier matches the S256 challenge. Pi 1.5.2 also publishes it as the URL's state, which is why the CLI
    // warns that the URL is a secret until the code has been exchanged.
    assert.equal(base64url(createHash("sha256").update(body.code_verifier).digest()), params.get("code_challenge"));
    assert.equal(params.get("state"), body.code_verifier);
    assert.equal(f.installed.length, 1);
    assert.partialDeepStrictEqual(f.installed[0], { access: tokens.access_token, refresh: tokens.refresh_token });
    const again = fixture([Response.json(tokens)]);
    await runAnthropicLogin(again.options);
    assert.notEqual(printedUrl(again.writes).searchParams.get("state"), params.get("state"));
});

void test("an attempt allows one code exchange; a second token request is refused and ends it", async () => {
    const f = fixture([Response.json(tokens), Response.json(tokens)]);
    // A second exchange in the same attempt, made while the CLI owns the token endpoint.
    const readCode = async () => {
        const state = printedUrl(f.writes).searchParams.get("state")!;
        await globalThis.fetch(ANTHROPIC_TOKEN_URL, {
            method: "POST",
            body: JSON.stringify({ grant_type: "authorization_code", code: "fixture-code", state }),
        });
        return `fixture-code#${state}`;
    };
    const error = await runAnthropicLogin({ ...f.options, readCode }).catch((e: unknown) => e);
    assert.ok(error instanceof Error && error.message === "anthropic_login_failed");
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.installed, []);
});

void test("refuses noninteractive invocation before contacting the issuer", async () => {
    const f = fixture([]);
    await assert.rejects(runAnthropicLogin({ ...f.options, privateTty: false }), /^Error: private_tty_required$/);
    assert.deepEqual([f.calls, f.writes, f.installed], [[], [], []]);
});

void test("refuses a second login before printing a URL or contacting the issuer", async () => {
    const f = fixture([Response.json(tokens)]);
    const error = await runAnthropicLogin({ ...f.options, installed: async () => true }).catch((e: unknown) => e);
    assert.ok(error instanceof CredentialAlreadyInstalled);
    assert.equal(error.message, "model_credential_already_installed");
    assert.match(loginFailureMessage(error), /README\.md#substituir-o-login-anthropic-instalado\.$/);
    assert.deepEqual([f.calls, f.writes, f.installed], [[], [], []]);
});

void test("an install race reports the installed credential; other store errors stay private", async () => {
    for (const [failure, expected] of [
        [new CredentialAlreadyInstalled(), "model_credential_already_installed"],
        [new Error("fixture-sensitive store error"), "anthropic_login_failed"],
    ] as const) {
        const f = fixture([Response.json(tokens)]);
        const install = async () => {
            throw failure;
        };
        const error = await runAnthropicLogin({ ...f.options, install }).catch((e: unknown) => e);
        assert.ok(error instanceof Error && error.message === expected);
        assert.ok(!secrets.some((secret) => inspect(error, { depth: 12 }).includes(secret)));
    }
});

for (const [name, paste] of [
    ["bare code", () => "fixture-code"],
    ["other state", () => "fixture-code#c3RhdGUtb2YtYW5vdGhlci1sb2dpbi1hdHRlbXB0LTAwMDA"],
    [
        "redirect URL",
        (state: string) => `https://platform.claude.com/oauth/code/callback?code=fixture-code&state=${state}`,
    ],
    ["unsafe code", (state: string) => `fixture code#${state}`],
] as const) {
    void test(`rejects a pasted ${name} without this login's state before any token request`, async () => {
        const f = fixture([Response.json(tokens)], paste);
        const error = await runAnthropicLogin(f.options).catch((e: unknown) => e);
        assert.ok(error instanceof LoginStateMismatch);
        assert.deepEqual([f.calls, f.installed], [[], []]);
        assert.ok(!secrets.some((secret) => inspect(error, { depth: 12 }).includes(secret)));
    });
}

for (const [name, response, expected] of [
    [
        "used code",
        () => Response.json({ error: "invalid_grant", error_description: "fixture-sensitive" }, { status: 400 }),
        "anthropic_oauth_revoked",
    ],
    ["blocked account", () => new Response("fixture-sensitive", { status: 403 }), "anthropic_oauth_forbidden"],
    ["rate limit", () => new Response("fixture-sensitive", { status: 429 }), "anthropic_oauth_rate_limited"],
    ["server error", () => new Response("fixture-sensitive", { status: 500 }), "anthropic_login_failed"],
    ["redirect", () => Response.redirect("https://fixture.invalid/fixture-sensitive", 307), "anthropic_login_failed"],
    [
        "API key instead of subscription token",
        () => Response.json({ ...tokens, access_token: "sk-ant-api03-fixture-sensitive" }),
        "anthropic_login_failed",
    ],
    ["expired token", () => Response.json({ ...tokens, expires_in: -10 }), "anthropic_login_failed"],
] as const) {
    void test(`token endpoint ${name} is reported without disclosing the response, code or tokens`, async () => {
        const f = fixture([response()]);
        const error = await runAnthropicLogin(f.options).catch((e: unknown) => e);
        assert.ok(error instanceof Error && error.message === expected);
        assert.equal(error instanceof AnthropicOAuthRejected, expected.startsWith("anthropic_oauth_"));
        assert.ok(!secrets.some((secret) => inspect(error, { depth: 12 }).includes(secret)));
        assert.ok(!secrets.some((secret) => loginFailureMessage(error).includes(secret)));
        assert.deepEqual(f.installed, []);
    });
}

void test("an in-flight token request observes the deadline", async (t) => {
    const f = fixture([]);
    const controller = new AbortController();
    const deadlines: number[] = [];
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
        deadlines.push(ms);
        return controller.signal;
    });
    let requestAborted = false;
    const transport: typeof fetch = async (_url, init) => {
        controller.abort();
        requestAborted = init?.signal?.aborted === true;
        init?.signal?.throwIfAborted();
        throw new Error("unreachable");
    };
    await assert.rejects(runAnthropicLogin({ ...f.options, transport }), /^Error: anthropic_login_failed$/);
    assert.equal(requestAborted, true);
    assert.deepEqual(deadlines.slice(0, 1), [900_000]);
    assert.ok(deadlines.includes(30_000));
    assert.deepEqual(f.installed, []);
});

void test("CLI refuses a second login with the replacement section and leaves the credential intact", async (t) => {
    const volume = await mkdtemp(path.join(realpathSync(tmpdir()), "anthropic-cli-"));
    t.after(() => rm(volume, { recursive: true, force: true }));
    const file = path.join(volume, "anthropic-service", "oauth.json");
    await new ServiceAnthropicCredentials(file).installLogin({
        access: "sk-ant-oat01-fixture-existing-access",
        refresh: "sk-ant-ort01-fixture-existing-refresh",
        expires: Date.now() + 3600000,
    });
    const initial = await readFile(file);
    // Only the private TTY is synthetic; any issuer request fails the run. Run the real CLI and locked store.
    const preload = `import tty from 'node:tty'; import {syncBuiltinESMExports} from 'node:module';
        tty.isatty = () => true; syncBuiltinESMExports();
        globalThis.fetch = async () => { throw new Error('unexpected_request'); };`;
    const cli = spawnSync(
        process.execPath,
        [
            "--import",
            `data:text/javascript,${encodeURIComponent(preload)}`,
            path.join(import.meta.dirname, "anthropic-oauth-login.ts"),
        ],
        {
            encoding: "utf8",
            timeout: 15000,
            env: { PATH: process.env.PATH, NODE_NO_WARNINGS: "1", PI_ANTHROPIC_OAUTH_FILE: file },
        },
    );
    assert.equal(cli.status, 1);
    assert.equal(
        cli.stderr,
        "Credencial já instalada. Consulte apps/agents/README.md#substituir-o-login-anthropic-instalado.\n",
    );
    assert.equal(cli.stdout, "");
    assert.deepEqual(await readFile(file), initial);
});

void test("the README login recipe forwards only the API's configured credential paths", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    const block = readme.slice(readme.indexOf("**Logar.**")).match(/```sh\n([\s\S]*?)```/u)?.[1] ?? "";
    const script = block.match(/sh -c '([^']*)'/u)?.[1] ?? "";
    assert.ok(script?.endsWith("node apps/agents/src/anthropic-oauth-login.ts"));
    // Run the container-side script with a probe in place of the CLI.
    const probe = script.replace("node apps/agents/src/anthropic-oauth-login.ts", "/usr/bin/env");
    const configured = {
        PI_ANTHROPIC_OAUTH_FILE: "/data/custom anthropic/oauth.json",
        PI_CODEX_OAUTH_FILE: "/data/custom-codex/oauth.json",
    };
    const result = spawnSync("/bin/sh", ["-c", probe], {
        encoding: "utf8",
        env: { ...configured, PI_CODEX_ACCESS_FILE: "", ANTHROPIC_API_KEY: "fixture-ambient", HOME: "/tmp" },
    });
    assert.equal(result.status, 0);
    assert.deepEqual(
        result.stdout.trim().split("\n").sort(),
        [
            `PATH=/usr/local/bin:/usr/bin:/bin`,
            ...Object.entries(configured).map(([key, value]) => `${key}=${value}`),
        ].sort(),
    );
});

void test("an unconfirmed renewal points the operator to the recovery that keeps the queue", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    assert.ok(readme.includes("\n### Recuperar `model_credential_renewal_unconfirmed`\n"));
    assert.equal(
        loginFailureMessage(new Error("model_credential_renewal_unconfirmed")),
        "Renovação Anthropic não confirmada. Consulte apps/agents/README.md#recuperar-model_credential_renewal_unconfirmed.",
    );
});
