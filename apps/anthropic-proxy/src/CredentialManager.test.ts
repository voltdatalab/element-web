/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync } from "node:fs";
import path from "node:path";

import { CredentialFile, type CredentialRecord, type Stamp } from "./CredentialFile.ts";
import { CredentialManager, type Refresh } from "./CredentialManager.ts";
import type { RefreshOutcome } from "./piOAuth.ts";
import { ACCESS, active, deferred, NEW_ACCESS, NEW_REFRESH, REFRESH, tempDir } from "./testSupport.ts";

const expired = (): CredentialRecord => active({ expires: Date.now() - 1 });

async function setup(
    t: TestContext,
    record: CredentialRecord | undefined,
    refresh: Refresh,
    file?: CredentialFile,
): Promise<{ manager: CredentialManager; file: CredentialFile; events: string[] }> {
    file ??= new CredentialFile(path.join(tempDir(t), "credential.json"));
    if (record) await file.write(record, null);
    const events: string[] = [];
    const manager = new CredentialManager({ file, refresh, log: (event) => events.push(event) });
    await manager.load();
    return { manager, file, events };
}

const refreshed = (): RefreshOutcome => ({
    kind: "ok",
    credential: { type: "oauth", access: NEW_ACCESS, refresh: NEW_REFRESH, expires: Date.now() + 3_600_000 },
});

void test("a valid token is used without refreshing", async (t) => {
    const { manager } = await setup(t, active(), () => assert.fail("no refresh expected"));
    assert.equal(manager.status(), "ready");
    assert.equal(await manager.accessToken(), ACCESS);
});

void test("concurrent requests share one refresh and all receive the new token", async (t) => {
    const release = deferred();
    let calls = 0;
    const { manager } = await setup(t, expired(), async (credential) => {
        calls++;
        assert.equal(credential.refresh, REFRESH);
        await release.promise;
        return refreshed();
    });
    const tokens = Array.from({ length: 20 }, () => manager.accessToken());
    release.resolve();
    assert.deepEqual(await Promise.all(tokens), Array(20).fill(NEW_ACCESS));
    assert.equal(calls, 1);
    assert.equal(await manager.accessToken(), NEW_ACCESS);
    assert.equal(calls, 1);
});

void test("the new token is durable before any request receives it", async (t) => {
    const dir = tempDir(t);
    const writing = deferred();
    const proceed = deferred();
    class SlowFile extends CredentialFile {
        public override async write(record: CredentialRecord, expected: Stamp | null): Promise<Stamp> {
            if (record.state === "active" && record.access === NEW_ACCESS) {
                writing.resolve();
                await proceed.promise;
            }
            return super.write(record, expected);
        }
    }
    const file = new SlowFile(path.join(dir, "credential.json"));
    const { manager } = await setup(t, expired(), async () => refreshed(), file);
    let received = false;
    const token = manager.accessToken().then((value) => {
        received = true;
        // At the moment a request gets the token, the file already holds it.
        const saved = JSON.parse(readFileSync(file.path, "utf8"));
        assert.equal(saved.access, NEW_ACCESS);
        assert.equal(saved.refresh, NEW_REFRESH);
        return value;
    });
    await writing.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(received, false);
    proceed.resolve();
    assert.equal(await token, NEW_ACCESS);
});

void test("a token that cannot be persisted is never used and the old refresh token is not sent again", async (t) => {
    let calls = 0;
    class BrokenFile extends CredentialFile {
        public override async write(record: CredentialRecord, expected: Stamp | null): Promise<Stamp> {
            if (record.state === "active" && record.access === NEW_ACCESS) throw new Error("credential_write_failed");
            return super.write(record, expected);
        }
    }
    const file = new BrokenFile(path.join(tempDir(t), "credential.json"));
    const { manager } = await setup(
        t,
        expired(),
        async () => {
            calls++;
            return refreshed();
        },
        file,
    );
    await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_persist_failed" });
    await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_persist_failed" });
    assert.equal(calls, 1);
    assert.equal(manager.status(), "persist_failed");
});

