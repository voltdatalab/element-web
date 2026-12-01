/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { CredentialFile } from "./CredentialFile.ts";
import { LoginRefused, loginMessage, runLogin, URL_WARNING } from "./login.ts";
import { ANTHROPIC_TOKEN_URL, LoginError } from "./piOAuth.ts";
import { ACCESS, active, href, NEW_ACCESS, NEW_REFRESH, tempDir } from "./testSupport.ts";

function tokenEndpoint(onExchange: () => Promise<unknown> | void = () => {}): {
    transport: typeof fetch;
    exchanges: () => number;
} {
    let exchanges = 0;
    const transport = (async (url: string | URL | Request) => {
        assert.equal(href(url), ANTHROPIC_TOKEN_URL);
        exchanges++;
        await onExchange();
        return Response.json({ access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600 });
    }) as typeof fetch;
    return { transport, exchanges: () => exchanges };
}

async function login(
    t: TestContext,
    file: CredentialFile,
    options: { replace?: boolean; privateTty?: boolean; onExchange?: () => Promise<unknown> | void } = {},
): Promise<{ result: Promise<void>; output: string[]; exchanges: () => number }> {
    const output: string[] = [];
    const { transport, exchanges } = tokenEndpoint(options.onExchange);
    const result = runLogin({
        file,
        replace: options.replace ?? false,
        privateTty: options.privateTty ?? true,
        write: (text) => output.push(text),
        readCode: async () => {
            const url = output
                .join("")
                .split("\n")
                .find((line) => line.startsWith("https://"))!;
            return `authcode#${new URL(url).searchParams.get("state")}`;
        },
        transport,
        signal: AbortSignal.timeout(5000),
    });
    t.after(() => result.catch(() => {}));
    return { result, output, exchanges };
}

void test("login installs a private credential and warns that the URL is a secret", async (t) => {
    const file = new CredentialFile(path.join(tempDir(t), "volume", "credential.json"));
    const { result, output } = await login(t, file);
    await result;
    assert.ok(output[0].startsWith(URL_WARNING));
    const saved = JSON.parse(readFileSync(file.path, "utf8"));
    assert.equal(saved.state, "active");
    assert.equal(saved.access, NEW_ACCESS);
    assert.equal(saved.refresh, NEW_REFRESH);
    assert.equal(statSync(file.path).mode & 0o777, 0o600);
});

void test("a working login is replaced only with --replace, and refused before contacting Anthropic", async (t) => {
    const file = new CredentialFile(path.join(tempDir(t), "credential.json"));
    await file.write(active(), null);
    const refused = await login(t, file);
    await assert.rejects(
        refused.result,
        (error) => error instanceof LoginRefused && error.message === "already_installed",
    );
    assert.equal(refused.exchanges(), 0);
    assert.equal(JSON.parse(readFileSync(file.path, "utf8")).access, ACCESS);
    await (
        await login(t, file, { replace: true })
    ).result;
    assert.equal(JSON.parse(readFileSync(file.path, "utf8")).access, NEW_ACCESS);
});

void test("a spent login is replaced without --replace", async (t) => {
    const file = new CredentialFile(path.join(tempDir(t), "credential.json"));
    await file.write({ version: 1, state: "login_required", reason: "refresh_unconfirmed" }, null);
    await (
        await login(t, file)
    ).result;
    assert.equal(JSON.parse(readFileSync(file.path, "utf8")).access, NEW_ACCESS);
});

void test("a credential written by someone else during the login is never overwritten", async (t) => {
    const file = new CredentialFile(path.join(tempDir(t), "credential.json"));
    const { result } = await login(t, file, {
        // The running proxy writes while the operator is signing in.
        onExchange: () => file.write(active({ access: "sk-ant-oat01-written-by-the-running-proxy-xxxx" }), null),
    });
    await assert.rejects(result, (error) => error instanceof LoginRefused && error.message === "changed");
    assert.match(readFileSync(file.path, "utf8"), /written-by-the-running-proxy/);
});

void test("login refuses a shared terminal and an unreadable file", async (t) => {
    const dir = tempDir(t);
    const file = new CredentialFile(path.join(dir, "credential.json"));
    const shared = await login(t, file, { privateTty: false });
    await assert.rejects(
        shared.result,
        (error) => error instanceof LoginRefused && error.message === "private_tty_required",
    );
    await file.write(active(), null);
    chmodSync(file.path, 0o644);
    const unreadable = await login(t, file, { replace: true });
    await assert.rejects(
        unreadable.result,
        (error) => error instanceof LoginRefused && error.message === "credential_unreadable",
    );
    assert.equal(unreadable.exchanges(), 0);
});

void test("operator messages are fixed and carry no secrets", () => {
    const messages = [
        ...["private_tty_required", "already_installed", "credential_unreadable", "changed"].map(
            (code) => new LoginRefused(code as "changed"),
        ),
        ...(["state_mismatch", "rejected", "forbidden", "rate_limited", "failed"] as const).map(
            (reason) => new LoginError(reason),
        ),
        new Error(`unexpected ${NEW_REFRESH}`),
    ].map(loginMessage);
    assert.equal(new Set(messages).size, messages.length - 1);
    for (const message of messages) assert.doesNotMatch(message, /sk-ant|https?:/);
    assert.match(messages[1], /--replace/);
});
