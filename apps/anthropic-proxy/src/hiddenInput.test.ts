/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { readHiddenLine } from "./hiddenInput.ts";

/** A TTY stand-in that records raw-mode changes. */
class FakeTty extends EventEmitter {
    public raw: boolean[] = [];
    public setRawMode(mode: boolean): this {
        this.raw.push(mode);
        return this;
    }
    public resume(): this {
        return this;
    }
    public pause(): this {
        return this;
    }
}

void test("the pasted code is read without echo; only the prompt and a newline are written", async () => {
    const input = new FakeTty();
    let output = "";
    const line = readHiddenLine(
        input,
        { write: (text: string) => (output += text) },
        "Code: ",
        AbortSignal.timeout(5000),
    );
    input.emit("data", Buffer.from("secret-cod"));
    input.emit("data", "x\u007fe#state-value");
    input.emit("data", "\r");
    assert.equal(await line, "secret-code#state-value");
    assert.equal(output, "Code: \n");
    assert.deepEqual(input.raw, [true, false]);
    assert.equal(input.listenerCount("data"), 0);
});

void test("Ctrl-C and the signal abort the read and restore the terminal", async () => {
    const input = new FakeTty();
    const pending = readHiddenLine(input, { write: () => true }, "", AbortSignal.timeout(5000));
    input.emit("data", "abc\u0003");
    await assert.rejects(pending, { message: "input_aborted" });
    assert.deepEqual(input.raw, [true, false]);
    const stop = new AbortController();
    const second = new FakeTty();
    const waiting = readHiddenLine(second, { write: () => true }, "", stop.signal);
    stop.abort();
    await assert.rejects(waiting, { message: "input_aborted" });
    assert.deepEqual(second.raw, [true, false]);
});
