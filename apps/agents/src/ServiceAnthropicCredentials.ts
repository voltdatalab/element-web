/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, readlinkSync } from "node:fs";
import { lstat, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type {
    AuthOperationOptions,
    CredentialInfo,
    CredentialStore,
    OAuthCredential,
    OAuthCredentials,
} from "@earendil-works/pi-ai";
import { AnthropicOAuthRejected, AnthropicRefreshNotSent, refreshPostStarted } from "./anthropicRefresh.ts";
import { CredentialAlreadyInstalled } from "./ServiceCodexCredentials.ts";

const provider = "anthropic";
const invalid = (): Error => new Error("model_credential_invalid");
const persistFailed = (): Error => new Error("model_credential_persist_failed");
const unconfirmed = (): Error => new Error("model_credential_renewal_unconfirmed");

/** Identifies the refresh token a renewal started from, without writing that token again. */
function fingerprint(refresh: string): string {
    return createHash("sha256").update(refresh).digest("hex");
}

/**
 * A renewal recorded on disk before its POST: the fingerprint of the refresh token it spends and, once received, the
 * new credential. While it exists, no process reuses or removes the old token.
 */
interface Renewal {
    from: string;
    value?: OAuthCredential;
}

/**
 * Rotations this process received but could not write even into the renewal marker, by file. Only this process can
 * still finish them; the marker makes every other process refuse the old token meanwhile.
 */
const unsaved = new Map<string, { from: string; value: OAuthCredential }>();

async function metadata(file: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
    try {
        return await lstat(file);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw invalid();
    }
}

/** Pi 1.5.2 sends a token as a subscription Bearer only when it carries the `sk-ant-oat` marker. */
function credential(value: unknown): OAuthCredential {
    if (
        !value ||
        typeof value !== "object" ||
        !("access" in value) ||
        typeof value.access !== "string" ||
        !value.access.startsWith("sk-ant-oat") ||
        /\s/u.test(value.access) ||
        !("refresh" in value) ||
        typeof value.refresh !== "string" ||
        !value.refresh ||
        /\s/u.test(value.refresh) ||
        !("expires" in value) ||
        typeof value.expires !== "number" ||
        !Number.isSafeInteger(value.expires) ||
        value.expires <= 0 ||
        ("type" in value && value.type !== "oauth")
    )
        throw invalid();
    return { type: "oauth", access: value.access, refresh: value.refresh, expires: value.expires };
}

/**
 * Absolute path with every symbolic link resolved, including a dangling one whose target does not exist yet, so a
 * link or `..` cannot hide nesting. Missing components are kept as written.
 */
function canonical(target: string, hops = 0): string {
    const absolute = path.resolve(target);
    const parts = absolute.split(path.sep).filter(Boolean);
    let current = path.parse(absolute).root;
    for (const [index, part] of parts.entries()) {
        const next = path.join(current, part);
        let info;
        try {
            info = lstatSync(next);
        } catch (error) {
            if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
            return path.join(next, ...parts.slice(index + 1));
        }
        if (info.isSymbolicLink()) {
            if (hops >= 40) throw new Error("model_credential_path_invalid");
            return canonical(path.join(path.resolve(current, readlinkSync(next)), ...parts.slice(index + 1)), hops + 1);
        }
        current = next;
    }
    return current;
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

async function openDirectory(directory: string): Promise<FileHandle> {
    return open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

/**
 * Store for one service-owned Anthropic subscription login on a private Linux volume. The refresh token is single use:
 * a renewal is recorded in `<file>.renewing` before its POST and the marker is removed only after the new credential
 * and its directory entry are durable.
 */
export class ServiceAnthropicCredentials implements CredentialStore {
    private readonly file: string;
    private readonly directory: string;
    private readonly renewal: string;

    /**
     * The private directory must not be inside a Codex credential directory or contain one, nor contain a Codex
     * credential file. Paths are compared canonically, so a link or `..` cannot hide either nesting.
     */
    public constructor(file: string, codex: CodexCredentialPaths = { directories: [], files: [] }) {
        if (!path.isAbsolute(file)) throw new Error("model_credential_path_invalid");
        const directory = canonical(path.dirname(file));
        if (
            codex.directories.map(canonical).some((other) => within(directory, other) || within(other, directory)) ||
            codex.files.map(canonical).some((other) => within(other, directory))
        )
            throw new Error("model_credential_path_invalid");
        this.file = path.resolve(file);
        this.directory = path.dirname(this.file);
        this.renewal = `${this.file}.renewing`;
    }

    /** Use the same path resolution in the service and in the operator login. */
    public static fromEnv(env: NodeJS.ProcessEnv): ServiceAnthropicCredentials {
        // Same resolution as ServiceCodexCredentials.fromEnv, including its activation marker directory.
        const codex = path.dirname(path.resolve(env.PI_CODEX_OAUTH_FILE ?? "/data/codex-service/oauth.json"));
        return new ServiceAnthropicCredentials(env.PI_ANTHROPIC_OAUTH_FILE || "/data/anthropic-service/oauth.json", {
            directories: [codex, `${codex}.initialized`],
            files: [env.PI_CODEX_ACCESS_FILE ?? "/data/codex-access.json"],
        });
    }

    private async locked<T>(action: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
        const volume = await openDirectory(path.dirname(this.directory));
        try {
            // flock(1) locks the inherited open file description. Our descriptor holds it through
            // the POST and durable rename; the kernel releases it even on process death.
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
            return await action();
        } finally {
            await volume.close();
        }
    }

    /** Contents of a private regular file of this process, or undefined if absent. */
    private async readPrivate(file: string): Promise<unknown> {
        const info = await metadata(file);
        if (!info) return undefined;
        if (
            !info.isFile() ||
            info.uid !== process.getuid?.() ||
            info.nlink !== 1 ||
            (Number(info.mode) & 0o777) !== 0o600
        )
            throw invalid();
        const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            return JSON.parse(await handle.readFile("utf8"));
        } catch {
            throw invalid();
        } finally {
            await handle.close();
        }
    }

    private async state(): Promise<OAuthCredential | undefined> {
        const dir = await metadata(this.directory);
        if (!dir) return undefined;
        if (!dir.isDirectory() || (Number(dir.mode) & 0o777) !== 0o700 || dir.uid !== process.getuid?.())
            throw invalid();
        const value = await this.readPrivate(this.file);
        return value === undefined ? undefined : credential(value);
    }

    private async readRenewal(): Promise<Renewal | undefined> {
        const value = await this.readPrivate(this.renewal);
        if (value === undefined) return undefined;
        if (!value || typeof value !== "object" || !("from" in value) || typeof value.from !== "string")
            throw invalid();
        if (!/^[0-9a-f]{64}$/u.test(value.from)) throw invalid();
        return "value" in value ? { from: value.from, value: credential(value.value) } : { from: value.from };
    }

    private async syncDirectory(): Promise<void> {
        const dir = await openDirectory(this.directory);
        try {
            await dir.sync();
        } finally {
            await dir.close();
        }
    }

    /** Replace `destination` atomically; returns only after the file and its directory entry are synced. */
    private async writeDurably(destination: string, text: string): Promise<void> {
        const tmp = `${this.file}.${randomUUID()}.tmp`;
        let created = false;
        try {
            const file = await open(tmp, "wx", 0o600);
            created = true;
            try {
                await file.writeFile(text);
                await file.sync();
            } finally {
                await file.close();
            }
            await rename(tmp, destination);
            created = false;
            await this.syncDirectory();
        } finally {
            if (created) await unlink(tmp);
        }
    }

    private async clearRenewal(): Promise<void> {
        await unlink(this.renewal).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
        });
        await this.syncDirectory();
    }

    /**
     * Make a received credential durable: first in the marker, so any process can recover it, then in the store file.
     * The marker goes only after both writes and their directory syncs succeeded.
     */
    private async complete(from: string, value: OAuthCredential, recorded: boolean): Promise<void> {
        if (!recorded) {
            try {
                await this.writeDurably(this.renewal, JSON.stringify({ from, value }));
            } catch {
                unsaved.set(this.file, { from, value });
                throw persistFailed();
            }
        }
        unsaved.delete(this.file);
        try {
            await this.writeDurably(this.file, JSON.stringify(value));
            await this.clearRenewal();
        } catch {
            throw persistFailed();
        }
    }

    /** The credential to use, after finishing an earlier renewal. Never the token an unconfirmed renewal spent. */
    private async current(): Promise<OAuthCredential | undefined> {
        const stored = await this.state();
        const renewal = await this.readRenewal();
        if (!renewal) {
            unsaved.delete(this.file);
            return stored;
        }
        const pending = unsaved.get(this.file);
        const value = renewal.value ?? (pending?.from === renewal.from ? pending.value : undefined);
        // The issuer may already have consumed the stored refresh token and the new one is unknown here.
        if (!value) throw unconfirmed();
        if (stored && fingerprint(stored.refresh) !== renewal.from && stored.refresh !== value.refresh) throw invalid();
        await this.complete(renewal.from, value, !!renewal.value);
        return value;
    }

    /** Explicit operator login. An already-installed login wins competing attempts. */
    public async installLogin(credentials: OAuthCredentials): Promise<void> {
        const value = credential(credentials);
        await this.locked(async () => {
            if (await this.state()) throw new CredentialAlreadyInstalled();
            const renewal = await this.readRenewal();
            // A renewal that carries its new credential is a recoverable login, not an empty store.
            if (renewal?.value) throw new CredentialAlreadyInstalled();
            await mkdir(this.directory, { recursive: true, mode: 0o700 });
            const volume = await openDirectory(path.dirname(this.directory));
            try {
                await volume.sync();
            } finally {
                await volume.close();
            }
            // A new or left-over directory must still be private before the token is written.
            await this.state();
            // An unconfirmed renewal of a login that is gone would otherwise block the new one.
            if (renewal) await this.clearRenewal();
            await this.writeDurably(this.file, JSON.stringify(value));
            unsaved.delete(this.file);
        });
    }

    public async read(id: string, options?: AuthOperationOptions): Promise<OAuthCredential | undefined> {
        if (id !== provider) return undefined;
        return this.locked(() => this.current(), options);
    }

    public async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
        return (await this.read(provider, options)) ? [{ providerId: provider, type: "oauth" }] : [];
    }

    public async modify(
        id: string,
        fn: Parameters<CredentialStore["modify"]>[1],
        options?: AuthOperationOptions,
    ): Promise<OAuthCredential | undefined> {
        if (id !== provider) throw new Error("model_provider_not_supported");
        return this.locked(async () => {
            const current = await this.current();
            if (!current) return undefined;
            const from = fingerprint(current.refresh);
            // Before any POST: from here on, no process reuses or removes this refresh token until the outcome is on disk.
            try {
                await this.writeDurably(this.renewal, JSON.stringify({ from }));
            } catch {
                await this.clearRenewal().catch(() => undefined);
                throw persistFailed();
            }
            let next;
            try {
                next = await fn(current);
            } catch (error) {
                const cause = error instanceof Error ? error.cause : undefined;
                // Once the POST may have started, only a definitive refusal or a proven unsent request ends the
                // renewal. Anything else, including a worker or process failure, keeps the marker and the old token.
                if (
                    refreshPostStarted(current.refresh) &&
                    !(cause instanceof AnthropicOAuthRejected) &&
                    !(cause instanceof AnthropicRefreshNotSent)
                )
                    throw unconfirmed();
                try {
                    if (cause instanceof AnthropicOAuthRejected && cause.reason === "revoked") await this.remove();
                    else await this.clearRenewal();
                } catch {
                    throw persistFailed();
                }
                if (cause instanceof AnthropicOAuthRejected) throw new Error(cause.message);
                // Native OAuth errors can carry the entire remote response in their cause.
                throw new Error("model_credential_refresh_failed");
            }
            if (next === undefined) {
                if (refreshPostStarted(current.refresh)) throw unconfirmed();
                try {
                    await this.clearRenewal();
                } catch {
                    throw persistFailed();
                }
                return current;
            }
            let value;
            try {
                value = credential(next);
            } catch {
                // A successful response without a usable credential has still spent the old token.
                throw unconfirmed();
            }
            await this.complete(from, value, false);
            return value;
        }, options);
    }

    public async delete(id: string, options?: AuthOperationOptions): Promise<void> {
        if (id !== provider) return;
        await this.locked(async () => {
            if (!(await this.state()) && !(await this.readRenewal())) return;
            await this.remove();
        }, options);
    }

    /** Remove the login and any renewal of it. */
    private async remove(): Promise<void> {
        unsaved.delete(this.file);
        for (const file of [this.file, this.renewal])
            await unlink(file).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") throw error;
            });
        await this.syncDirectory();
    }
}

/** Install a completed operator login without consulting any ambient credential. */
export async function installServiceAnthropicLogin(credentials: OAuthCredentials): Promise<void> {
    await ServiceAnthropicCredentials.fromEnv(process.env).installLogin(credentials);
}
