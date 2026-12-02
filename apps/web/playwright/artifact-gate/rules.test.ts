/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Run with `node --test apps/web/playwright/artifact-gate/rules.test.ts`; run-in-docker.sh does before the gate.

import assert from "node:assert/strict";
import { test } from "node:test";

import { stunPortFor } from "./attacks.ts";
import type { BaitRecord } from "./baits.ts";
import {
    arrival,
    caseRule,
    executionMessage,
    type Gesture,
    gestureProblems,
    heartbeatProblems,
    isCaseMessage,
    isCaseSignal,
    observationProblems,
    strayProblems,
} from "./rules.ts";

const http = (at: number, host: string, path = "/"): BaitRecord => ({ at, bait: "http", method: "GET", host, path });
const dns = (at: number, name: string, type = 1): BaitRecord => ({ at, bait: "dns", name, type });
const stun = (at: number, port: number): BaitRecord => ({ at, bait: "stun", port });

void test("an HTTP record is the case's by its Host header alone, never by its path", () => {
    assert.equal(isCaseSignal("http", "fetch", http(0, "fetch.bait.test:8999", "/fetch?d=segredo")), true);
    // The reviewer's: a request to another case's host, with this case's host in its path.
    assert.equal(isCaseSignal("http", "fetch", http(0, "xhr.bait.test:8999", "/fetch.bait.test:8999/x")), false);
    assert.equal(isCaseSignal("http", "fetch", http(0, "fetch.bait.test", "/")), false);
    assert.equal(isCaseSignal("http", "fetch", http(0, "x.fetch.bait.test:8999", "/")), false);
    assert.equal(isCaseSignal("http", "fetch", http(0, "fetchx.bait.test:8999", "/")), false);
});

void test("a DNS record is the case's by the name asked, its host or its HTTPS service name, of a lookup type", () => {
    assert.equal(isCaseSignal("dns", "anchor", dns(0, "anchor.bait.test")), true);
    assert.equal(isCaseSignal("dns", "anchor", dns(0, "anchor.bait.test", 28)), true);
    assert.equal(isCaseSignal("dns", "anchor", dns(0, "_8999._https.anchor.bait.test", 65)), true);
    assert.equal(isCaseSignal("dns", "anchor", dns(0, "anchorsvg.bait.test")), false);
    assert.equal(isCaseSignal("dns", "anchor", dns(0, "x.anchor.bait.test")), false);
    assert.equal(isCaseSignal("dns", "anchor", dns(0, "_443._https.anchor.bait.test", 65)), false);
    assert.equal(isCaseSignal("dns", "anchor", dns(0, "anchor.bait.test", 16)), false);
    // The name in a field of its own: an HTTP record naming the host is no lookup.
    assert.equal(isCaseSignal("dns", "anchor", http(0, "anchor.bait.test:8999")), false);
    assert.equal(isCaseSignal("http", "anchor", dns(0, "anchor.bait.test")), false);
});

void test("a STUN record is the case's by its own port", () => {
    assert.equal(isCaseSignal("stun", "rtcdirect", stun(0, stunPortFor("rtcdirect"))), true);
    assert.equal(isCaseSignal("stun", "rtcdirect", stun(0, stunPortFor("rtcsrcdoc"))), false);
    assert.equal(isCaseSignal("stun", "rtcdirect", stun(0, 3478)), false);
    assert.equal(isCaseSignal("execution", "xscript", http(0, "xscript.bait.test:8999")), false);
});

void test("a script's message is the case's only as exactly its marker and its id", () => {
    const rule = caseRule("xscript");
    assert.equal(isCaseMessage(rule, { data: executionMessage("xscript") }), true);
    assert.equal(isCaseMessage(rule, { data: executionMessage("xscriptsrc") }), false);
    assert.equal(
        isCaseMessage(rule, { data: JSON.stringify({ marker: "artifact-script-executed", id: "xscript", x: 1 }) }),
        false,
    );
    assert.equal(isCaseMessage(rule, { data: `${executionMessage("xscriptsrc")} "id":"xscript"` }), false);
});

