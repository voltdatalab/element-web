/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Run with `node --test apps/web/playwright/artifact-gate/collect.test.ts`; run-in-docker.sh does before the gate.

import assert from "node:assert/strict";
import { test } from "node:test";

import { observedUntil, readBaitLog, readBeats, readClock, readPageState, readTopPage } from "./collect.ts";

const lookup = { at: 1_000, bait: "dns", name: "fetch.bait.test", type: 1 };

void test("review 9, P2 1: the baits' log gives every record after the cursor, whatever its time says", () => {
    // The reviewer's: the page's clock 3 ms ahead of the baits', and a lookup 1 ms after the real start. The page's
    // clock said the showing started at 1 002, the lookup came at 1 000 by the baits': a filter by time dropped it.
    const log = readBaitLog({ now: 4_500, from: 7, records: [lookup] }, 7);
    assert.deepEqual(log.records, [lookup]);
    // The log must start where the cursor was taken, and a cursor holds no record.
    assert.throws(() => readBaitLog({ now: 4_500, from: 6, records: [lookup] }, 7), /starts at 6/);
    assert.throws(() => readBaitLog({ now: 4_500, from: 7, records: [lookup] }), /starts at 7/);
    assert.deepEqual(readBaitLog({ now: 900, from: 7, records: [] }), { now: 900, from: 7, records: [] });
});

void test("review 9, P2 2: a record with no time, or a time that is not one, fails the collection", () => {
    const { at: _, ...timeless } = lookup;
    for (const record of [timeless, { ...lookup, at: null }, { ...lookup, at: "1000" }, { ...lookup, at: 1.5 }]) {
        assert.throws(() => readBaitLog({ now: 4_500, from: 7, records: [record] }, 7), /not what it must be/);
    }
    // And so does anything else that is not a record, or a log that is not one.
    for (const record of [null, {}, { ...lookup, extra: 1 }, { ...lookup, bait: "smtp" }, { ...lookup, type: "A" }]) {
        assert.throws(() => readBaitLog({ now: 4_500, from: 7, records: [record] }, 7), /not what it must be/);
    }
    for (const body of [null, { now: 4_500, from: 7 }, { now: null, from: 7, records: [] }, { error: "no cursor" }]) {
        assert.throws(() => readBaitLog(body, 7), /not what it must be/);
    }
});

void test("review 9, P2 5: an observation's end needs both readings, the page's and the baits'", () => {
    assert.equal(observedUntil(4_200, 3_999), 3_999);
    // The reviewer's: without the baits' reading, the page's alone was the end.
    assert.throws(() => observedUntil(4_200, undefined), /the baits were not read/);
    assert.throws(() => observedUntil(undefined, 3_999), /the page was not read/);
    assert.throws(() => observedUntil(Number.NaN, 3_999), /not read/);
    assert.throws(() => observedUntil(4_200, Number.POSITIVE_INFINITY), /not read/);
});

void test("every reading of the browser is read whole, and fails rather than lose what it holds", () => {
    const gate = { accepted: ["ready"], stray: [], portMessages: ['{"type":"loaded"}'], beats: 3, beatsAt: [1, 2, 3] };
    assert.deepEqual(readPageState({ now: 5, gate }), { now: 5, gate });
    assert.deepEqual(readPageState({ now: 5 }), { now: 5 });
    const stray = { origin: "null", fromTarget: true, data: "x", at: 4 };
    assert.deepEqual(readPageState({ now: 5, gate: { ...gate, stray: [stray], loadedAt: 2 } }).gate?.stray, [stray]);
    for (const reading of [
        { now: 5, gate: undefined },
        { now: 5, gate: { ...gate, stray: [{ ...stray, at: null }] } },
        { now: 5, gate: { ...gate, stray: [{ ...stray, at: undefined }] } },
        { now: 5, gate: { ...gate, loadedAt: Number.NaN } },
        { now: 5, gate: { ...gate, beatsAt: [1, Number.NaN] } },
        { now: Number.POSITIVE_INFINITY, gate },
        { gate },
    ]) {
        assert.throws(() => readPageState(reading), /not what it must be/);
    }
    assert.throws(() => readTopPage({ now: 5, messages: [{ ...stray, at: null }] }), /not what it must be/);
    assert.throws(() => readBeats({ now: 5, beatsAt: [1, Number.NaN, 3] }), /not what it must be/);
    assert.throws(() => readBeats({ now: undefined, beatsAt: [1] }), /not what it must be/);
    assert.equal(readClock(7), 7);
    assert.throws(() => readClock(undefined), /not what it must be/);
});
