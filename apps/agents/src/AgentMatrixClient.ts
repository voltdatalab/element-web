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
    /**
     * Save the cursor and run `afterSync`'s work atomically, in place of the two separate steps below. Without it,
     * the loop saves the cursor through the storage and then runs `afterSync`.
     */
    public finishSync?: (batch: SharingSync) => void;
    /**
     * True once the owner's listeners stopped admitting events (service shutdown). The flag must never go back to
     * false: a batch whose admission ends while it is true may have lost events, so its cursor is never saved.
     */
    public admissionClosed?: () => boolean;
    /** From this age on, a retained batch is logged at each retry and reported by `syncRetained()`. */
    public retainedAlertMs = 120_000;
    /** First wait before a failed batch is fetched again from the saved cursor; it doubles up to the maximum. */
    protected syncRetryMs = 1_000;
    protected syncRetryMaxMs = 60_000;
    /** How long the held admissions of one batch may take together; after that, a new lookup gets no time. */
    public holdBudgetMs = 30_000;
    private held: Promise<boolean>[] = [];
    private batchStarted = 0;
    private halted = false;
    private retainedStage?: "admission" | "cursor" | "after_sync" | "finish";
    private retainedSince = 0;

    /** The step a retained batch is stuck in and its age in seconds, once past `retainedAlertMs`. No IDs. */
    public syncRetained(): { stage: string; seconds: number } | undefined {
        const age = Date.now() - this.retainedSince;
        if (!this.retainedStage || age < this.retainedAlertMs) return undefined;
        return { stage: this.retainedStage, seconds: Math.floor(age / 1000) };
    }

    /**
     * Keep the batch being processed, and so its cursor, waiting for `work`, such as an owner command whose commit
     * follows an asynchronous check. The outcome is observed here, so a rejection is never unhandled; it fails the
     * batch, which is fetched again from the saved cursor.
     */
    public holdSync(work: Promise<unknown>): void {
        this.held.push(
            work.then(
                () => true,
                () => false,
            ),
        );
    }

    /** What is left of the current batch's budget for held admissions, in milliseconds. */
    public holdBudget(): number {
        return Math.max(0, this.holdBudgetMs - (Date.now() - this.batchStarted));
    }

    /** Wait for every held admission; false when any failed. */
    private async drainHeld(): Promise<boolean> {
        let ok = true;
        while (this.held.length) for (const done of await Promise.all(this.held.splice(0))) ok &&= done;
        return ok;
    }

    public override stop(): void {
        this.halted = true;
        super.stop();
    }

    /**
     * The SDK loop advances its cursor in memory before processing a batch and keeps going after a failure, which
     * would skip the failed batch. This loop keeps each batch it received until the batch is finished, in order:
     * every admission committed, its cursor saved, then `afterSync`. A failed step is retried, after a growing wait,
     * before any new `/sync`: the retained batch is presented again (admissions deduplicate by event ID), so a later
     * response from the same cursor, which may be `limited` and omit the failed event, never replaces it. The cursor
     * used for `/sync` is only one this loop saved: a value the storage holds in memory after a failed write is never
     * used, and the write is retried first.
     */
    protected override async startSync(
        emit?: (event: string, ...payload: unknown[]) => Promise<unknown>,
    ): Promise<void> {
        this.halted = false;
        let token = (await Promise.resolve(this.storageProvider.getSyncToken()))!;
        let wait = this.syncRetryMs;
        let retained: { batch: SharingSync; stage: "admit" | "save" | "after" } | undefined;
        const loop = async (): Promise<void> => {
            while (!this.halted) {
                try {
                    if (!retained) {
                        const batch = (await this.doSync(token)) as SharingSync;
                        if (this.interrupted()) return;
                        noteLimited(batch);
                        retained = { batch, stage: "admit" };
                        this.retainedSince = Date.now();
                    }
                    if (retained.stage === "admit") {
                        this.retainedStage = "admission";
                        await this.admit(retained.batch, emit);
                        // Listeners drop events once a stop or shutdown began: such a batch is never acknowledged,
                        // and the homeserver presents it again from the saved cursor at the next start.
                        if (this.interrupted()) return;
                        retained.stage = "save";
                    }
                    if (this.finishSync) {
                        this.retainedStage = "finish";
                        this.finishSync(retained.batch);
                        token = retained.batch.next_batch;
                    } else {
                        if (retained.stage === "save") {
                            this.retainedStage = "cursor";
                            await Promise.resolve(this.storageProvider.setSyncToken(retained.batch.next_batch));
                            token = retained.batch.next_batch;
                            retained.stage = "after";
                        }
                        // After the save, so the room and owner cursors it records match the saved one.
                        this.retainedStage = "after_sync";
                        this.afterSync?.(retained.batch);
                    }
                    retained = undefined;
                    this.retainedStage = undefined;
                    wait = this.syncRetryMs;
                } catch (error) {
                    if (this.interrupted()) return;
                    logMatrixError("MatrixHttpClient", "sync", error);
                    // A batch retained past the alert age is reported at every retry, with its step and age only.
                    const stuck = retained && this.syncRetained();
                    if (stuck) console.error(`sync_batch_retained ${stuck.stage} ${stuck.seconds}`);
                    await new Promise((resolve) => setTimeout(resolve, wait));
                    wait = Math.min(wait * 2, this.syncRetryMaxMs);
                }
            }
        };
        void loop();
    }

    /** Admit a batch, then run `afterSync`; the loop above runs the two apart, around saving the cursor. */
    protected override async processSync(
        batch: SharingSync,
        emit?: (event: string, ...payload: unknown[]) => Promise<unknown>,
    ): Promise<void> {
        await this.admit(batch, emit);
        if (this.interrupted()) throw new Error("matrix_sync_interrupted_by_stop");
        this.afterSync?.(batch);
    }

    /** A stop or shutdown began, so the listeners may have dropped events of the batch being admitted. */
    private interrupted(): boolean {
        return this.halted || !!this.admissionClosed?.();
    }

    /** Every event of the batch dispatched in order, each after the held admissions before it; throws on a failure. */
    private async admit(
        batch: SharingSync,
        emit?: (event: string, ...payload: unknown[]) => Promise<unknown>,
    ): Promise<void> {
        this.held = [];
        // The SDK catches exceptions from decrypted-event listeners as decryption errors. Keep an admission failure
        // outside that catch and suppress subsequent dispatch of the batch.
        let failed = false;
        try {
            if (this.decisionsEnabled) await this.beforeSync?.(batch);
            else void this.beforeSync?.(batch);
            // The memory's budget starts after the factory's own audience lookup, which keeps its transport timeout.
            this.batchStarted = Date.now();
            await super.processSync(batch, async (name, ...payload) => {
                // Each event is dispatched only after the admissions before it committed: commits keep event order.
                if (!failed && !(await this.drainHeld())) failed = true;
                if (failed) return;
                try {
                    return emit ? await emit(name, ...payload) : this.emit(name, ...payload);
                } catch {
                    failed = true;
                }
            });
            if (!(await this.drainHeld())) failed = true;
            if (failed) throw new Error("matrix_event_admission_failed");
        } catch (error) {
            // Admissions already started settle before the batch is presented again.
            await this.drainHeld();
            throw error;
        }
    }
}

/**
 * A joined room whose timeline is `limited` lost events between the cursor and this response. Detectable, but not
 * recoverable from the client: logged with a count only. After a process restart with a batch retained but not
 * admitted, the homeserver may answer the saved cursor this way and omit the event that failed.
 */
function noteLimited(batch: SharingSync): void {
    const limited = Object.values(batch.rooms?.join ?? {}).filter((room) => room.timeline?.limited).length;
    if (limited) console.error("Matrix sync timeline limited", limited);
}
