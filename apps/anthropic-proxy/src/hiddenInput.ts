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

/**
 * Read one line from a TTY in raw mode without echoing it, so a pasted secret never reaches the terminal output (or a
 * container log capturing it). Only the prompt and a final newline are written. Ctrl-C or the signal abort the read.
 */
export function readHiddenLine(
    input: RawInput,
    output: { write(text: string): unknown },
    prompt: string,
    signal: AbortSignal,
): Promise<string> {
    return new Promise((resolve, reject) => {
        let line = "";
        const finish = (error?: Error): void => {
            input.removeListener("data", onData);
            signal.removeEventListener("abort", onAbort);
            input.setRawMode(false);
            input.pause();
            output.write("\n");
            if (error) reject(error);
            else resolve(line);
        };
        const onAbort = (): void => finish(new Error("input_aborted"));
        const onData = (chunk: Buffer | string): void => {
            for (const char of chunk.toString()) {
                if (char === "\r" || char === "\n") return finish();
                if (char === "\u0003" || (char === "\u0004" && line === "")) return finish(new Error("input_aborted"));
                if (char === "\u007f" || char === "\b") line = line.slice(0, -1);
                else if (char >= " ") line += char;
            }
        };
        if (signal.aborted) return reject(new Error("input_aborted"));
        output.write(prompt);
        input.setRawMode(true);
        input.on("data", onData);
        signal.addEventListener("abort", onAbort, { once: true });
        input.resume();
    });
}
