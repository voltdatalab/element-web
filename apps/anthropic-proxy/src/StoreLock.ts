/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, open, type FileHandle } from "node:fs/promises";

/** The lock could not be taken; a fixed code, safe to show. */
export class StoreLockError extends Error {
    public constructor(code: "store_locked" | "store_lock_failed") {
        super(code);
    }
}

/**
 * Exclusive ownership of the credential directory. `serve` holds it for the life of the process and `login` for the
 * whole login, so the file never has two writers. It is `flock(2)` on the directory's open file description, taken
 * through `/usr/bin/flock` on a descriptor this process keeps: the kernel releases it when the descriptor closes,
 * including when the process dies, and it works across containers sharing the same Docker volume (same kernel).
 */
export class StoreLock {
    private handle?: FileHandle;

    private constructor(handle: FileHandle) {
        this.handle = handle;
    }

    /** Take the lock now or fail with `store_locked`; never waits. */
    public static async acquire(directory: string): Promise<StoreLock> {
        let handle: FileHandle;
        try {
            await mkdir(directory, { recursive: true, mode: 0o700 });
            handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
        } catch {
            throw new StoreLockError("store_lock_failed");
        }
        try {
            const code = await new Promise<number | null>((done, reject) => {
                const lock = spawn("/usr/bin/flock", ["-x", "-n", "-E", "75", "3"], {
                    env: {},
                    stdio: ["ignore", "ignore", "ignore", handle.fd],
                });
                lock.once("error", reject);
                lock.once("close", done);
            });
            if (code === 0) return new StoreLock(handle);
            throw new StoreLockError(code === 75 ? "store_locked" : "store_lock_failed");
        } catch (error) {
            await handle.close();
            throw error instanceof StoreLockError ? error : new StoreLockError("store_lock_failed");
        }
    }

    /** Release by closing the descriptor that holds the lock. */
    public async release(): Promise<void> {
        const handle = this.handle;
        this.handle = undefined;
        await handle?.close();
    }
}
