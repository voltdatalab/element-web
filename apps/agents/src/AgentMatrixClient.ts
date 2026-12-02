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

    protected override persistTokenAfterSync = true;
    public decisionsEnabled = false;
    public beforeSync?: (batch: SharingSync) => void | Promise<void>;
    public afterSync?: (batch: SharingSync) => void;
    /**
     * True once the owner's listeners stopped admitting events (service shutdown). The flag must never go back to
     * false: a batch that finishes processing while it is true may have lost events, so it is never acknowledged.
     */
    public admissionClosed?: () => boolean;
    private stopRequested = false;

    public override stop(): void {
        this.stopRequested = true;
        super.stop();
    }

    protected override async processSync(
        batch: SharingSync,
        emit?: (event: string, ...payload: unknown[]) => Promise<unknown>,
    ): Promise<void> {
        try {
            if (!this.decisionsEnabled) {
                void this.beforeSync?.(batch);
                await super.processSync(batch, emit);
                this.acknowledge(batch);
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
            this.acknowledge(batch);
        } catch (error) {
            // The SDK advances its in-memory cursor before processing. Stop rather than skip failed admissions.
            this.stop();
            throw error;
        }
    }

    /**
     * Save the owner and room cursors (`afterSync`) and let the SDK save `next_batch`, unless a stop or shutdown began
     * before the batch finished: listeners drop events from then on, so throwing here keeps both cursors at the
     * previous batch and the homeserver delivers this one again on the next start. Admissions are idempotent by
     * event ID, so the events admitted before the stop are not repeated as turns.
     */
    private acknowledge(batch: SharingSync): void {
        if (this.stopRequested || this.admissionClosed?.()) throw new Error("matrix_sync_interrupted_by_stop");
        this.afterSync?.(batch);
    }
}
