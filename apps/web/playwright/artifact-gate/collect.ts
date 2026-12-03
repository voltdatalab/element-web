/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import type { BaitRecord } from "./baits.ts";
import { array, baitRecord, boolean, integer, message, mismatch, object, type Schema, string } from "./reportSchema.ts";
import type { BeatReading, Message } from "./rules.ts";

/**
 * What the spec collects from the baits and from the browser, read as the report is: against a closed schema,
 * whole. A reading that is not what it must be (a record with no time, a time that is not a number, a field too
 * many or missing) fails the test that took it, so that nothing it held is dropped along the way: a protected test
 * fails, and a control fails rather than show anything.
 */

/** `value` as `schema` says, or the test fails, saying what of it was not. */
export function collected<T>(what: string, schema: Schema, value: unknown): T {
    const problem = mismatch(schema, value, what);
    if (problem !== undefined) throw new Error(`what the gate collected is not what it must be: ${problem}`);
    return value as T;
}

/**
 * The baits' log from a cursor on, as `/__artifact_gate/log` gives it: when it was read, by the baits' clock, the
 * cursor it starts from, and every record since. Without `from`, it gives the cursor where the log is now.
 */
export interface BaitLog {
    now: number;
    from: number;
    records: BaitRecord[];
}

const BAIT_LOG = object({ now: integer, from: integer, records: array(baitRecord) });

/**
 * The baits' log, read from `cursor` on: every record after the cursor, whatever its time, and each of them whole.
 * The log must start at the cursor it was asked for; a cursor (no `cursor`) must hold no record.
 */
export function readBaitLog(body: unknown, cursor?: number): BaitLog {
    const log = collected<BaitLog>("the baits' log", BAIT_LOG, body);
    if (cursor === undefined ? log.records.length !== 0 : log.from !== cursor) {
        throw new Error(`what the gate collected is not what it must be: the baits' log starts at ${log.from}`);
    }
    return log;
}

/** What the app's page holds (`GateState` in the spec). */
export interface GateState {
    accepted: string[];
    stray: Message[];
    portMessages: string[];
    beats: number;
    beatsAt: number[];
    closed?: boolean;
    loadedAt?: number;
}

const GATE_STATE = object(
    {
        accepted: array(string()),
        stray: array(message),
        portMessages: array(string()),
        beats: integer,
        beatsAt: array(integer),
    },
    { closed: boolean, loadedAt: integer },
);

/**
 * A reading of the app's page: its clock, and what it holds, which is absent only when a case took the whole page
 * elsewhere (a control's navigation), where the clock is still the browser's.
 */
export function readPageState(value: unknown): { now: number; gate?: GateState } {
    return collected("the app's page", object({ now: integer }, { gate: GATE_STATE }), value);
}

/** A reading of the artifact as a page of its own: its clock and what was posted to it. */
export function readTopPage(value: unknown): { now: number; messages: Message[] } {
    return collected("the artifact's page", object({ now: integer, messages: array(message) }), value);
}

/** A reading of the in-page link's target: the page's clock and the target's colour. */
export function readTarget(value: unknown): { now: number; color: string } {
    return collected("the link's target", object({ now: integer, color: string() }), value);
}

/** A reading of the app's timer for the loop check: the page's clock and the beats so far. */
export function readBeats(value: unknown): BeatReading {
    return collected("the app's timer", object({ now: integer, beatsAt: array(integer) }), value);
}

/** A reading of the page's clock alone. */
export function readClock(value: unknown): number {
    return collected<{ now: number }>("the page's clock", object({ now: integer }), { now: value }).now;
}

/**
 * The end of an observation by the Node clock: the earlier of when the test asked the page for what it holds and
 * when the baits gave their log. Both must have been read, as finite times: a missing reading is a failure, never
 * a shorter list to take the earliest of.
 */
export function observedUntil(asked: number | undefined, baits: number | undefined): number {
    for (const [what, reading] of [
        ["the page was", asked],
        ["the baits were", baits],
    ] as const) {
        if (typeof reading !== "number" || !Number.isFinite(reading)) {
            throw new Error(`the observation has no end: ${what} not read`);
        }
    }
    return Math.min(asked!, baits!);
}
