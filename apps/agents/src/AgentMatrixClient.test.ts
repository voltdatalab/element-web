/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryStorageProvider, SimpleFsStorageProvider } from "matrix-bot-sdk";
import { AgentMatrixClient } from "./AgentMatrixClient.ts";
import type { SharedMessage, SharingSync } from "./roomSharingTypes.ts";

class TestClient extends AgentMatrixClient {
    public run(batch: SharingSync): Promise<void> {
        return this.processSync(batch);
    }
    public get savesAfterAdmission(): boolean {
        return this.persistTokenAfterSync;
    }
}

/** The real sync loop over scripted `/sync` responses, retrying after 1 ms. */
class LoopClient extends AgentMatrixClient {
    public sync: (token: string) => Promise<SharingSync> = async () => new Promise(() => {});
    public constructor(homeserver: string, token: string, storage: MemoryStorageProvider | SimpleFsStorageProvider) {
        super(homeserver, token, storage);
        this.syncRetryMs = 1;
        this.syncRetryMaxMs = 2;
    }
    protected override doSync(token: string): Promise<SharingSync> {
        return this.sync(token);
    }
    public begin(): Promise<void> {
        return this.startSync();
    }
    public halt(): void {
        AgentMatrixClient.prototype.stop.call(this);
    }
}

function message(id: string): SharedMessage {
    return { event_id: id, sender: "@a:test", type: "m.room.message", content: { msgtype: "m.text", body: "x" } };
}

async function until(done: () => boolean): Promise<void> {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(done(), "condition not reached");
}

void test("sync brackets event admission, persists its cursor afterwards, and never autojoins invitations", async () => {
    const bot = new TestClient("https://test.invalid", "not-a-real-token");
    const sequence: string[] = [];
    mock.method(bot, "getUserId", async () => "@bot:test");
    const joins = mock.method(bot, "joinRoom", async () => "!room:test");
    bot.beforeSync = () => {
        sequence.push("before");
    };
    bot.afterSync = () => {
        sequence.push("after");
    };
    bot.on("room.message", () => {
        sequence.push("admit");
    });
    await bot.run({
        next_batch: "cursor",
        rooms: {
            join: {
                "!room:test": {
                    timeline: {
                        events: [
                            {
                                event_id: "$text",
                                sender: "@a:test",
                                type: "m.room.message",
                                content: { msgtype: "m.text", body: "Hi" },
                            },
                        ],
                    },
                },
            },
        },
    });
    assert.equal(bot.savesAfterAdmission, true);
    assert.deepEqual(sequence, ["before", "admit", "after"]);
    assert.equal(joins.mock.callCount(), 0);
});

void test("a failed batch is retained and presented again before any new /sync, never skipped", async (t) => {
    for (const decisions of [false, true]) {
        const storage = new MemoryStorageProvider();
        storage.setSyncToken("saved");
        const bot = new LoopClient("https://test.invalid", "not-a-real-token", storage);
        bot.decisionsEnabled = decisions;
        const stop = t.mock.method(bot, "stop");
        const asked: string[] = [];
        let fail = true;
        bot.sync = async (token) => {
            asked.push(token);
            return asked.length === 1 ? { next_batch: "next" } : new Promise(() => {});
        };
        bot.beforeSync = () => {
            if (fail) {
                fail = false;
                throw new Error("sqlite_failure");
            }
        };
        await bot.begin();
        await until(() => asked.length === 2);
        bot.halt();
        assert.deepEqual(asked, ["saved", "next"]);
        assert.equal(storage.getSyncToken(), "next");
        assert.equal(stop.mock.callCount(), 0);
    }
});

void test("an admission held past its event fails mid-batch without an unhandled rejection; sync resumes and the event is presented again", async (t) => {
    for (const decisions of [false, true]) {
        const unhandled: unknown[] = [];
        const listener = (reason: unknown): void => void unhandled.push(reason);
        process.on("unhandledRejection", listener);
        t.after(() => process.off("unhandledRejection", listener));
        const storage = new MemoryStorageProvider();
        storage.setSyncToken("saved");
        const bot = new LoopClient("https://test.invalid", "not-a-real-token", storage);
        bot.decisionsEnabled = decisions;
        // The SDK is still processing the batch (a slow lookup per member event) when the admission fails.
        t.mock.method(bot, "getUserId", async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return "@bot:test";
        });
        const asked: string[] = [];
        bot.sync = async (token) => {
            asked.push(token);
            if (asked.length > 1) return new Promise(() => {});
            return {
                next_batch: "next",
                rooms: {
                    join: {
                        "!room:test": {
                            timeline: {
                                events: [
                                    message("$cmd"),
                                    {
                                        event_id: "$member",
                                        sender: "@a:test",
                                        type: "m.room.member",
                                        state_key: "@a:test",
                                        content: { membership: "join" },
                                    },
                                    message("$later"),
                                ],
                            },
                        },
                    },
                },
            };
        };
        const admitted: string[] = [];
        let attempt = 0;
        bot.on("room.message", (_room: string, event: { event_id: string }) => {
            admitted.push(event.event_id);
            if (event.event_id !== "$cmd") return;
            attempt += 1;
            bot.holdSync(
                attempt === 1
                    ? new Promise((_resolve, reject) => setTimeout(() => reject(new Error("receipt_insert_failed")), 5))
                    : Promise.resolve(),
            );
        });
        const after: string[] = [];
        bot.afterSync = (batch) => after.push(batch.next_batch);
        await bot.begin();
        await until(() => after.length === 1 && asked.length === 2);
        bot.halt();
        assert.deepEqual(unhandled, [], `decisions=${decisions}`);
        // The retained batch is presented again without a new /sync.
        assert.deepEqual(asked, ["saved", "next"]);
        // The failed pass suppresses the rest of the batch; the second pass admits every event in order.
        assert.deepEqual(admitted, ["$cmd", "$cmd", "$later"]);
        assert.equal(storage.getSyncToken(), "next");
    }
});