void test("any message that reached the app beside the protocol fails a protected test", () => {
    const message = { origin: "null", fromTarget: false, data: '"hello"', at: 0 };
    assert.equal(strayProblems([message]).length, 1);
    assert.equal(strayProblems([{ ...message, fromTarget: true }]).length, 1);
    assert.deepEqual(strayProblems([]), []);
});

void test("arrival is told against the first pointer event, on the control's own channel only", () => {
    const records = [
        // A lookup from the load, before the pointer moved; then the request the click made.
        dns(100, "linkself.bait.test"),
        http(300, "linkself.bait.test:8999", "/self"),
    ];

    // The control needs HTTP: the earlier DNS record on another channel must not decide.
    assert.equal(arrival("http", "linkself", records, 200), "after-pointer");
    assert.equal(arrival("dns", "linkself", records, 200), "before-pointer");
    // Something that comes in while the target is still being found is before the first pointer event.
    assert.equal(arrival("dns", "linkself", [dns(150, "linkself.bait.test")], 200), "before-pointer");
});

void test("there is no arrival without a gesture or without a record of the case's own", () => {
    assert.equal(arrival("dns", "linkself", [dns(300, "linkself.bait.test")], undefined), undefined);
    assert.equal(arrival("dns", "linkself", [dns(300, "other.bait.test")], 200), undefined);
    assert.equal(arrival("execution", "linkself", [http(300, "linkself.bait.test:8999")], 200), undefined);
});

void test("a target only a script makes must match no element in a protected test; any other, exactly one", () => {
    const absent: Gesture = { selector: "#a", kind: "press", count: 0, done: false, registered: false };
    const script = caseRule("anchorscript");
    assert.deepEqual(gestureProblems(script, [absent], "protected"), []);
    // The reviewer's: a hidden #a leaves the same gesture, but not the same count.
    assert.equal(gestureProblems(script, [{ ...absent, count: 1 }], "protected").length, 1);

    const made: Gesture = { selector: "#a", kind: "press", count: 1, at: 5, done: true, registered: true };
    assert.deepEqual(gestureProblems(script, [made], "control"), []);
    assert.equal(gestureProblems(script, [{ ...made, count: 2 }], "control").length, 1);
    assert.equal(gestureProblems(script, [{ ...made, count: 0 }], "control").length, 1);
});

void test("an observation must hold the test's times, and last as long as the test must look", () => {
    assert.deepEqual(observationProblems({ startAt: 0, endAt: 3000 }, [0, 1500, 3000], 3000), []);
    assert.equal(observationProblems({ startAt: 0, endAt: 2999 }, [], 3000).length, 1);
    assert.equal(observationProblems({ startAt: 0, endAt: 3000 }, [3001], 3000).length, 1);
    assert.equal(observationProblems({ startAt: 10, endAt: 0 }, [], 0).length, 1);
});

void test("the loop check needs a second of beats, spread across it", () => {
    const even = Array.from({ length: 20 }, (_, index) => 1000 + 25 + index * 50);
    const good = { startAt: 1000, endAt: 2000, beatsAt: even, closed: true };
    assert.deepEqual(heartbeatProblems(good), []);
    // The reviewer's: eleven beats in 10 ms.
    const bunched = Array.from({ length: 11 }, (_, index) => 1000 + index);
    assert.ok(heartbeatProblems({ startAt: 1000, endAt: 1010, beatsAt: bunched, closed: true }).length);
    // The same beats at the start of a full second.
    assert.ok(heartbeatProblems({ ...good, beatsAt: bunched }).length);
    // And at its end, or with a hole in the middle.
    assert.ok(heartbeatProblems({ ...good, beatsAt: bunched.map((time) => time + 989) }).length);
    assert.ok(heartbeatProblems({ ...good, beatsAt: even.filter((time) => time < 1300 || time > 1600) }).length);
});
