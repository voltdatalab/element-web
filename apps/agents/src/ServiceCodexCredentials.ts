/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type {
    AuthOperationOptions,
    CredentialInfo,
    CredentialStore,
    OAuthCredential,
    OAuthCredentials,
} from "@earendil-works/pi-ai";
import { CodexAccessCredentials } from "./CodexAccessCredentials.ts";
import { CodexRefreshRevoked } from "./codexRefresh.ts";

/** The locked store refused to replace an installed service identity. */
export class CredentialAlreadyInstalled extends Error {
    public constructor() {
        super("model_credential_already_installed");
    }
}

const provider = "openai-codex";
const invalid = (): Error => new Error("model_credential_invalid");

async function metadata(path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
    try {
        return await lstat(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw invalid();
    }
}

function credential(value: unknown): OAuthCredential {
    if (
        !value ||
        typeof value !== "object" ||
        !("access" in value) ||
        typeof value.access !== "string" ||
        !value.access.trim() ||
        !("refresh" in value) ||
        typeof value.refresh !== "string" ||
        !value.refresh.trim() ||
        !("expires" in value) ||
        typeof value.expires !== "number" ||
        !Number.isSafeInteger(value.expires) ||
        value.expires <= 0 ||
        ("type" in value && value.type !== "oauth")
    )
        throw invalid();
    return {
        type: "oauth",
        access: value.access,
        refresh: value.refresh,
        expires: value.expires,
        ...("accountId" in value && typeof value.accountId === "string" ? { accountId: value.accountId } : {}),
    };
}

async function openDirectory(path: string): Promise<FileHandle> {
    return open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

/** Store for one service-owned Codex identity on a private Linux volume. */
export class ServiceCodexCredentials implements CredentialStore {
    private readonly file: string;
    private readonly directory: string;
    private readonly marker: string;
    private readonly legacy: CodexAccessCredentials;

    private readonly ownedOnly: boolean;

    public constructor(file: string, legacy = "/data/codex-access.json", ownedOnly = false) {
        this.ownedOnly = ownedOnly;
        if (
            !path.isAbsolute(file) ||
            [path.resolve(file), `${path.resolve(file)}.pending`].includes(path.resolve(legacy))
        )
            throw new Error("model_credential_path_invalid");
        this.file = path.resolve(file);
        this.directory = path.dirname(this.file);
        this.marker = `${this.directory}.initialized`;
        this.legacy = new CodexAccessCredentials(legacy);
    }

    /** Use the same path resolution in the service and in the operator bootstrap. */
    public static fromEnv(env: NodeJS.ProcessEnv, ownedOnly = false): ServiceCodexCredentials {
        return new ServiceCodexCredentials(
            env.PI_CODEX_OAUTH_FILE ?? "/data/codex-service/oauth.json",
            env.PI_CODEX_ACCESS_FILE,
            ownedOnly,
        );
    }

    private async locked<T>(action: (volume: FileHandle) => Promise<T>, options?: AuthOperationOptions): Promise<T> {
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
            return await action(volume);
        } finally {
            await volume.close();
        }
    }

    private async state(volume: FileHandle): Promise<OAuthCredential | "legacy" | undefined> {
        const marked = await metadata(this.marker);
        if (
            marked &&
            (!marked.isDirectory() || marked.uid !== process.getuid?.() || (Number(marked.mode) & 0o777) !== 0o700)
        )
            throw invalid();
        const dir = await metadata(this.directory);
        if (dir && (!dir.isDirectory() || (Number(dir.mode) & 0o777) !== 0o700 || dir.uid !== process.getuid?.()))
            throw invalid();
        // The cutover marker commits the prepared file. Complete an interrupted promotion
        // under the same lock before exposing a credential or accepting another login.
        let info = dir && (await metadata(this.file));
        if (marked && dir && !info && (await metadata(`${this.file}.pending`))) {
            await volume.sync();
            await this.promote();
            info = await metadata(this.file);
        }
        if (!info) return marked ? undefined : "legacy";
        if (
            !marked ||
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

    private async promote(): Promise<void> {
        const dir = await openDirectory(this.directory);
        try {
            await rename(`${this.file}.pending`, this.file);
            await dir.sync();
        } finally {
            await dir.close();
        }
    }

    private async save(value: OAuthCredential, destination = this.file): Promise<void> {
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
            await rename(tmp, destination);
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

    /** Explicit bootstrap or recovery. An already-installed login wins competing attempts. */
    public async installLogin(credentials: OAuthCredentials): Promise<void> {
        const value = credential(credentials);
        await this.locked(async (volume) => {
            const current = await this.state(volume);
            if (current && current !== "legacy") throw new CredentialAlreadyInstalled();
            await mkdir(this.directory, { recursive: true, mode: 0o700 });
            if (current !== "legacy") {
                // Even an existing directory may be left by a recovery whose volume sync failed.
                await volume.sync();
                await this.save(value);
                return;
            }
            // Prepare without disabling legacy. Make the new directory and its contents durable
            // before committing activation with a separate, permanent marker on the volume.
            await this.save(value, `${this.file}.pending`);
            await volume.sync();
            await mkdir(this.marker, { mode: 0o700 });
            await volume.sync();
            await this.promote();
        });
    }

    public async read(id: string, options?: AuthOperationOptions): Promise<OAuthCredential | undefined> {
        if (id !== provider) return undefined;
        return this.locked(async (volume) => {
            const current = await this.state(volume);
            if (this.ownedOnly && (!current || current === "legacy")) throw new Error("service_oauth_required");
            return current === "legacy" ? this.legacy.read(id) : current;
        }, options);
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
        return this.locked(async (volume) => {
            const current = await this.state(volume);
            if (current === "legacy") throw new Error("model_credential_read_only");
            if (!current) return undefined;
            let next;
            try {
                next = await fn(current);
            } catch (error) {
                if (error instanceof Error && error.cause instanceof CodexRefreshRevoked) await this.remove();
                // Native OAuth errors can carry the entire remote response in their cause.
                throw new Error("model_credential_refresh_failed");
            }
            if (next === undefined) return current;
            const value = credential(next);
            await this.save(value);
            return value;
        }, options);
    }

    public async delete(id: string, options?: AuthOperationOptions): Promise<void> {
        if (id !== provider) return;
        await this.locked(async (volume) => {
            const current = await this.state(volume);
            if (current === "legacy") throw new Error("model_credential_read_only");
            if (!current) return;
            await this.remove();
        }, options);
    }

    private async remove(): Promise<void> {
        await unlink(this.file);
        const dir = await openDirectory(this.directory);
        try {
            await dir.sync();
        } finally {
            await dir.close();
        }
    }
}

/** Install a completed operator login without consulting any ambient user credential pool. */
export async function installServiceCodexLogin(credentials: OAuthCredentials): Promise<void> {
    await ServiceCodexCredentials.fromEnv(process.env).installLogin(credentials);
}
