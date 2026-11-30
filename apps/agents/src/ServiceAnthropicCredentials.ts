/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { lstat, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type {
    AuthOperationOptions,
    CredentialInfo,
    CredentialStore,
    OAuthCredential,
    OAuthCredentials,
} from "@earendil-works/pi-ai";
import { AnthropicOAuthRejected } from "./anthropicRefresh.ts";
import { CredentialAlreadyInstalled } from "./ServiceCodexCredentials.ts";

const provider = "anthropic";
const invalid = (): Error => new Error("model_credential_invalid");

/**
 * Rotated credentials whose write failed, by file. The refresh token is single use, so the replacement stays in this
 * process and is written first by the next locked operation. It is never handed to Pi before it is on disk.
 */
const unsaved = new Map<string, { replaces: string; value: OAuthCredential }>();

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

/** Absolute path through the real path of its nearest existing ancestor, so links and `..` cannot hide nesting. */
function canonical(target: string): string {
    const missing: string[] = [];
    let existing = path.resolve(target);
    for (;;) {
        try {
            return path.join(realpathSync(existing), ...missing);
        } catch (error) {
            if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
            const parent = path.dirname(existing);
            if (parent === existing) return path.resolve(target);
            missing.unshift(path.basename(existing));
            existing = parent;
        }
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

async function openDirectory(directory: string): Promise<FileHandle> {
    return open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

/** Store for one service-owned Anthropic subscription login on a private Linux volume. */
export class ServiceAnthropicCredentials implements CredentialStore {
    private readonly file: string;
    private readonly directory: string;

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

    private async state(): Promise<OAuthCredential | undefined> {
        const dir = await metadata(this.directory);
        if (!dir) return undefined;
        if (!dir.isDirectory() || (Number(dir.mode) & 0o777) !== 0o700 || dir.uid !== process.getuid?.())
            throw invalid();
        const info = await metadata(this.file);
        if (!info) return undefined;
        if (
            !info.isFile() ||
            info.uid !== process.getuid?.() ||
            info.nlink !== 1 ||
            (Number(info.mode) & 0o777) !== 0o600
        )
            throw invalid();
        const handle = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            return credential(JSON.parse(await handle.readFile("utf8")));
        } catch {
            throw invalid();
        } finally {
            await handle.close();
        }
    }

    /** The stored credential, after first writing a rotation whose earlier write failed. */
    private async current(): Promise<OAuthCredential | undefined> {
        const stored = await this.state();
        const pending = unsaved.get(this.file);
        if (!pending) return stored;
        // A newer login or a logout replaced the credential this rotation was derived from.
        if (stored?.refresh !== pending.replaces) {
            unsaved.delete(this.file);
            return stored;
        }
        try {
            await this.save(pending.value);
        } catch {
            throw new Error("model_credential_persist_failed");
        }
        unsaved.delete(this.file);
        return pending.value;
    }

    private async save(value: OAuthCredential): Promise<void> {
        const dir = await openDirectory(this.directory);
        const tmp = `${this.file}.${randomUUID()}.tmp`;
        let created = false;
        try {
            const file = await open(tmp, "wx", 0o600);
            created = true;
            try {
                await file.writeFile(JSON.stringify(value));
                await file.sync();
            } finally {
                await file.close();
            }
            await rename(tmp, this.file);
            created = false;
            await dir.sync();
        } finally {
            try {
                if (created) await unlink(tmp);
            } finally {
                await dir.close();
            }
        }
    }

    /** Explicit operator login. An already-installed login wins competing attempts. */
    public async installLogin(credentials: OAuthCredentials): Promise<void> {
        const value = credential(credentials);
        await this.locked(async () => {
            if (await this.state()) throw new CredentialAlreadyInstalled();
            await mkdir(this.directory, { recursive: true, mode: 0o700 });
            const volume = await openDirectory(path.dirname(this.directory));
            try {
                await volume.sync();
            } finally {
                await volume.close();
            }
            // A new or left-over directory must still be private before the token is written.
            await this.state();
            await this.save(value);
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
            let next;
            try {
                next = await fn(current);
            } catch (error) {
                const rejected = error instanceof Error ? error.cause : undefined;
                if (rejected instanceof AnthropicOAuthRejected) {
                    if (rejected.reason === "revoked") await this.remove();
                    throw new Error(rejected.message);
                }
                // Native OAuth errors can carry the entire remote response in their cause.
                throw new Error("model_credential_refresh_failed");
            }
            if (next === undefined) return current;
            const value = credential(next);
            try {
                await this.save(value);
            } catch {
                // The endpoint may already have consumed the old refresh token: keep the new one for a retry.
                unsaved.set(this.file, { replaces: current.refresh, value });
                throw new Error("model_credential_persist_failed");
            }
            return value;
        }, options);
    }

    public async delete(id: string, options?: AuthOperationOptions): Promise<void> {
        if (id !== provider) return;
        await this.locked(async () => {
            if (!(await this.state())) return;
            await this.remove();
        }, options);
    }

    private async remove(): Promise<void> {
        unsaved.delete(this.file);
        await unlink(this.file);
        const dir = await openDirectory(this.directory);
        try {
            await dir.sync();
        } finally {
            await dir.close();
        }
    }
}

/** Install a completed operator login without consulting any ambient credential. */
export async function installServiceAnthropicLogin(credentials: OAuthCredentials): Promise<void> {
    await ServiceAnthropicCredentials.fromEnv(process.env).installLogin(credentials);
}
