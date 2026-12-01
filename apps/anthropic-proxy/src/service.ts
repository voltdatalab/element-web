/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { ANTHROPIC_TOKEN_TARGET, refreshTokens, type TokenTarget } from "./anthropicOAuth.ts";
import type { ProxyConfig } from "./config.ts";
import { CredentialFile } from "./CredentialFile.ts";
import { CredentialManager, type Refresh } from "./CredentialManager.ts";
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
 * credential and listen. The lock is held until {@link RunningProxy.close} has waited for any refresh in flight and
 * the write of its outcome, or until the process exits.
 */
export async function startProxy(
    config: ProxyConfig,
    deps: {
        upstream: typeof fetch;
        log: (entry: LogEntry) => void;
        /** Where refreshes go (default: Anthropic), or a replacement refresh for tests. */
        tokenTarget?: TokenTarget;
        refresh?: Refresh;
    },
): Promise<RunningProxy> {
    const lock = await StoreLock.acquire(path.dirname(config.credentialFile));
    try {
        const credentials = new CredentialManager({
            file: new CredentialFile(config.credentialFile),
            refresh:
                deps.refresh ??
                ((refresh, signal) => refreshTokens(refresh, deps.tokenTarget ?? ANTHROPIC_TOKEN_TARGET, signal)),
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
                // The lock is the only thing keeping a login out: hold it until no write can follow.
                await credentials.shutdown();
                await lock.release();
            },
        };
    } catch (error) {
        await lock.release();
        throw error;
    }
}
