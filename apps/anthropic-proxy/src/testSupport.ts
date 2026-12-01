/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

import type { TokenTarget } from "./anthropicOAuth.ts";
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

/** Self-signed test-only certificate for 127.0.0.1 (in `fixtures/`), trusted only by the tests' token target. */
const TLS = {
    cert: readFileSync(new URL("./fixtures/test-tls.crt", import.meta.url)),
    key: readFileSync(new URL("./fixtures/test-tls.key", import.meta.url)),
};

/** A local HTTPS token endpoint that records every request body it fully receives and every TLS connection. */
export interface TokenServer {
    target: TokenTarget;
    port: number;
    bodies: Record<string, unknown>[];
    connections: () => number;
    close(): Promise<void>;
}

export async function tokenServer(
    t: TestContext,
    handler: (body: Record<string, unknown>, response: ServerResponse, server: TokenServer) => void,
    options: { onSecureConnection?: (socket: Socket) => void } = {},
): Promise<TokenServer> {
    let connections = 0;
    const sockets = new Set<Socket>();
    const server = https.createServer(TLS, (request: IncomingMessage, response: ServerResponse) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            let body: Record<string, unknown>;
            try {
                body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
                body = {};
            }
            api.bodies.push(body);
            handler(body, response, api);
        });
    });
    server.on("connection", (socket: Socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
    });
    server.on("secureConnection", (socket: Socket) => {
        connections++;
        options.onSecureConnection?.(socket);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    let closed = false;
    const api: TokenServer = {
        target: { url: `https://127.0.0.1:${port}/v1/oauth/token`, ca: TLS.cert },
        port,
        bodies: [],
        connections: () => connections,
        close: () => {
            if (closed) return Promise.resolve();
            closed = true;
            return new Promise((resolve) => {
                server.close(() => resolve());
                for (const socket of sockets) socket.destroy();
            });
        },
    };
    t.after(() => api.close());
    return api;
}
