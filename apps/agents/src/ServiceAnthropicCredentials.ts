/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, type Stats } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type {
    AuthOperationOptions,
    CredentialInfo,
    CredentialStore,
    OAuthCredential,
    OAuthCredentials,
} from "@earendil-works/pi-ai";
import {
    AnthropicOAuthRejected,
    AnthropicRefreshNotSent,
    isRefreshToken,
    isSubscriptionAccessToken,
    OAUTH_MARGIN_MS,
    refreshServiceAnthropic,
} from "./anthropicRefresh.ts";
import { CredentialAlreadyInstalled } from "./ServiceCodexCredentials.ts";

const provider = "anthropic";
const invalid = (): Error => new Error("model_credential_invalid");
const pathInvalid = (): Error => new Error("model_credential_path_invalid");
const persistFailed = (): Error => new Error("model_credential_persist_failed");
const unconfirmed = (): Error => new Error("model_credential_renewal_unconfirmed");
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/**
 * The single durable record. `active` holds the login; `renewing` replaces it before a refresh POST and holds no
 * token, only the fingerprint of the refresh token being spent. A `renewing` record is never a usable credential.
 */
type Active = { state: "active"; access: string; refresh?: string; expires: number };
type StoredRecord = Active | { state: "renewing"; from: string; since: number };

function activeRecord(value: OAuthCredentials): Active {
    if (
        !isSubscriptionAccessToken(value.access) ||
        (value.refresh !== "" && !isRefreshToken(value.refresh)) ||
        !Number.isSafeInteger(value.expires) ||
        value.expires <= 0
    )
        throw invalid();
    return {
        state: "active",
        access: value.access,
        ...(value.refresh ? { refresh: value.refresh } : {}),
        expires: value.expires,
    };
}

function parseRecord(value: unknown): StoredRecord {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
    const fields = value as Record<string, unknown>;
    if (fields.state === "renewing") {
        if (typeof fields.from !== "string" || !/^[0-9a-f]{64}$/u.test(fields.from)) throw invalid();
        if (typeof fields.since !== "number" || !Number.isSafeInteger(fields.since)) throw invalid();
        return { state: "renewing", from: fields.from, since: fields.since };
    }
    if (fields.state !== "active" || ("refresh" in fields && typeof fields.refresh !== "string")) throw invalid();
    return activeRecord({
        access: fields.access as string,
        refresh: (fields.refresh as string | undefined) ?? "",
        expires: fields.expires as number,
    });
}

/** Pi needs a refresh string; an empty one means "no refresh token: log in again at expiry". */
function credentialOf(record: Active): OAuthCredential {
    return { type: "oauth", access: record.access, refresh: record.refresh ?? "", expires: record.expires };
}

/** Absolute, normalized, with no `.` or `..` component. */
function plainPath(file: string): string {
    if (!path.isAbsolute(file) || path.normalize(file) !== file || file.split(path.sep).some((p) => p === ".."))
        throw pathInvalid();
    return file;
}

/** Refuse a symbolic link in any existing component, checked from the root in order. */
function assertNoLinks(file: string): void {
    let current = path.parse(file).root;
    for (const part of file.split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        const info = lstatSync(current, { throwIfNoEntry: false });
        if (!info) return;
        if (info.isSymbolicLink()) throw pathInvalid();
    }
}

/** Only ENOENT means absent; any other failure to look is a closed failure, never an empty store. */
async function absentOrStat(file: string): Promise<Stats | undefined> {
    try {
        return await lstat(file);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw invalid();
    }
}

