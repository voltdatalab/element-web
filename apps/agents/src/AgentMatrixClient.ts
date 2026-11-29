/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { MatrixClient } from "matrix-bot-sdk";
import type { SharingSync } from "./roomSharingTypes.ts";

/** Commit admissions and initial-room boundaries before persisting the SDK sync cursor. */
export class AgentMatrixClient extends MatrixClient {
    protected override persistTokenAfterSync = true;
    public decisionsEnabled = false;
    public beforeSync?: (batch: SharingSync) => void | Promise<void>;
    public afterSync?: (batch: SharingSync) => void;

    protected override async processSync(
        batch: SharingSync,
        emit?: (event: string, ...payload: unknown[]) => Promise<unknown>,
    ): Promise<void> {
        try {
            if (!this.decisionsEnabled) {
                void this.beforeSync?.(batch);
                await super.processSync(batch, emit);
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
            this.afterSync?.(batch);
        } catch (error) {
            // The SDK advances its in-memory cursor before processing. Stop rather than skip failed admissions.
            this.stop();
            throw error;
        }
    }
}
