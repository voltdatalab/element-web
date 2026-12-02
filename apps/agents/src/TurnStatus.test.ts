/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { test } from "node:test";
import { TypingQueue, matrixTyping } from "./TurnStatus.ts";

const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

void test("typing: a delayed true is never overtaken by the false that ends the turn", async () => {
    const sent: boolean[] = [];
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
        release = resolve;
    });
    const queue = new TypingQueue(async (typing) => {
        if (typing && sent.length === 0) await delayed;
        sent.push(typing);
    });
    const end = queue.begin(async () => {});
    await flush();
    // Ending queues false without waiting for anything, even while the first true is stuck.
    end();
    end();
    assert.deepEqual(sent, []);
    release();
    await queue.idle();
    assert.deepEqual(sent, [true, false]);
});

void test("typing: renewed every 20 s while authorized; after revocation only false goes out", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
    const sent: boolean[] = [];
    let allowed = true;
    const queue = new TypingQueue(async (typing) => void sent.push(typing));
    const end = queue.begin(async () => {
        if (!allowed) throw new Error("room_access_revoked");
    });
    await flush();
    assert.deepEqual(sent, [true]);
    t.mock.timers.tick(20_000);
    await flush();
    assert.deepEqual(sent, [true, true]);
    allowed = false;
    t.mock.timers.tick(20_000);
    await flush();
    assert.deepEqual(sent, [true, true, false]);
    t.mock.timers.tick(60_000);
    end();
    await queue.idle();
    // No positive signal after the failed check; clearing needs no authorization.
    assert.deepEqual(sent, [true, true, false, false]);
});

void test("typing: a request that outlives its deadline is abandoned and the queue moves on", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const calls: [boolean, number | undefined][] = [];
    let first = true;
    const queue = matrixTyping(
        {
            setTyping: (_room: string, typing: boolean, timeout?: number) => {
                calls.push([typing, timeout]);
                if (first) {
                    first = false;
                    return new Promise(() => {});
                }
                return Promise.resolve();
            },
        },
        "!dm:test",
    );
    const end = queue.begin(async () => {});
    await flush();
    end();
    await flush();
    assert.deepEqual(calls, [[true, 30_000]]);
    t.mock.timers.tick(10_000);
    await queue.idle();
    assert.deepEqual(calls, [
        [true, 30_000],
        [false, undefined],
    ]);
});
