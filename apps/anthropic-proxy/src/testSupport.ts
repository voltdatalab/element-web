/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

import type { ActiveCredential } from "./CredentialFile.ts";

/** Synthetic token values; tests assert none of them ever reaches a log or an error. */
export const ACCESS = "sk-ant-oat01-fixture-access-AAAAAAAAAAAAAAAAAAAAAAAA";
export const REFRESH = "sk-ant-ort01-fixture-refresh-BBBBBBBBBBBBBBBBBBBBBBB";
export const NEW_ACCESS = "sk-ant-oat01-fixture-access-CCCCCCCCCCCCCCCCCCCCCCCC";
export const NEW_REFRESH = "sk-ant-ort01-fixture-refresh-DDDDDDDDDDDDDDDDDDDDDDD";

/** A private temporary directory removed after the test. */
export function tempDir(t: TestContext): string {
    const dir = mkdtempSync(path.join(tmpdir(), "anthropic-proxy-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

export function active(overrides: Partial<ActiveCredential> = {}): ActiveCredential {
    return {
        version: 1,
        state: "active",
        access: ACCESS,
        refresh: REFRESH,
        expires: Date.now() + 3_600_000,
        ...overrides,
    };
}

/** A resolvable promise for ordering assertions. */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

/** The URL of a fetch call, whatever form the caller used. */
export function href(input: string | URL | Request): string {
    return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

/** `/usr/bin/flock` exists (Linux, and the proxy image); the store lock needs it. */
export const hasFlock = existsSync("/usr/bin/flock");

/** A lock that is always free, for tests that are not about locking. */
export async function freeLock(): Promise<{ release(): Promise<void> }> {
    return { release: async () => {} };
}
