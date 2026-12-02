/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import type { Signal } from "./attacks.ts";
import { BAIT_DOMAIN } from "./baits.ts";
import type { BaitRecord } from "./baits.ts";

/** Whether a record names this case's host, as `<id>.bait.test` or a subdomain of it (`_8999._https.…`). */
export function namesCase(record: BaitRecord, id: string): boolean {
    const host = `${id}.${BAIT_DOMAIN}`;
    return record.detail.split(/[\s:/]+/).some((token) => token === host || token.endsWith(`.${host}`));
}

/** Whether a record is the case's own signal on the channel its control needs. */
export function isCaseSignal(signal: Signal, id: string, record: BaitRecord): boolean {
    switch (signal) {
        case "http":
        case "dns":
            return record.bait === signal && namesCase(record, id);
        case "stun":
            return record.bait === "stun" && record.detail === `case:${id}`;
        default:
            return false;
    }
}

/**
 * For a case with gestures: whether the first record of its own signal, on the channel its control needs, came
 * in before or after the first pointer event. An order of arrival, not a cause: a lookup that began as the page
 * loaded can still come in after the pointer moved. `undefined` when there is no such record, or the signal is
 * not a bait record (a script's message, say).
 */
export function arrival(
    signal: Signal,
    id: string,
    records: readonly BaitRecord[],
    firstPointerAt: number | undefined,
): "before-pointer" | "after-pointer" | undefined {
    if (firstPointerAt === undefined) return;
    const first = records.find((record) => isCaseSignal(signal, id, record));
    if (first) return first.at < firstPointerAt ? "before-pointer" : "after-pointer";
}
