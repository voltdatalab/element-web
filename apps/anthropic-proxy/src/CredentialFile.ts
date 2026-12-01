/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

/** A usable subscription login. `refresh` is null when Anthropic returned none: the login ends at `expires`. */
export interface ActiveCredential {
    version: 1;
    state: "active";
    access: string;
    refresh: string | null;
    /** Epoch milliseconds after which `access` is not used (Pi already subtracts its five-minute margin). */
    expires: number;
}

/** Why a login can no longer be used. The old refresh token is gone from the file and is never sent again. */
export type LoginRequiredReason = "refresh_rejected" | "refresh_unconfirmed" | "expired_without_refresh";

/** A spent login that only a new `login` replaces. */
export interface LoginRequired {
    version: 1;
    state: "login_required";
    reason: LoginRequiredReason;
}

/**
 * A refresh is in flight, or was when the process stopped. Written durably before the refresh request is sent and
 * holding no token: if the outcome is never recorded, the old refresh token is gone and only a new login helps.
 */
export interface Renewing {
    version: 1;
    state: "renewing";
}

export type CredentialRecord = ActiveCredential | LoginRequired | Renewing;

/** Identity of the file as last read or written; a different stamp means another writer changed it. */
export type Stamp = string;

/** A failure with a fixed code; never carries file content. */
export class CredentialFileError extends Error {
    public constructor(code: string) {
        super(code);
    }
}

const reasons = new Set<string>(["refresh_rejected", "refresh_unconfirmed", "expired_without_refresh"]);

/** Strictly decode a record; anything unexpected is invalid rather than guessed. */
export function decodeRecord(value: unknown): CredentialRecord {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new CredentialFileError("credential_invalid");
    const record = value as Record<string, unknown>;
    if (record.version !== 1) throw new CredentialFileError("credential_invalid");
    if (record.state === "renewing" && Object.keys(record).length === 2) return { version: 1, state: "renewing" };
    if (record.state === "login_required" && typeof record.reason === "string" && reasons.has(record.reason))
        return { version: 1, state: "login_required", reason: record.reason as LoginRequiredReason };
    if (
        record.state === "active" &&
        typeof record.access === "string" &&
        record.access.length > 0 &&
        (record.refresh === null || (typeof record.refresh === "string" && record.refresh.length > 0)) &&
        typeof record.expires === "number" &&
        Number.isSafeInteger(record.expires)
    )
        return {
            version: 1,
            state: "active",
            access: record.access,
            refresh: record.refresh,
            expires: record.expires,
        };
    throw new CredentialFileError("credential_invalid");
}

/**
 * The proxy's single credential file. Reads refuse links and files readable by others; writes are atomic (a private
 * temporary file, fsync, rename, fsync of the directory). The {@link StoreLock} makes the owner the only writer; the
 * stamp check is a second guard against an unexpected writer, not the exclusion itself.
 */
export class CredentialFile {
    public readonly path: string;

    public constructor(file: string) {
        this.path = file;
    }

    private async stamp(): Promise<Stamp | null> {
        try {
            const info = await stat(this.path, { bigint: true });
            return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw new CredentialFileError("credential_unreadable");
        }
    }

    /** The current record and its stamp, or undefined when no login was ever installed. */
    public async read(): Promise<{ record: CredentialRecord; stamp: Stamp } | undefined> {
        let handle;
        try {
            handle = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw new CredentialFileError("credential_unreadable");
        }
        try {
            const info = await handle.stat({ bigint: true });
            if (!info.isFile() || (Number(info.mode) & 0o077) !== 0)
                throw new CredentialFileError("credential_permissions_invalid");
            let parsed: unknown;
            try {
                parsed = JSON.parse(await handle.readFile("utf8"));
            } catch {
                throw new CredentialFileError("credential_invalid");
            }
            return {
                record: decodeRecord(parsed),
                stamp: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`,
            };
        } finally {
            await handle.close();
        }
    }

    /**
     * Atomically replace the file with `record`. `expected` is the stamp the caller last saw (null: the file must not
     * exist; undefined: the owner no longer knows it after a failed write and replaces whatever is there). Returns the
     * new stamp. When this resolves, the record is durable.
     */
    public async write(record: CredentialRecord, expected: Stamp | null | undefined): Promise<Stamp> {
        const directory = path.dirname(this.path);
        const temporary = path.join(directory, `.${path.basename(this.path)}.${randomUUID()}.tmp`);
        let created = false;
        try {
            await mkdir(directory, { recursive: true, mode: 0o700 });
            const handle = await open(
                temporary,
                constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
                0o600,
            );
            created = true;
            try {
                await handle.writeFile(JSON.stringify(record) + "\n", "utf8");
                await handle.sync();
            } finally {
                await handle.close();
            }
            // Checked last, right before the rename.
            if (expected !== undefined && (await this.stamp()) !== expected)
                throw new CredentialFileError("credential_changed");
            await rename(temporary, this.path);
            created = false;
            const dir = await open(directory, constants.O_RDONLY);
            try {
                await dir.sync();
            } finally {
                await dir.close();
            }
        } catch (error) {
            if (created) await unlink(temporary).catch(() => {});
            if (error instanceof CredentialFileError) throw error;
            throw new CredentialFileError("credential_write_failed");
        }
        const stamp = await this.stamp();
        if (stamp === null) throw new CredentialFileError("credential_write_failed");
        return stamp;
    }
}
