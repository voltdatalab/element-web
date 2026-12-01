/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { loadConfig } from "./config.ts";
import { CredentialFile } from "./CredentialFile.ts";
import { LoginRefused, runLogin } from "./login.ts";
import { startProxy, type RunningProxy } from "./service.ts";
import { StoreLock } from "./StoreLock.ts";
import { ACCESS, active, deferred, hasFlock, NEW_ACCESS, NEW_REFRESH, tempDir } from "./testSupport.ts";

// The lock is flock(2) through /usr/bin/flock, as in the proxy image; macOS has neither.
// A broken lock must fail these tests, never hang them: every test has a timeout and closes what it opened.
const linuxOnly = { skip: hasFlock ? false : "needs /usr/bin/flock (Linux)", timeout: 20_000 };
const KEY = "proxy-shared-key-0123456789abcdef0123";

const isLocked = (error: unknown): boolean => error instanceof Error && error.message === "store_locked";

void test("only one of two concurrent owners gets the store", linuxOnly, async (t) => {
    const dir = tempDir(t);
    const results = await Promise.allSettled([StoreLock.acquire(dir), StoreLock.acquire(dir)]);
    t.after(async () => {
        for (const result of results) if (result.status === "fulfilled") await result.value.release();
    });
    const held = results.filter((result) => result.status === "fulfilled");
    const refused = results.filter((result) => result.status === "rejected");
    assert.equal(held.length, 1);
    assert.equal(refused.length, 1);
    assert.ok(isLocked((refused[0] as PromiseRejectedResult).reason));
    await (held[0] as PromiseFulfilledResult<StoreLock>).value.release();
    const again = await StoreLock.acquire(dir);
    t.after(() => again.release());
});

void test("the lock goes away with a killed owner process", linuxOnly, async (t) => {
    const dir = tempDir(t);
    const lockModule = new URL("./StoreLock.ts", import.meta.url).href;
    const child = spawn(
        process.execPath,
        [
            "--input-type=module",
            "-e",
            `const { StoreLock } = await import(${JSON.stringify(lockModule)});
             await StoreLock.acquire(${JSON.stringify(dir)});
             console.log("held");
             setInterval(() => {}, 1000);`,
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
    );
    t.after(() => child.kill("SIGKILL"));
    const held = deferred();
    child.stdout.on("data", (chunk: Buffer) => chunk.toString().includes("held") && held.resolve());
    await held.promise;
    await assert.rejects(StoreLock.acquire(dir), isLocked);
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    const again = await StoreLock.acquire(dir);
    t.after(() => again.release());
});

void test("serve and login exclude each other on the same volume", linuxOnly, async (t) => {
    const dir = tempDir(t);
    const config = loadConfig({
        ANTHROPIC_PROXY_KEY: KEY,
        ANTHROPIC_PROXY_CREDENTIAL_FILE: path.join(dir, "credential.json"),
        HOST: "127.0.0.1",
        PORT: "1",
    });
    config.port = 0;
    const file = new CredentialFile(config.credentialFile);
    await file.write(active(), null);
    const never = (async () => assert.fail("no network")) as typeof fetch;
    const deps = { upstream: never, tokenTransport: never, log: () => {} };
    const opened: RunningProxy[] = [];
    const stop = new AbortController();
    t.after(async () => {
        stop.abort();
        for (const proxy of opened) await proxy.close().catch(() => {});
    });
    const start = async (): Promise<RunningProxy> => {
        const proxy = await startProxy(config, deps);
        opened.push(proxy);
        return proxy;
    };
    const loginWith = (signal?: AbortSignal, readCode?: () => Promise<string>): Promise<void> =>
        runLogin({
            file,
            lock: () => StoreLock.acquire(dir),
            replace: true,
            privateTty: true,
            write: () => {},
            readCode: readCode ?? (async () => assert.fail("must not reach the code prompt")),
            transport: never,
            signal,
        });

    // A running proxy keeps every login out.
    const running = await start();
    await assert.rejects(loginWith(), (error) => error instanceof LoginRefused && error.message === "store_locked");
    await assert.rejects(start(), isLocked);
    await running.close();

    // A login in progress keeps the proxy from starting; once it ends, the proxy starts.
    const prompted = deferred();
    const pending = loginWith(stop.signal, () => {
        prompted.resolve();
        return new Promise((_, reject) => stop.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    await prompted.promise;
    await assert.rejects(start(), isLocked);
    stop.abort();
    await assert.rejects(pending);
    await (await start()).close();
    // Nothing was written by the refused or aborted logins.
    assert.equal(JSON.parse(readFileSync(config.credentialFile, "utf8")).access, ACCESS);
});

void test(
    "closing the proxy keeps the lock until the refresh in flight is written; a login never loses its tokens",
    linuxOnly,
    async (t) => {
        const dir = tempDir(t);
        const config = loadConfig({
            ANTHROPIC_PROXY_KEY: KEY,
            ANTHROPIC_PROXY_CREDENTIAL_FILE: path.join(dir, "credential.json"),
            HOST: "127.0.0.1",
            PORT: "1",
        });
        config.port = 0;
        const file = new CredentialFile(config.credentialFile);
        await file.write(active({ expires: Date.now() - 1 }), null);
        const release = deferred();
        const refreshing = deferred();
        const proxy = await startProxy(config, {
            upstream: (async () => Response.json({ type: "message", content: [] })) as typeof fetch,
            log: () => {},
            refresh: async () => {
                refreshing.resolve();
                await release.promise;
                return {
                    kind: "ok",
                    tokens: { access: NEW_ACCESS, refresh: NEW_REFRESH, expires: Date.now() + 3_600_000 },
                };
            },
        });
        t.after(() => {
            release.resolve();
            return proxy.close();
        });
        // A request starts the refresh, then the proxy is told to stop.
        void fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
            method: "POST",
            headers: { "x-api-key": KEY, "content-type": "application/json" },
            body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1, messages: [] }),
        }).catch(() => undefined);
        await refreshing.promise;
        let closed = false;
        const closing = proxy.close().then(() => (closed = true));
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(closed, false);
        // A login now is refused: the refresh outcome has not been written yet.
        const LOGIN_ACCESS = "sk-ant-oat01-fixture-login-access-FFFFFFFFFFFFFFFFFF";
        const loginWith = (): Promise<void> => {
            let printed = "";
            return runLogin({
                file,
                lock: () => StoreLock.acquire(dir),
                replace: true,
                privateTty: true,
                write: (text) => (printed += text),
                readCode: async () => {
                    const url = printed.split("\n").find((line) => line.startsWith("https://"))!;
                    return `code#${new URL(url).searchParams.get("state")}`;
                },
                transport: (async () =>
                    Response.json({
                        access_token: LOGIN_ACCESS,
                        refresh_token: NEW_REFRESH,
                        expires_in: 28_800,
                    })) as typeof fetch,
                signal: AbortSignal.timeout(5000),
            });
        };
        await assert.rejects(loginWith(), (error) => error instanceof LoginRefused && error.message === "store_locked");
        release.resolve();
        await closing;
        assert.equal(JSON.parse(readFileSync(config.credentialFile, "utf8")).access, NEW_ACCESS);
        // Now the login gets the lock, and its write is the last one: nothing of the proxy follows it.
        await loginWith();
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(JSON.parse(readFileSync(config.credentialFile, "utf8")).access, LOGIN_ACCESS);
    },
);
