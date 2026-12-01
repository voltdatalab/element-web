/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/** The parts of a TTY input stream the hidden reader needs. */
export interface RawInput {
    setRawMode(mode: boolean): unknown;
    on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
    removeListener(event: "data", listener: (chunk: Buffer | string) => void): unknown;
    resume(): unknown;
    pause(): unknown;
}

/** Where termination signals arrive (the process, or a stand-in in tests). */
export interface SignalSource {
    once(signal: NodeJS.Signals, listener: () => void): unknown;
    removeListener(signal: NodeJS.Signals, listener: () => void): unknown;
}

/** Signals that would otherwise end the process with the terminal still in raw mode. */
const TERMINATING: NodeJS.Signals[] = ["SIGHUP", "SIGQUIT", "SIGTERM"];

/**
 * Read one line from a TTY without echoing it, so a pasted secret never reaches the terminal output (or a container
 * log capturing it). Raw mode, which turns echo off, is entered before the prompt is written. Only the prompt and a
 * final newline are written. Ctrl-C, Ctrl-D on an empty line, the abort signal and SIGHUP/SIGQUIT/SIGTERM end the
 * read; every exit restores the terminal.
 */
export function readHiddenLine(
    input: RawInput,
    output: { write(text: string): unknown },
    prompt: string,
    signal: AbortSignal,
    signals: SignalSource = process,
): Promise<string> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new Error("input_aborted"));
        let line = "";
        let done = false;
        const finish = (error?: Error): void => {
            if (done) return;
            done = true;
            input.removeListener("data", onData);
            signal.removeEventListener("abort", onTerminate);
            for (const name of TERMINATING) signals.removeListener(name, onTerminate);
            input.setRawMode(false);
            input.pause();
            output.write("\n");
            if (error) reject(error);
            else resolve(line);
        };
        const onTerminate = (): void => finish(new Error("input_aborted"));
        const onData = (chunk: Buffer | string): void => {
            for (const char of chunk.toString()) {
                if (char === "\r" || char === "\n") return finish();
                if (char === "\u0003" || (char === "\u0004" && line === "")) return finish(new Error("input_aborted"));
                if (char === "\u007f" || char === "\b") line = line.slice(0, -1);
                else if (char >= " ") line += char;
            }
        };
        input.setRawMode(true);
        for (const name of TERMINATING) signals.once(name, onTerminate);
        signal.addEventListener("abort", onTerminate, { once: true });
        input.on("data", onData);
        output.write(prompt);
        input.resume();
    });
}
