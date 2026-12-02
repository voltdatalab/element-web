/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { AsyncLocalStorage } from "node:async_hooks";
import { MatrixClient } from "matrix-bot-sdk";
import type { SharingSync } from "./roomSharingTypes.ts";

const operation = new AsyncLocalStorage<string>();
const errorCodes = new Set([
    "M_NOT_FOUND",
    "M_FORBIDDEN",
    "M_UNKNOWN_TOKEN",
    "M_LIMIT_EXCEEDED",
    "M_UNRECOGNIZED",
    "ECONNRESET",
    "ETIMEDOUT",
    "ECONNREFUSED",
]);

/** Emit only local operation labels and recognized SDK error codes. */
export function logMatrixError(module: string, message: unknown, detail?: unknown): void {
    const http = module === "MatrixHttpClient";
    const code =
        http && detail && typeof detail === "object"
            ? "errcode" in detail
                ? detail.errcode
                : "code" in detail
                  ? detail.code
                  : undefined
            : undefined;
    const label = http
        ? (operation.getStore() ?? "http")
        : module === "MatrixClientLite" && typeof message === "string" && message.startsWith("Error handling sync ")
          ? "sync_loop"
          : module === "MatrixClientLite" && typeof message === "string" && message.startsWith("Decryption error on ")
            ? "decrypt"
            : "sdk";
    console.error(
        "Matrix client operation failed",
        label,
        typeof code === "string" && errorCodes.has(code) ? code : "unknown",
    );
}

/** Commit admissions and initial-room boundaries before persisting the SDK sync cursor. */
export class AgentMatrixClient extends MatrixClient {
    public override doRequest(...args: Parameters<MatrixClient["doRequest"]>): ReturnType<MatrixClient["doRequest"]> {
        const [method, endpoint] = args;
        let label = "http";
        if (method === "GET" && typeof endpoint === "string") {
            if (/^\/_matrix\/client\/v3\/user\/[^/]+\/account_data\/m\.direct$/u.test(endpoint)) label = "direct_map";
            else if (endpoint === "/_matrix/client/v3/account/whoami") label = "whoami";
            else if (endpoint === "/_matrix/client/v3/joined_rooms") label = "joined_rooms";
            else if (endpoint === "/_matrix/client/v3/sync") label = "sync";
            else if (endpoint.includes("/state/m.room.encryption")) label = "room_encryption";
            else if (endpoint.includes("/state/m.room.history_visibility")) label = "history_visibility";
        }
        return operation.run(label, () => super.doRequest(...args));
    }

    /**
     * Set the bot's typing state. `deadline` is the transport timeout: a request still pending then is aborted,
     * so the caller treats its outcome as uncertain.
     */
    public async typing(roomId: string, typing: boolean, timeout: number | undefined, deadline: number): Promise<void> {
        const user = await this.getUserId();
        await this.doRequest(
            "PUT",
            `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(user)}`,
            null,
            typing ? { typing, timeout } : { typing },
            deadline,
        );
    }

    protected override persistTokenAfterSync = true;
    public decisionsEnabled = false;
    public beforeSync?: (batch: SharingSync) => void | Promise<void>;
    public afterSync?: (batch: SharingSync) => void;
    private held: Promise<unknown>[] = [];

    /**
     * Keep the batch being processed, and so its cursor, waiting for `work`, such as an owner command whose commit
     * follows an asynchronous check. A rejection stops sync like a failed admission: the batch is processed again.
     */
    public holdSync(work: Promise<unknown>): void {
        this.held.push(work);
    }

    private async settleHeld(): Promise<void> {
        while (this.held.length) {
            const results = await Promise.allSettled(this.held.splice(0));
            if (results.some((result) => result.status === "rejected"))
                throw new Error("matrix_event_admission_failed");
        }
    }

    protected override async processSync(
        batch: SharingSync,
        emit?: (event: string, ...payload: unknown[]) => Promise<unknown>,
    ): Promise<void> {
        try {
            if (!this.decisionsEnabled) {
                void this.beforeSync?.(batch);
                await super.processSync(batch, emit);
                await this.settleHeld();
                this.afterSync?.(batch);
                return;
            }
            await this.beforeSync?.(batch);
            // The SDK catches exceptions from decrypted-event listeners as decryption errors. Keep an admission
            // failure outside that catch and suppress subsequent dispatch until the sync loop has stopped.
            let failed = false;
            await super.processSync(batch, async (name, ...payload) => {
                if (failed) return;
                try {
                    return emit ? await emit(name, ...payload) : this.emit(name, ...payload);
                } catch {
                    failed = true;
                }
            });
            if (failed) throw new Error("matrix_event_admission_failed");
            await this.settleHeld();
            this.afterSync?.(batch);
        } catch (error) {
            this.held = [];
            // The SDK advances its in-memory cursor before processing. Stop rather than skip failed admissions.
            this.stop();
            throw error;
        }
    }
}
