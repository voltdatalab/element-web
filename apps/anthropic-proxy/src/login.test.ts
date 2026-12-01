/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { ANTHROPIC_OAUTH, LoginError } from "./anthropicOAuth.ts";
import { CredentialFile } from "./CredentialFile.ts";
import { LoginRefused, loginMessage, runLogin, URL_NOTICE, type LoginOptions } from "./login.ts";
import { StoreLockError } from "./StoreLock.ts";
import { ACCESS, active, freeLock, href, NEW_ACCESS, NEW_REFRESH, tempDir } from "./testSupport.ts";

function tokenEndpoint(onExchange: () => Promise<unknown> | void = () => {}): {
    transport: typeof fetch;
    bodies: Record<string, unknown>[];
} {
    const bodies: Record<string, unknown>[] = [];
    const transport = (async (url: string | URL | Request, init?: RequestInit) => {
        assert.equal(href(url), ANTHROPIC_OAUTH.tokenUrl);
        bodies.push(JSON.parse(init?.body as string));
        await onExchange();
        return Response.json({ access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600 });
    }) as typeof fetch;
    return { transport, bodies };
}

/** Run a login as the operator would: read the URL's state and paste `code#state`. */
async function login(
    t: TestContext,
    file: CredentialFile,
    options: Partial<LoginOptions> & {
        onExchange?: () => Promise<unknown> | void;
        paste?: (state: string) => string;
    } = {},
): Promise<{ result: Promise<void>; output: string[]; bodies: Record<string, unknown>[] }> {
    const output: string[] = [];
    const { transport, bodies } = tokenEndpoint(options.onExchange);
    const result = runLogin({
        file,
        lock: freeLock,
        replace: false,
        privateTty: true,
        write: (text) => output.push(text),
        readCode: async () => {
            const url = output
                .join("")
                .split("\n")
                .find((line) => line.startsWith("https://"))!;
            const state = new URL(url).searchParams.get("state")!;
            return (options.paste ?? ((s) => `authcode#${s}`))(state);
        },
        transport,
        signal: AbortSignal.timeout(5000),
        ...options,
    });
    t.after(() => result.catch(() => {}));
    return { result, output, bodies };
}

void test("login installs a private credential; the printed URL holds no verifier", async (t) => {
    const file = new CredentialFile(path.join(tempDir(t), "volume", "credential.json"));
    const { result, output, bodies } = await login(t, file);
    await result;
    assert.ok(output[0].startsWith(URL_NOTICE));
    const saved = JSON.parse(readFileSync(file.path, "utf8"));
    assert.equal(saved.state, "active");
    assert.equal(saved.access, NEW_ACCESS);
    assert.equal(saved.refresh, NEW_REFRESH);
    assert.equal(statSync(file.path).mode & 0o777, 0o600);
    const verifier = bodies[0].code_verifier as string;
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/u);
    assert.ok(!output.join("").includes(verifier));
    assert.ok(!output.join("").includes("authcode"));
});

void test("a pasted code from another attempt is refused and nothing is written", async (t) => {
    const file = new CredentialFile(path.join(tempDir(t), "credential.json"));
    const { result, bodies } = await login(t, file, { paste: () => "authcode#some-other-state" });
    await assert.rejects(result, (error) => error instanceof LoginError && error.reason === "state_mismatch");
    assert.equal(bodies.length, 0);
    assert.equal(await file.read(), undefined);
});

void test("a working login is replaced only with --replace, and refused before contacting Anthropic", async (t) => {
    const file = new CredentialFile(path.join(tempDir(t), "credential.json"));
    await file.write(active(), null);
    const refused = await login(t, file);
    await assert.rejects(
        refused.result,
        (error) => error instanceof LoginRefused && error.message === "already_installed",
    );
    assert.equal(refused.bodies.length, 0);
    assert.equal(refused.output.length, 0);
    assert.equal(JSON.parse(readFileSync(file.path, "utf8")).access, ACCESS);
    await (
        await login(t, file, { replace: true })
    ).result;
    assert.equal(JSON.parse(readFileSync(file.path, "utf8")).access, NEW_ACCESS);
});

void test("a spent or renewing login is replaced without --replace", async (t) => {
    for (const record of [
        { version: 1, state: "login_required", reason: "refresh_unconfirmed" } as const,
        { version: 1, state: "renewing" } as const,
    ]) {
        const file = new CredentialFile(path.join(tempDir(t), "credential.json"));
        await file.write(record, null);
        await (
            await login(t, file)
        ).result;
        assert.equal(JSON.parse(readFileSync(file.path, "utf8")).access, NEW_ACCESS);
    }
});

void test("an unreadable credential is replaced only with --replace", async (t) => {
    const file = new CredentialFile(path.join(tempDir(t), "credential.json"));
    await file.write(active(), null);
    chmodSync(file.path, 0o644);
    const refused = await login(t, file);
    await assert.rejects(
        refused.result,
        (error) => error instanceof LoginRefused && error.message === "credential_unreadable",
    );
    assert.equal(refused.bodies.length, 0);
    await (
        await login(t, file, { replace: true })
    ).result;
    assert.equal(JSON.parse(readFileSync(file.path, "utf8")).access, NEW_ACCESS);
});

void test("login holds the store lock for the whole attempt and refuses when it is taken", async (t) => {
    const file = new CredentialFile(path.join(tempDir(t), "credential.json"));
    const events: string[] = [];
    const { result } = await login(t, file, {
        lock: async () => {
            events.push("locked");
            return { release: async () => void events.push("released") };
        },
        onExchange: () => void events.push("exchange"),
    });
    await result;
    assert.deepEqual(events, ["locked", "exchange", "released"]);
    const busy = await login(t, file, {
        lock: async () => {
            throw new StoreLockError("store_locked");
        },
    });
    await assert.rejects(busy.result, (error) => error instanceof LoginRefused && error.message === "store_locked");
    assert.equal(busy.bodies.length, 0);
});

void test("a credential changed during the login is never overwritten", async (t) => {
    const file = new CredentialFile(path.join(tempDir(t), "credential.json"));
    const { result } = await login(t, file, {
        onExchange: () => file.write(active({ access: "sk-ant-oat01-written-elsewhere-xxxxxxxxxxxx" }), null),
    });
    await assert.rejects(result, (error) => error instanceof LoginRefused && error.message === "changed");
    assert.match(readFileSync(file.path, "utf8"), /written-elsewhere/);
});

void test("login refuses a shared terminal before anything else", async (t) => {
    const file = new CredentialFile(path.join(tempDir(t), "credential.json"));
    const shared = await login(t, file, {
        privateTty: false,
        lock: () => assert.fail("no lock without a private terminal"),
    });
    await assert.rejects(
        shared.result,
        (error) => error instanceof LoginRefused && error.message === "private_tty_required",
    );
});

void test("operator messages are fixed and carry no secrets", () => {
    const messages = [
        ...(
            ["private_tty_required", "already_installed", "credential_unreadable", "changed", "store_locked"] as const
        ).map((code) => new LoginRefused(code)),
        ...(["state_mismatch", "rejected", "forbidden", "rate_limited", "failed"] as const).map(
            (reason) => new LoginError(reason),
        ),
        new Error(`unexpected ${NEW_REFRESH}`),
    ].map(loginMessage);
    assert.equal(new Set(messages).size, messages.length - 1);
    for (const message of messages) assert.doesNotMatch(message, /sk-ant|https?:/);
    assert.match(messages[1], /--replace/);
});
