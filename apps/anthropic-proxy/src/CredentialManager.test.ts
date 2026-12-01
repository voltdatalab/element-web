/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync } from "node:fs";
import path from "node:path";

import { refreshTokens, type RefreshOutcome } from "./anthropicOAuth.ts";
import { CredentialFile, type CredentialRecord, type Stamp } from "./CredentialFile.ts";
import { CredentialManager, type Refresh } from "./CredentialManager.ts";
import { ACCESS, active, deferred, NEW_ACCESS, NEW_REFRESH, REFRESH, tempDir, tokenServer } from "./testSupport.ts";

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
    tokens: { access: NEW_ACCESS, refresh: NEW_REFRESH, expires: Date.now() + 3_600_000 },
});

const onDisk = (file: CredentialFile): string => readFileSync(file.path, "utf8");

/** A fresh process on the same file: it must never send `REFRESH` (the possibly spent token). */
async function restart(file: CredentialFile): Promise<{ manager: CredentialManager; sent: string[] }> {
    const sent: string[] = [];
    const manager = new CredentialManager({
        file,
        refresh: async (refresh) => {
            sent.push(refresh);
            return refreshed();
        },
    });
    await manager.load();
    await manager.accessToken().catch(() => undefined);
    return { manager, sent };
}

void test("a valid token is used without refreshing", async (t) => {
    const { manager } = await setup(t, active(), () => assert.fail("no refresh expected"));
    assert.equal(manager.status(), "ready");
    assert.equal(await manager.accessToken(), ACCESS);
});

