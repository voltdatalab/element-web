/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash, randomUUID } from "node:crypto";
import {
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    openSync,
    readSync,
    renameSync,
    unlinkSync,
    writeFileSync,
    writeSync,
} from "node:fs";
import path from "node:path";

/** Interval between counter changes while the writer awaits a DM reply. */
export const pulseInterval = 1000;

function slot(folder: string, agent: string, event: string): { file: string; tag: string } {
    if (!/^[a-z0-9-]+$/iu.test(agent)) throw new Error("invalid_agent_directory");
    const directory = path.join(folder, agent);
    if (!lstatSync(directory).isDirectory()) throw new Error("invalid_agent_directory");
    const db = lstatSync(path.join(folder, "agents.sqlite"), { bigint: true });
    if (!db.isFile()) throw new Error("invalid_store");
    return {
        file: path.join(directory, ".turn-activity"),
        tag: createHash("sha256")
            .update(JSON.stringify([String(db.dev), String(db.ino), agent, event]))
            .digest("hex"),
    };
}

// Diagnostics must never change whether a reply runs, including on storage errors.
function closeQuietly(fd: number): void {
    try {
        closeSync(fd);
    } catch {
        /* Nothing to recover. */
    }
}

/** Publish a private, disposable counter only for the lifetime of this reply callback. */
export function beginTurnActivity(folder: string, agent: string, event: string): (() => void) | undefined {
    let fd: number | undefined;
    let temporary: string | undefined;
    try {
        const { file, tag } = slot(folder, agent, event);
        const generation = randomUUID();
        const pending = `${file}.${generation}`;
        const held = openSync(pending, "wx", 0o600);
        fd = held;
        temporary = pending;
        const prefix = `${tag}:${generation}:`;
        const count = Buffer.alloc(4);
        count.writeUInt32BE(1);
        writeFileSync(held, Buffer.concat([Buffer.from(prefix), count]));
        renameSync(pending, file);
        temporary = undefined;
        const update = (value: number): void => {
            count.writeUInt32BE(value);
            try {
                writeSync(held, count, 0, count.length, prefix.length);
            } catch {
                /* No progress proof. */
            }
        };
        let sequence = 1;
        const pulse = setInterval(() => update(++sequence >>> 0), pulseInterval).unref();
        fd = undefined;
        return () => {
            clearInterval(pulse);
            update(0);
            closeQuietly(held);
        };
    } catch {
        return;
    } finally {
        if (fd !== undefined) closeQuietly(fd);
        if (temporary) {
            try {
                unlinkSync(temporary);
            } catch {
                /* Best effort only. */
            }
        }
    }
}

/** Sample only this database, agent and event. A single sample is never evidence of life. */
export function turnSample(
    folder: string,
    agent: string,
    event: string,
): { generation: string; count: number } | undefined {
    let fd: number | undefined;
    try {
        const { file, tag } = slot(folder, agent, event);
        fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        // 64 hex digest, colon, 36-byte UUID, colon, four-byte counter.
        const stat = fstatSync(fd, { bigint: true });
        const bytes = Buffer.alloc(106);
        if (
            !stat.isFile() ||
            stat.nlink !== 1n ||
            (stat.mode & 0o777n) !== 0o600n ||
            stat.size !== BigInt(bytes.length)
        )
            return;
        if (
            readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length ||
            !bytes.subarray(0, 65).equals(Buffer.from(`${tag}:`))
        )
            return;
        const count = bytes.readUInt32BE(102);
        if (count) return { generation: `${stat.dev}:${stat.ino}:${bytes.subarray(65, 102).toString("hex")}`, count };
    } catch {
        return;
    } finally {
        if (fd !== undefined) closeQuietly(fd);
    }
}