for (const [kind, reason] of [
    ["rejected", "refresh_rejected"],
    ["unconfirmed", "refresh_unconfirmed"],
] as const) {
    void test(`a ${kind} refresh fails closed, removes the refresh token from disk and never retries`, async (t) => {
        let calls = 0;
        const { manager, file, events } = await setup(t, expired(), async () => {
            calls++;
            return { kind };
        });
        const results = await Promise.allSettled([manager.accessToken(), manager.accessToken()]);
        for (const result of results) {
            assert.equal(result.status, "rejected");
            assert.equal((result as PromiseRejectedResult).reason.message, "anthropic_proxy_login_required");
        }
        await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_login_required" });
        assert.equal(calls, 1);
        const text = readFileSync(file.path, "utf8");
        assert.deepEqual(JSON.parse(text), { version: 1, state: "login_required", reason });
        assert.doesNotMatch(text, /sk-ant/);
        assert.equal(manager.status(), "login_required");
        assert.deepEqual(events, [`login_required_${reason}`]);
        // A restart reads the spent record and still never refreshes.
        const restarted = new CredentialManager({ file, refresh: () => assert.fail("no refresh after restart") });
        await restarted.load();
        await assert.rejects(restarted.accessToken(), { message: "anthropic_proxy_login_required" });
    });
}

void test("a refresh that throws is treated as unconfirmed", async (t) => {
    const { manager, file } = await setup(t, expired(), async () => {
        throw new Error(`Pi error with body ${NEW_REFRESH}`);
    });
    await assert.rejects(manager.accessToken(), (error: Error) => {
        assert.equal(error.message, "anthropic_proxy_login_required");
        assert.doesNotMatch(String(error.stack), /sk-ant/);
        return true;
    });
    assert.equal(JSON.parse(readFileSync(file.path, "utf8")).reason, "refresh_unconfirmed");
});

void test("a refresh proven unsent keeps the login and is retried on the next request", async (t) => {
    const outcomes: RefreshOutcome[] = [{ kind: "not_sent" }, refreshed()];
    const { manager, file } = await setup(t, expired(), async () => outcomes.shift()!);
    await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_refresh_unavailable" });
    assert.equal(JSON.parse(readFileSync(file.path, "utf8")).refresh, REFRESH);
    assert.equal(await manager.accessToken(), NEW_ACCESS);
});

void test("a login without refresh token ends at its expiry", async (t) => {
    const { manager, file } = await setup(t, active({ refresh: null, expires: Date.now() - 1 }), () =>
        assert.fail("nothing to refresh"),
    );
    await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_login_required" });
    assert.equal(JSON.parse(readFileSync(file.path, "utf8")).reason, "expired_without_refresh");
});

void test("a refreshed login without a new refresh token is stored as access-only", async (t) => {
    const { manager, file } = await setup(t, expired(), async () => ({
        kind: "ok",
        credential: { type: "oauth", access: NEW_ACCESS, refresh: "", expires: Date.now() + 60_000 },
    }));
    assert.equal(await manager.accessToken(), NEW_ACCESS);
    assert.equal(JSON.parse(readFileSync(file.path, "utf8")).refresh, null);
});

void test("a file changed by another writer is never overwritten", async (t) => {
    const release = deferred();
    const { manager, file } = await setup(t, expired(), async () => {
        await release.promise;
        return refreshed();
    });
    const token = manager.accessToken();
    // An operator login while the proxy runs (the README forbids it; the proxy must still not clobber it).
    const current = await file.read();
    await file.write(active({ access: "sk-ant-oat01-operator-login-EEEEEEEEEEEEEEEEEEEE" }), current!.stamp);
    release.resolve();
    await assert.rejects(token, { message: "anthropic_proxy_credential_changed" });
    assert.match(readFileSync(file.path, "utf8"), /operator-login/);
    assert.equal(manager.status(), "credential_changed");
});

void test("a 401 on the current token forces one refresh; a 401 on a replaced token is ignored", async (t) => {
    let calls = 0;
    const { manager } = await setup(t, active(), async () => {
        calls++;
        return refreshed();
    });
    manager.invalidate("sk-ant-oat01-some-older-token");
    assert.equal(await manager.accessToken(), ACCESS);
    manager.invalidate(ACCESS);
    assert.equal(await manager.accessToken(), NEW_ACCESS);
    manager.invalidate(ACCESS);
    assert.equal(await manager.accessToken(), NEW_ACCESS);
    assert.equal(calls, 1);
});

void test("missing and unreadable files fail closed", async (t) => {
    const { manager } = await setup(t, undefined, () => assert.fail("no refresh"));
    assert.equal(manager.status(), "login_required");
    await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_login_required" });
    const dir = tempDir(t);
    const broken = new CredentialFile(path.join(dir, "credential.json"));
    await broken.write(active(), null);
    chmodSync(broken.path, 0o644);
    const unreadable = new CredentialManager({ file: broken, refresh: () => assert.fail("no refresh") });
    await unreadable.load();
    assert.equal(unreadable.status(), "credential_unreadable");
    await assert.rejects(unreadable.accessToken(), { message: "anthropic_proxy_credential_unreadable" });
});