void test("concurrent requests share one refresh and all receive the new token", async (t) => {
    const release = deferred();
    let calls = 0;
    const { manager } = await setup(t, expired(), async (refresh) => {
        calls++;
        assert.equal(refresh, REFRESH);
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

void test("the refresh token leaves the disk before the request is sent", async (t) => {
    let seen = "";
    const { manager, file } = await setup(t, expired(), async () => {
        seen = onDisk(file);
        return refreshed();
    });
    assert.equal(await manager.accessToken(), NEW_ACCESS);
    assert.deepEqual(JSON.parse(seen), { version: 1, state: "renewing" });
    assert.doesNotMatch(seen, /sk-ant/);
});

void test("a process that dies during the refresh POST leaves no usable refresh token behind", async (t) => {
    const hang = deferred<RefreshOutcome>();
    const posting = deferred();
    const { manager, file } = await setup(t, expired(), () => {
        posting.resolve();
        return hang.promise;
    });
    const pending = manager.accessToken();
    await posting.promise;
    // The process is gone (simulated: a new one starts on the same file while the POST is in flight).
    const { manager: next, sent } = await restart(file);
    assert.deepEqual(sent, []);
    assert.equal(next.status(), "login_required");
    await assert.rejects(next.accessToken(), { message: "anthropic_proxy_login_required" });
    hang.resolve({ kind: "unconfirmed" });
    await assert.rejects(pending, { message: "anthropic_proxy_login_required" });
});

void test("the new token is durable before any request receives it", async (t) => {
    const writing = deferred();
    const proceed = deferred();
    class SlowFile extends CredentialFile {
        public override async write(record: CredentialRecord, expected: Stamp | null | undefined): Promise<Stamp> {
            if (record.state === "active" && record.access === NEW_ACCESS) {
                writing.resolve();
                await proceed.promise;
            }
            return super.write(record, expected);
        }
    }
    const file = new SlowFile(path.join(tempDir(t), "credential.json"));
    const { manager } = await setup(t, expired(), async () => refreshed(), file);
    let received = false;
    const token = manager.accessToken().then((value) => {
        received = true;
        const saved = JSON.parse(onDisk(file));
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

void test("a rotated token that cannot be written is served from memory, and a restart never resends the old one", async (t) => {
    class BrokenFile extends CredentialFile {
        public override async write(record: CredentialRecord, expected: Stamp | null | undefined): Promise<Stamp> {
            if (record.state === "active" && record.access === NEW_ACCESS) throw new Error("credential_write_failed");
            return super.write(record, expected);
        }
    }
    const file = new BrokenFile(path.join(tempDir(t), "credential.json"));
    let calls = 0;
    const { manager, events } = await setup(
        t,
        expired(),
        async () => {
            calls++;
            return refreshed();
        },
        file,
    );
    assert.equal(await manager.accessToken(), NEW_ACCESS);
    assert.equal(await manager.accessToken(), NEW_ACCESS);
    assert.equal(calls, 1);
    assert.ok(events.includes("persist_failed"));
    assert.doesNotMatch(onDisk(file), /sk-ant/);
    const { manager: next, sent } = await restart(new CredentialFile(file.path));
    assert.deepEqual(sent, []);
    assert.equal(next.status(), "login_required");
});

void test("a failed renewing mark sends nothing", async (t) => {
    class NoRenewing extends CredentialFile {
        public override async write(record: CredentialRecord, expected: Stamp | null | undefined): Promise<Stamp> {
            if (record.state === "renewing") throw new Error("credential_write_failed");
            return super.write(record, expected);
        }
    }
    const file = new NoRenewing(path.join(tempDir(t), "credential.json"));
    const { manager } = await setup(t, expired(), () => assert.fail("nothing may be sent"), file);
    await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_persist_failed" });
    await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_persist_failed" });
    assert.equal(manager.status(), "persist_failed");
});

for (const [kind, reason, record] of [
    ["rejected", "refresh_rejected", { version: 1, state: "login_required", reason: "refresh_rejected" }],
    ["unconfirmed", "refresh_unconfirmed", { version: 1, state: "renewing" }],
] as const) {
    void test(`a ${kind} refresh fails closed, keeps no token on disk and is never retried, even after a restart`, async (t) => {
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
        assert.deepEqual(JSON.parse(onDisk(file)), record);
        assert.equal(manager.status(), "login_required");
        assert.deepEqual(events, [`login_required_${reason}`]);
        const { sent } = await restart(file);
        assert.deepEqual(sent, []);
    });
}

void test("a refresh that throws is treated as unconfirmed", async (t) => {
    const { manager, file } = await setup(t, expired(), async () => {
        throw new Error(`transport error with ${NEW_REFRESH}`);
    });
    await assert.rejects(manager.accessToken(), (error: Error) => {
        assert.equal(error.message, "anthropic_proxy_login_required");
        assert.doesNotMatch(String(error.stack), /sk-ant/);
        return true;
    });
    assert.deepEqual(JSON.parse(onDisk(file)), { version: 1, state: "renewing" });
    assert.deepEqual((await restart(file)).sent, []);
});

void test("a refresh proven unsent restores the login and is retried on the next request", async (t) => {
    const outcomes: RefreshOutcome[] = [{ kind: "not_sent" }, refreshed()];
    const sent: string[] = [];
    const { manager, file } = await setup(t, expired(), async (refresh) => {
        sent.push(refresh);
        return outcomes.shift()!;
    });
    await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_refresh_unavailable" });
    assert.equal(JSON.parse(onDisk(file)).refresh, REFRESH);
    assert.equal(await manager.accessToken(), NEW_ACCESS);
    assert.deepEqual(sent, [REFRESH, REFRESH]);
});

void test("a login without refresh token ends at its expiry, and health says so before any request", async (t) => {
    const { manager, file } = await setup(t, active({ refresh: null, expires: Date.now() - 1 }), () =>
        assert.fail("nothing to refresh"),
    );
    assert.equal(manager.status(), "login_required");
    await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_login_required" });
    assert.equal(JSON.parse(onDisk(file)).reason, "expired_without_refresh");
    const live = await setup(t, active({ refresh: null }), () => assert.fail("nothing to refresh"));
    assert.equal(live.manager.status(), "ready");
});

void test("a refreshed login without a new refresh token is stored as access-only", async (t) => {
    const { manager, file } = await setup(t, expired(), async () => ({
        kind: "ok",
        tokens: { access: NEW_ACCESS, refresh: "", expires: Date.now() + 60_000 },
    }));
    assert.equal(await manager.accessToken(), NEW_ACCESS);
    assert.equal(JSON.parse(onDisk(file)).refresh, null);
});

void test("a file changed by another writer is never overwritten and nothing is sent", async (t) => {
    const { manager, file } = await setup(t, expired(), () => assert.fail("nothing may be sent"));
    const current = await file.read();
    await file.write(active({ access: "sk-ant-oat01-operator-login-EEEEEEEEEEEEEEEEEEEE" }), current!.stamp);
    await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_credential_changed" });
    assert.match(onDisk(file), /operator-login/);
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
    const broken = new CredentialFile(path.join(tempDir(t), "credential.json"));
    await broken.write(active(), null);
    chmodSync(broken.path, 0o644);
    const unreadable = new CredentialManager({ file: broken, refresh: () => assert.fail("no refresh") });
    await unreadable.load();
    assert.equal(unreadable.status(), "credential_unreadable");
    await assert.rejects(unreadable.accessToken(), { message: "anthropic_proxy_credential_unreadable" });
});

void test("the reviewer's case end to end: 421 after the body, then a restart, never resends the refresh", async (t) => {
    const server = await tokenServer(t, (_, response, self) => {
        response.writeHead(421, { "content-type": "application/json", "connection": "close" });
        response.end("{}");
        void self.close();
    });
    const { manager, file } = await setup(t, expired(), (refresh, signal) =>
        refreshTokens(refresh, server.target, signal),
    );
    await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_login_required" });
    assert.deepEqual(JSON.parse(onDisk(file)), { version: 1, state: "renewing" });
    assert.equal(server.bodies.length, 1);
    // A new process pointed at a live endpoint still sends nothing.
    const live = await tokenServer(t, (_, response) => response.end());
    const next = new CredentialManager({
        file,
        refresh: (refresh, signal) => refreshTokens(refresh, live.target, signal),
    });
    await next.load();
    await assert.rejects(next.accessToken(), { message: "anthropic_proxy_login_required" });
    assert.equal(live.connections(), 0);
});

void test("shutdown waits for the refresh in flight and its write, and starts no new refresh", async (t) => {
    const release = deferred();
    const { manager, file } = await setup(t, expired(), async () => {
        await release.promise;
        return refreshed();
    });
    const token = manager.accessToken();
    let stopped = false;
    const shutdown = manager.shutdown().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(stopped, false);
    release.resolve();
    await shutdown;
    assert.equal(await token, NEW_ACCESS);
    // The outcome was written before shutdown returned.
    assert.equal(JSON.parse(onDisk(file)).access, NEW_ACCESS);
    manager.invalidate(NEW_ACCESS);
    await assert.rejects(manager.accessToken(), { message: "anthropic_proxy_shutting_down" });
});
