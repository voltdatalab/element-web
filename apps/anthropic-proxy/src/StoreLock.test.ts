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
import { startProxy } from "./service.ts";
import { StoreLock } from "./StoreLock.ts";
import { ACCESS, active, deferred, hasFlock, tempDir } from "./testSupport.ts";

// The lock is flock(2) through /usr/bin/flock, as in the proxy image; macOS has neither.
const linuxOnly = { skip: hasFlock ? false : "needs /usr/bin/flock (Linux)" };
const KEY = "proxy-shared-key-0123456789abcdef0123";

const isLocked = (error: unknown): boolean => error instanceof Error && error.message === "store_locked";

void test("only one of two concurrent owners gets the store", linuxOnly, async (t) => {
    const dir = tempDir(t);
    const results = await Promise.allSettled([StoreLock.acquire(dir), StoreLock.acquire(dir)]);
    const held = results.filter((result) => result.status === "fulfilled");
    const refused = results.filter((result) => result.status === "rejected");
    assert.equal(held.length, 1);
    assert.equal(refused.length, 1);
    assert.ok(isLocked((refused[0] as PromiseRejectedResult).reason));
    await (held[0] as PromiseFulfilledResult<StoreLock>).value.release();
    await (await StoreLock.acquire(dir)).release();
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
    await (await StoreLock.acquire(dir)).release();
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
    const running = await startProxy(config, deps);
    await assert.rejects(loginWith(), (error) => error instanceof LoginRefused && error.message === "store_locked");
    await assert.rejects(startProxy(config, deps), isLocked);
    await running.close();

    // A login in progress keeps the proxy from starting; once it ends, the proxy starts.
    const prompted = deferred();
    const stop = new AbortController();
    const pending = loginWith(stop.signal, () => {
        prompted.resolve();
        return new Promise((_, reject) => stop.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    await prompted.promise;
    await assert.rejects(startProxy(config, deps), isLocked);
    stop.abort();
    await assert.rejects(pending);
    const after = await startProxy(config, deps);
    await after.close();
    // Nothing was written by the refused or aborted logins.
    assert.equal(JSON.parse(readFileSync(config.credentialFile, "utf8")).access, ACCESS);
});
