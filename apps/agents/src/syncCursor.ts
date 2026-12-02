/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import type { IFilterInfo, IStorageProvider } from "matrix-bot-sdk";

/** The device file's shape, as the SDK's `SimpleFsStorageProvider` (and an earlier binary) writes it. */
export function matrixFileDefaults(): Record<string, unknown> {
    return { syncToken: null, filter: null, appserviceUsers: {}, appserviceTransactions: {}, kvStore: {} };
}

/** The device file, or undefined when absent. An unreadable or malformed file throws `matrix_json_unreadable`. */
export function readMatrixFile(file: string): Record<string, unknown> | undefined {
    let text: string;
    try {
        text = fs.readFileSync(file, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw new Error("matrix_json_unreadable");
    }
    try {
        const data: unknown = JSON.parse(text);
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not_an_object");
        return data as Record<string, unknown>;
    } catch {
        throw new Error("matrix_json_unreadable");
    }
}

/** The file operations of an atomic replacement; a test can make one fail. */
export interface MatrixFileIo {
    openSync: typeof fs.openSync;
    writeSync: (fd: number, data: Buffer) => number;
    fsyncSync: typeof fs.fsyncSync;
    closeSync: typeof fs.closeSync;
    renameSync: typeof fs.renameSync;
    unlinkSync: typeof fs.unlinkSync;
}

const nodeIo: MatrixFileIo = {
    openSync: fs.openSync,
    writeSync: (fd, data) => fs.writeSync(fd, data),
    fsyncSync: fs.fsyncSync,
    closeSync: fs.closeSync,
    renameSync: fs.renameSync,
    unlinkSync: fs.unlinkSync,
};

/**
 * Replace the device file atomically: a new temporary file (exclusive, 0600) in the same directory, written in full
 * and fsynced, then renamed over the path, and the directory fsynced. On any error the previous file stays as it was.
 */
export function writeMatrixFile(file: string, data: Record<string, unknown>, io: MatrixFileIo = nodeIo): void {
    const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
    const fd = io.openSync(temporary, "wx", 0o600);
    try {
        const bytes = Buffer.from(JSON.stringify(data, null, 2));
        let written = 0;
        while (written < bytes.length) written += io.writeSync(fd, bytes.subarray(written));
        io.fsyncSync(fd);
    } catch (error) {
        io.closeSync(fd);
        io.unlinkSync(temporary);
        throw error;
    }
    io.closeSync(fd);
    try {
        io.renameSync(temporary, file);
    } catch (error) {
        io.unlinkSync(temporary);
        throw error;
    }
    const directory = fs.openSync(path.dirname(file), "r");
    try {
        fs.fsyncSync(directory);
    } finally {
        fs.closeSync(directory);
    }
}

/** Where this binary keeps each device's sync cursor (agents.sqlite). */
export interface SyncCursorStore {
    syncCursor(agentId: string): string | null | undefined;
    saveSyncCursor(agentId: string, token: string | null): void;
}

/**
 * The device's storage. Its sync cursor lives in agents.sqlite with the owner and room cursors; matrix.json keeps the
 * filter, the key-value store and a copy of the cursor for an earlier binary, always replaced atomically. The file is
 * read once: before the first save in agents.sqlite its cursor counts; afterwards an unreadable file is only logged
 * and replaced at the next write, so it never stops the device from starting.
 */
export class AgentSyncStorage implements IStorageProvider {
    private readonly file: string;
    private readonly agents: SyncCursorStore;
    private readonly agentId: string;
    private readonly io: MatrixFileIo;
    private data: Record<string, unknown>;

    public constructor(file: string, store: SyncCursorStore, agentId: string, io: MatrixFileIo = nodeIo) {
        this.file = file;
        this.agents = store;
        this.agentId = agentId;
        this.io = io;
        let data: Record<string, unknown> | undefined;
        try {
            data = readMatrixFile(file);
        } catch (error) {
            if (store.syncCursor(agentId) === undefined) throw error;
            console.error("matrix_json_unreadable");
        }
        this.data = { ...matrixFileDefaults(), ...data };
    }

    public getSyncToken(): string | null {
        const saved = this.agents.syncCursor(this.agentId);
        if (saved !== undefined) return saved;
        return typeof this.data.syncToken === "string" ? this.data.syncToken : null;
    }

    public setSyncToken(token: string | null): void {
        this.agents.saveSyncCursor(this.agentId, token);
        this.mirror(token);
    }

    /** The cursor's copy in matrix.json, read only by an earlier binary; a failed write never blocks sync. */
    public mirror(token: string | null): void {
        try {
            this.replace({ ...this.data, syncToken: token });
        } catch {
            // agents.sqlite holds the cursor this binary uses; the previous file stays whole.
        }
    }

    public getFilter(): IFilterInfo {
        return this.data.filter as IFilterInfo;
    }

    public setFilter(filter: IFilterInfo): void {
        this.replace({ ...this.data, filter });
    }

    public readValue(key: string): string | undefined {
        return (this.data.kvStore as Record<string, string> | undefined)?.[key];
    }

    public storeValue(key: string, value: string): void {
        this.replace({ ...this.data, kvStore: { ...(this.data.kvStore as object), [key]: value } });
    }

    /** The in-memory copy changes only after the file was replaced. */
    private replace(next: Record<string, unknown>): void {
        writeMatrixFile(this.file, next, this.io);
        this.data = next;
    }
}