void test("typing aborts its request at the transport deadline and carries the server timeout only when on", async () => {
    const bot = new TestClient("https://test.invalid", "not-a-real-token");
    mock.method(bot, "getUserId", async () => "@bot:test");
    const requests = mock.method(bot, "doRequest", async () => ({}));
    await bot.typing("!room:test", true, 30_000, 10_000);
    await bot.typing("!room:test", false, undefined, 10_000);
    assert.deepEqual(
        requests.mock.calls.map((call) => call.arguments),
        [
            [
                "PUT",
                "/_matrix/client/v3/rooms/!room%3Atest/typing/%40bot%3Atest",
                null,
                { typing: true, timeout: 30_000 },
                10_000,
            ],
            ["PUT", "/_matrix/client/v3/rooms/!room%3Atest/typing/%40bot%3Atest", null, { typing: false }, 10_000],
        ],
    );
});

void test("a cursor whose write failed is written again before any /sync; the in-memory value is never used", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "sync-cursor-"));
    t.after(() => {
        chmodSync(file, 0o600);
        rmSync(dir, { recursive: true, force: true });
    });
    const file = path.join(dir, "matrix.json");
    const storage = new SimpleFsStorageProvider(file);
    storage.setSyncToken("saved");
    const bot = new LoopClient("https://test.invalid", "not-a-real-token", storage);
    const asked: string[] = [];
    const after: string[] = [];
    bot.afterSync = (batch) => after.push(batch.next_batch);
    bot.sync = async (token) => {
        asked.push(token);
        return asked.length === 1 ? { next_batch: "next" } : new Promise(() => {});
    };
    // The write of the new cursor fails with EACCES; the storage then reports "next" from memory only.
    chmodSync(file, 0o400);
    await bot.begin();
    await until(() => storage.getSyncToken() === "next");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(asked, ["saved"]);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).syncToken, "saved");
    // The owner and room cursors (afterSync) wait for the saved cursor too.
    assert.deepEqual(after, []);
    chmodSync(file, 0o600);
    await until(() => asked.length === 2);
    bot.halt();
    assert.deepEqual(asked, ["saved", "next"]);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).syncToken, "next");
    assert.deepEqual(after, ["next"]);
});

void test("a batch retained past the alert age reports its step and age, logs a fixed line at each retry, and clears", async (t) => {
    const storage = new MemoryStorageProvider();
    storage.setSyncToken("saved");
    const bot = new LoopClient("https://test.invalid", "not-a-real-token", storage);
    bot.retainedAlertMs = 20;
    const lines: string[] = [];
    t.mock.method(console, "error", (...parts: unknown[]) => void lines.push(parts.join(" ")));
    let admission = false;
    let finish = false;
    bot.beforeSync = () => {
        if (!admission) throw new Error("sqlite_failure");
    };
    bot.finishSync = () => {
        if (!finish) throw new Error("sqlite_failure");
    };
    const asked: string[] = [];
    bot.sync = async (token) => {
        asked.push(token);
        return asked.length === 1 ? { next_batch: "next" } : new Promise(() => {});
    };
    assert.equal(bot.syncRetained(), undefined);
    await bot.begin();
    await until(() => bot.syncRetained()?.stage === "admission");
    await until(() => lines.some((line) => /^sync_batch_retained admission \d+$/u.test(line)));
    admission = true;
    await until(() => bot.syncRetained()?.stage === "finish");
    await until(() => lines.some((line) => /^sync_batch_retained finish \d+$/u.test(line)));
    finish = true;
    await until(() => asked.length === 2);
    bot.halt();
    assert.equal(bot.syncRetained(), undefined);
    // Only the step and the age: no cursor, room or event.
    assert.ok(
        lines.filter((line) => line.startsWith("sync_batch_retained")).every((line) => !/next|saved|!|\$/u.test(line)),
    );
});
