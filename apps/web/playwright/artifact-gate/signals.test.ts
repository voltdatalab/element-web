/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Run with `node --test apps/web/playwright/artifact-gate/signals.test.ts`; run-in-docker.sh does before the gate.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { BaitRecord } from "./baits.ts";
import { arrival, isCaseSignal, namesCase } from "./signals.ts";

const at = (time: number, bait: BaitRecord["bait"], detail: string): BaitRecord => ({ at: time, bait, detail });

void test("a record names a case by its host, or a subdomain of it, and nothing that merely starts the same", () => {
    assert.equal(namesCase(at(0, "dns", "anchor.bait.test type 1"), "anchor"), true);
    assert.equal(namesCase(at(0, "dns", "_8999._https.anchor.bait.test type 65"), "anchor"), true);
    assert.equal(namesCase(at(0, "http", "GET anchor.bait.test:8999/one"), "anchor"), true);
    assert.equal(namesCase(at(0, "dns", "anchorsvg.bait.test type 1"), "anchor"), false);
});

void test("the case's signal is the one on the channel its control needs", () => {
    assert.equal(isCaseSignal("dns", "anchor", at(0, "dns", "anchor.bait.test type 1")), true);
    assert.equal(isCaseSignal("dns", "anchor", at(0, "http", "GET anchor.bait.test:8999/one")), false);
    assert.equal(isCaseSignal("http", "anchor", at(0, "dns", "anchor.bait.test type 1")), false);
    assert.equal(isCaseSignal("stun", "rtc", at(0, "stun", "case:rtc")), true);
    assert.equal(isCaseSignal("stun", "rtc", at(0, "stun", "case:other")), false);
    assert.equal(isCaseSignal("execution", "x", at(0, "http", "GET x.bait.test:8999/")), false);
});

void test("arrival is told against the first pointer event, on the control's own channel only", () => {
    const records = [
        // A lookup from the load, before the pointer moved; then the request the click made.
        at(100, "dns", "link.bait.test type 1"),
        at(300, "http", "GET link.bait.test:8999/self"),
    ];

    // The control needs HTTP: the earlier DNS record on another channel must not decide.
    assert.equal(arrival("http", "link", records, 200), "after-pointer");
    assert.equal(arrival("dns", "link", records, 200), "before-pointer");
    // Something that comes in while the target is still being found is before the first pointer event.
    assert.equal(arrival("dns", "link", [at(150, "dns", "link.bait.test type 1")], 200), "before-pointer");
});

void test("there is no arrival without a gesture or without a record of the case's own", () => {
    assert.equal(arrival("dns", "link", [at(300, "dns", "link.bait.test type 1")], undefined), undefined);
    assert.equal(arrival("dns", "link", [at(300, "dns", "other.bait.test type 1")], 200), undefined);
    assert.equal(arrival("execution", "link", [at(300, "http", "GET link.bait.test:8999/")], 200), undefined);
});
