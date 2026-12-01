/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { refreshTokens } from "./anthropicOAuth.ts";
import type { ProxyConfig } from "./config.ts";
import { CredentialFile } from "./CredentialFile.ts";
import { CredentialManager } from "./CredentialManager.ts";
import { createProxyServer, type LogEntry } from "./server.ts";
import { StoreLock } from "./StoreLock.ts";

export interface RunningProxy {
    server: Server;
    credentials: CredentialManager;
    port: number;
    close(): Promise<void>;
}

/**
 * Start `serve`: take the store lock (refusing with `store_locked` if a login or another proxy holds it), load the
 * credential and listen. The lock is held until {@link RunningProxy.close} or process exit.
 */
export async function startProxy(
    config: ProxyConfig,
    deps: { upstream: typeof fetch; tokenTransport: typeof fetch; log: (entry: LogEntry) => void },
): Promise<RunningProxy> {
    const lock = await StoreLock.acquire(path.dirname(config.credentialFile));
    try {
        const credentials = new CredentialManager({
            file: new CredentialFile(config.credentialFile),
            refresh: (refresh, signal) => refreshTokens(refresh, deps.tokenTransport, signal),
            log: (code) => deps.log({ event: "credential", code }),
        });
        await credentials.load();
        const server = createProxyServer({ config, credentials, upstream: deps.upstream, log: deps.log });
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(config.port, config.host, () => resolve());
        });
        const port = (server.address() as AddressInfo).port;
        deps.log({ event: "listening", port, credential: credentials.status() });
        return {
            server,
            credentials,
            port,
            close: async () => {
                await new Promise<void>((resolve) => {
                    server.close(() => resolve());
                    server.closeAllConnections();
                });
                await lock.release();
            },
        };
    } catch (error) {
        await lock.release();
        throw error;
    }
}