function within(child: string, parent: string): boolean {
    const relative = path.relative(parent, child);
    return (
        relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
}

/** Codex credential locations this store must never share: private directories and single files. */
export interface CodexCredentialPaths {
    directories: string[];
    files: string[];
}

/**
 * Store for one service-owned Anthropic subscription login on a private Linux volume: one record, replaced atomically
 * under an exclusive lock. The store itself decides and performs each refresh, so the record is `renewing` around
 * exactly one POST and only a conclusive outcome makes it `active` again.
 */
export class ServiceAnthropicCredentials implements CredentialStore {
    private readonly file: string;
    private readonly directory: string;
    private readonly volume: string;
    private readonly refresh: typeof refreshServiceAnthropic;

    /**
     * Paths must be plain and free of links. The private directory must not be inside a Codex credential directory or
     * contain one, nor contain a Codex credential file.
     */
    public constructor(
        file: string,
        codex: CodexCredentialPaths = { directories: [], files: [] },
        refresh = refreshServiceAnthropic,
    ) {
        this.file = plainPath(file);
        this.directory = path.dirname(this.file);
        this.volume = path.dirname(this.directory);
        this.refresh = refresh;
        const directories = codex.directories.map(plainPath);
        const files = codex.files.map(plainPath);
        for (const checked of [this.file, ...directories, ...files]) assertNoLinks(checked);
        if (
            directories.some((other) => within(this.directory, other) || within(other, this.directory)) ||
            files.some((other) => within(other, this.directory))
        )
            throw pathInvalid();
    }

    /** Use the same path resolution in the service and in the operator login. */
    public static fromEnv(env: NodeJS.ProcessEnv): ServiceAnthropicCredentials {
        // Same values as ServiceCodexCredentials.fromEnv, including its activation marker directory. Codex resolves an
        // empty legacy path (as Compose passes it) against the working directory.
        const codex = path.dirname(env.PI_CODEX_OAUTH_FILE ?? "/data/codex-service/oauth.json");
        const legacy = env.PI_CODEX_ACCESS_FILE ?? "/data/codex-access.json";
        return new ServiceAnthropicCredentials(env.PI_ANTHROPIC_OAUTH_FILE || "/data/anthropic-service/oauth.json", {
            directories: [codex, `${codex}.initialized`],
            files: [legacy === "" ? process.cwd() : legacy],
        });
    }

    private async locked<T>(action: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
        assertNoLinks(this.file);
        const volume = await open(this.volume, directoryFlags);
        try {
            // The descriptor must be the directory the checked path names, not one swapped in meanwhile.
            const same = async (): Promise<void> => {
                const [held, named] = [await volume.stat(), await lstat(this.volume)];
                if (held.dev !== named.dev || held.ino !== named.ino) throw pathInvalid();
                assertNoLinks(this.file);
            };
            await same();
            // flock(1) locks the inherited open file description; the kernel releases it even on process death.
            await new Promise<void>((done, reject) => {
                const lock = spawn("/usr/bin/flock", ["-x", "-w", "30", "3"], {
                    env: {},
                    stdio: ["ignore", "ignore", "ignore", volume.fd],
                    signal: options?.signal,
                });
                lock.once("error", reject);
                lock.once("close", (code) => (code === 0 ? done() : reject(new Error("model_credential_lock_failed"))));
            });
            options?.signal?.throwIfAborted();
            // Again after waiting for the lock, before anything is read or written.
            await same();
            return await action();
        } finally {
            await volume.close();
        }
    }

    private async load(): Promise<StoredRecord | undefined> {
        assertNoLinks(this.file);
        const dir = await absentOrStat(this.directory);
        if (!dir) return undefined;
        if (!dir.isDirectory() || (Number(dir.mode) & 0o777) !== 0o700 || dir.uid !== process.getuid?.())
            throw invalid();
        const info = await absentOrStat(this.file);
        if (!info) return undefined;
        if (
            !info.isFile() ||
            info.uid !== process.getuid?.() ||
            info.nlink !== 1 ||
            (Number(info.mode) & 0o777) !== 0o600
        )
            throw invalid();
        const handle = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
            throw invalid();
        });
        let record: StoredRecord;
        try {
            record = parseRecord(JSON.parse(await handle.readFile("utf8")));
        } catch {
            await handle.close();
            throw invalid();
        }
        try {
            // A writer killed between its rename and its directory sync leaves an `active` record that may not be
            // durable. Confirm it under the lock before any use; until then it is not usable.
            if (record.state === "active") {
                await handle.sync();
                await this.syncDirectory();
            }
        } catch {
            throw persistFailed();
        } finally {
            await handle.close();
        }
        return record;
    }

    private async syncDirectory(): Promise<void> {
        const dir = await open(this.directory, directoryFlags);
        try {
            await dir.sync();
        } finally {
            await dir.close();
        }
    }

    /** Write a record next to the store file, synced, ready to replace it. */
    private async stage(record: StoredRecord): Promise<string> {
        const tmp = `${this.file}.${randomUUID()}.tmp`;
        const file = await open(tmp, "wx", 0o600);
        // Any failure, including the close, removes the temporary file: it may hold a credential.
        try {
            try {
                await file.writeFile(JSON.stringify(record));
                await file.sync();
            } finally {
                await file.close();
            }
        } catch (error) {
            await unlink(tmp).catch(() => undefined);
            throw error;
        }
        return tmp;
    }

    /** Replace the record with a staged one; returns only after the directory entry is synced. */
    private async commit(tmp: string): Promise<void> {
        try {
            assertNoLinks(this.file);
            await rename(tmp, this.file);
        } catch (error) {
            await unlink(tmp).catch(() => undefined);
            throw error;
        }
        await this.syncDirectory();
    }

    /** Replace the record atomically; returns only after the file and its directory entry are synced. */
    private async write(record: StoredRecord): Promise<void> {
        await this.commit(await this.stage(record));
    }

    /** Remove the record: one unlink and a directory sync. */
    private async remove(): Promise<void> {
        assertNoLinks(this.file);
        await unlink(this.file).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
        });
        await this.syncDirectory();
    }

    /** Explicit operator login. Any record, `active` or `renewing`, wins: a replacement moves it away first. */
    public async installLogin(credentials: OAuthCredentials): Promise<void> {
        const record = activeRecord(credentials);
        if (!record.refresh) throw invalid();
        await this.locked(async () => {
            if (await this.load()) throw new CredentialAlreadyInstalled();
            await mkdir(this.directory, { recursive: true, mode: 0o700 });
            const volume = await open(this.volume, directoryFlags);
            try {
                await volume.sync();
            } finally {
                await volume.close();
            }
            // A new or left-over directory must still be private, and still empty, before the token is written.
            if (await this.load()) throw new CredentialAlreadyInstalled();
            await this.write(record);
        });
    }

    /** The usable credential. A `renewing` record fails closed in every process until a new login. */
    public async read(id: string, options?: AuthOperationOptions): Promise<OAuthCredential | undefined> {
        if (id !== provider) return undefined;
        return this.locked(async () => {
            const record = await this.load();
            if (record?.state === "renewing") throw unconfirmed();
            return record && credentialOf(record);
        }, options);
    }

    public async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
        return (await this.read(provider, options)) ? [{ providerId: provider, type: "oauth" }] : [];
    }

    /**
     * Pi calls this only to refresh. Its callback would just check the expiry and call `oauth.refresh`; the store does
     * both itself under the lock, so it knows exactly when the one POST happens. The callback is not called.
     */
    public async modify(
        id: string,
        _fn: Parameters<CredentialStore["modify"]>[1],
        options?: AuthOperationOptions,
    ): Promise<OAuthCredential | undefined> {
        if (id !== provider) throw new Error("model_provider_not_supported");
        return this.locked(async () => {
            const record = await this.load();
            if (!record) return undefined;
            if (record.state === "renewing") throw unconfirmed();
            const current = credentialOf(record);
            // Another process may already have refreshed it.
            if (current.expires - OAUTH_MARGIN_MS > Date.now()) return current;
            if (!record.refresh) throw new Error("model_credential_login_required");
            const from = createHash("sha256").update(record.refresh).digest("hex");
            const since = Date.now();
            try {
                await this.write({ state: "renewing", from, since });
            } catch {
                // No POST happened, so putting the login back is safe. If that fails too, the record fails closed.
                await this.write(record).catch(() => undefined);
                throw persistFailed();
            }
            let next: OAuthCredential;
            try {
                next = await this.refresh(current, AbortSignal.timeout(15_000));
            } catch (error) {
                // Only a proven unsent request restores the login; a dead token (400 `invalid_grant`) removes it.
                const revoked = error instanceof AnthropicOAuthRejected && error.reason === "revoked";
                if (!revoked && !(error instanceof AnthropicRefreshNotSent)) throw unconfirmed();
                try {
                    if (revoked) await this.remove();
                    else await this.write(record);
                } catch {
                    throw persistFailed();
                }
                throw new Error(revoked ? "anthropic_oauth_revoked" : "model_credential_refresh_failed");
            }
            const received = activeRecord(next);
            // A 200 that hands back the very refresh token just sent proves nothing about it: keep only the access
            // token, as for a response without `refresh_token`, so that value is never sent again.
            const { refresh: returned, ...withoutRefresh } = received;
            const renewed: Active = returned === record.refresh ? withoutRefresh : received;
            // Stage the rollback first: if the new record's directory sync fails after its rename, put `renewing`
            // back before the lock is released, so no process sees an `active` record that may not be durable.
            let rollback: string | undefined;
            try {
                rollback = await this.stage({ state: "renewing", from, since });
                await this.write(renewed);
            } catch {
                if (rollback) await this.commit(rollback).catch(() => undefined);
                throw unconfirmed();
            }
            await unlink(rollback).catch(() => undefined);
            return credentialOf(renewed);
        }, options);
    }

    public async delete(id: string, options?: AuthOperationOptions): Promise<void> {
        if (id !== provider) return;
        await this.locked(async () => {
            if (await this.load()) await this.remove();
        }, options);
    }
}

/** Install a completed operator login without consulting any ambient credential. */
export async function installServiceAnthropicLogin(credentials: OAuthCredentials): Promise<void> {
    await ServiceAnthropicCredentials.fromEnv(process.env).installLogin(credentials);
}
