/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { readHiddenLine } from "./hiddenInput.ts";

/** A TTY stand-in that records raw-mode changes and writes, in order. */
class FakeTty extends EventEmitter {
    public readonly events: string[] = [];
    public raw = false;
    public setRawMode(mode: boolean): this {
        this.raw = mode;
        this.events.push(`raw:${mode}`);
        return this;
    }
    public resume(): this {
        return this;
    }
    public pause(): this {
        return this;
    }
    public readonly output = {
        write: (text: string): boolean => {
            this.events.push(`write:${JSON.stringify(text)}`);
            return true;
        },
    };
}

void test("echo is off before the prompt appears; the code is read without echo", async () => {
    const tty = new FakeTty();
    const signals = new EventEmitter();
    const line = readHiddenLine(tty, tty.output, "Code: ", AbortSignal.timeout(5000), signals);
    assert.deepEqual(tty.events, ["raw:true", 'write:"Code: "']);
    tty.emit("data", Buffer.from("secret-cod"));
    tty.emit("data", "x\u007fe#state-value");
    tty.emit("data", "\r");
    assert.equal(await line, "secret-code#state-value");
    assert.deepEqual(tty.events, ["raw:true", 'write:"Code: "', "raw:false", 'write:"\\n"']);
    assert.equal(tty.listenerCount("data"), 0);
    for (const name of ["SIGHUP", "SIGQUIT", "SIGTERM"]) assert.equal(signals.listenerCount(name), 0);
});

void test("Ctrl-C, the abort signal and SIGHUP/SIGQUIT/SIGTERM end the read and restore the terminal", async () => {
    const ctrlC = new FakeTty();
    const pending = readHiddenLine(ctrlC, ctrlC.output, "", AbortSignal.timeout(5000), new EventEmitter());
    ctrlC.emit("data", "abc\u0003");
    await assert.rejects(pending, { message: "input_aborted" });
    assert.equal(ctrlC.raw, false);

    const stop = new AbortController();
    const aborted = new FakeTty();
    const waiting = readHiddenLine(aborted, aborted.output, "", stop.signal, new EventEmitter());
    stop.abort();
    await assert.rejects(waiting, { message: "input_aborted" });
    assert.equal(aborted.raw, false);

    for (const name of ["SIGHUP", "SIGQUIT", "SIGTERM"] as const) {
        const tty = new FakeTty();
        const signals = new EventEmitter();
        // A signal that never aborts: only the termination signal may end this read.
        const read = readHiddenLine(tty, tty.output, "", new AbortController().signal, signals);
        tty.emit("data", "half-typed");
        signals.emit(name);
        const outcome = await Promise.race([
            read.then(
                () => "resolved",
                (error: Error) => error.message,
            ),
            new Promise((resolve) => setTimeout(() => resolve("still reading"), 500)),
        ]);
        assert.equal(outcome, "input_aborted", name);
        assert.equal(tty.raw, false, name);
        for (const other of ["SIGHUP", "SIGQUIT", "SIGTERM"]) assert.equal(signals.listenerCount(other), 0);
    }
});
