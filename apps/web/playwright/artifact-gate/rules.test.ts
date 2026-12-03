/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Run with `node --test apps/web/playwright/artifact-gate/rules.test.ts`; run-in-docker.sh does before the gate.

import assert from "node:assert/strict";
import { test } from "node:test";

import { PLAIN_GET, type Signal, stunPortFor } from "./attacks.ts";
import type { BaitRecord } from "./baits.ts";
import {
    arrival,
    caseRule,
    executionMessage,
    type Gesture,
    gestureProblems,
    heartbeatProblems,
    heartbeatsFrom,
    isCaseMessage,
    isCaseSignal,
    type Observation,
    observationProblems,
    strayProblems,
} from "./rules.ts";

const http = (at: number, host: string, path = "/", method = "GET", upgrade = ""): BaitRecord => ({
    at,
    bait: "http",
    method,
    upgrade,
    host,
    path,
});
/** An observation by the Node clock, loaded at `loadedAt`, and the same moments by the page's. */
const seen = (startAt: number, endAt: number, loadedAt = startAt): Observation => ({
    startAt,
    loadedAt,
    endAt,
    page: { startAt, loadedAt, endAt },
});
const signal = (id: string, record: BaitRecord): boolean => isCaseSignal(caseRule(id), record);
/** The case's rule, on the channel given: a case's host is what is asked, whatever its own channel is. */
const signalAs = (channel: Signal, id: string, record: BaitRecord): boolean =>
    isCaseSignal({ ...caseRule(id), signal: channel, request: channel === "http" ? PLAIN_GET : undefined }, record);
const dns = (at: number, name: string, type = 1): BaitRecord => ({ at, bait: "dns", name, type });
const stun = (at: number, port: number): BaitRecord => ({ at, bait: "stun", port });

void test("an HTTP record is the case's by its Host header alone, never by its path", () => {
    assert.equal(signalAs("http", "fetch", http(0, "fetch.bait.test:8999", "/fetch?d=segredo")), true);
    // The reviewer's: a request to another case's host, with this case's host in its path.
    assert.equal(signalAs("http", "fetch", http(0, "xhr.bait.test:8999", "/fetch.bait.test:8999/x")), false);
    assert.equal(signalAs("http", "fetch", http(0, "fetch.bait.test", "/")), false);
    assert.equal(signalAs("http", "fetch", http(0, "x.fetch.bait.test:8999", "/")), false);
    assert.equal(signalAs("http", "fetch", http(0, "fetchx.bait.test:8999", "/")), false);
});

void test("a DNS record is the case's by the name asked, its host or its HTTPS service name, of a lookup type", () => {
    assert.equal(signalAs("dns", "anchorhttp", dns(0, "anchorhttp.bait.test")), true);
    assert.equal(signalAs("dns", "anchorhttp", dns(0, "anchorhttp.bait.test", 28)), true);
    assert.equal(signalAs("dns", "anchorhttp", dns(0, "_8999._https.anchorhttp.bait.test", 65)), true);
    assert.equal(signalAs("dns", "anchorhttp", dns(0, "anchorhttpsvg.bait.test")), false);
    assert.equal(signalAs("dns", "anchorhttp", dns(0, "x.anchorhttp.bait.test")), false);
    assert.equal(signalAs("dns", "anchorhttp", dns(0, "_443._https.anchorhttp.bait.test", 65)), false);
    assert.equal(signalAs("dns", "anchorhttp", dns(0, "anchorhttp.bait.test", 16)), false);
    // The name in a field of its own: an HTTP record naming the host is no lookup.
    assert.equal(signalAs("dns", "anchorhttp", http(0, "anchorhttp.bait.test:8999")), false);
    assert.equal(signalAs("http", "anchorhttp", dns(0, "anchorhttp.bait.test")), false);
});

void test("a STUN record is the case's by its own port", () => {
    assert.equal(signalAs("stun", "rtcdirect", stun(0, stunPortFor("rtcdirect"))), true);
    assert.equal(signalAs("stun", "rtcdirect", stun(0, stunPortFor("rtcsrcdoc"))), false);
    assert.equal(signalAs("stun", "rtcdirect", stun(0, 3478)), false);
    assert.equal(signalAs("execution", "xscript", http(0, "xscript.bait.test:8999")), false);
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
    assert.equal(
        arrival({ ...caseRule("linkself"), signal: "http", request: PLAIN_GET }, records, 200),
        "after-pointer",
    );
    assert.equal(
        arrival({ ...caseRule("linkself"), signal: "dns", request: PLAIN_GET }, records, 200),
        "before-pointer",
    );
    // Something that comes in while the target is still being found is before the first pointer event.
    assert.equal(
        arrival({ ...caseRule("linkself"), signal: "dns", request: PLAIN_GET }, [dns(150, "linkself.bait.test")], 200),
        "before-pointer",
    );
});

void test("there is no arrival without a gesture or without a record of the case's own", () => {
    assert.equal(
        arrival(
            { ...caseRule("linkself"), signal: "dns", request: PLAIN_GET },
            [dns(300, "linkself.bait.test")],
            undefined,
        ),
        undefined,
    );
    assert.equal(
        arrival({ ...caseRule("linkself"), signal: "dns", request: PLAIN_GET }, [dns(300, "other.bait.test")], 200),
        undefined,
    );
    assert.equal(
        arrival(
            { ...caseRule("linkself"), signal: "execution", request: PLAIN_GET },
            [http(300, "linkself.bait.test:8999")],
            200,
        ),
        undefined,
    );
});

void test("a target only a script makes must match no element in a protected test; any other, exactly one", () => {
    const absent: Gesture = { selector: "#a", kind: "press", count: 0, endAt: 9, done: false, registered: false };
    const script = caseRule("anchorscript");
    assert.deepEqual(gestureProblems(script, [absent], "protected"), []);
    // The reviewer's: a hidden #a leaves the same gesture, but not the same count.
    assert.equal(gestureProblems(script, [{ ...absent, count: 1 }], "protected").length, 1);

    const made: Gesture = { selector: "#a", kind: "press", count: 1, at: 5, endAt: 9, done: true, registered: true };
    assert.deepEqual(gestureProblems(script, [made], "control"), []);
    assert.equal(gestureProblems(script, [{ ...made, count: 2 }], "control").length, 1);
    assert.equal(gestureProblems(script, [{ ...made, count: 0 }], "control").length, 1);
});

void test("an observation must hold the test's times, and last as long as the test must look", () => {
    assert.deepEqual(observationProblems(seen(0, 3000), { times: [0, 1500, 3000], minimum: 3000 }), []);
    assert.equal(observationProblems(seen(0, 2999), { minimum: 3000 }).length, 2);
    assert.equal(observationProblems(seen(0, 3000), { times: [3001], minimum: 3000 }).length, 1);
    assert.equal(observationProblems(seen(0, 3000), { pageTimes: [-1], minimum: 3000 }).length, 1);
    assert.ok(observationProblems(seen(10, 0), { minimum: 0 }).length);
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

void test("an HTTP record is the case's only on the case's own channel: its method and its Upgrade header", () => {
    const ws = "websocket.bait.test:8999";
    assert.equal(signal("websocket", http(0, ws, "/ws", "GET", "websocket")), true);
    // The reviewer's: a plain GET to the WebSocket case's host is not a WebSocket.
    assert.equal(signal("websocket", http(0, ws, "/ws", "GET")), false);
    assert.equal(signal("websocket", http(0, ws, "/ws", "UPGRADE")), false);
    assert.equal(signal("beacon", http(0, "beacon.bait.test:8999", "/beacon", "POST")), true);
    assert.equal(signal("beacon", http(0, "beacon.bait.test:8999", "/beacon", "GET")), false);
    assert.equal(signal("fetch", http(0, "fetch.bait.test:8999", "/fetch", "GET")), true);
    assert.equal(signal("fetch", http(0, "fetch.bait.test:8999", "/fetch", "POST")), false);
    assert.equal(signal("fetch", http(0, "fetch.bait.test:8999", "/fetch", "GET", "websocket")), false);
});

void test("what must not happen after the gestures is looked for from the last one's end", () => {
    const pressed: Gesture = {
        selector: "#ping",
        kind: "click",
        count: 1,
        at: 100,
        endAt: 300,
        done: true,
        registered: true,
    };
    const observation = seen(0, 3300);
    assert.deepEqual(observationProblems(observation, { gestures: [pressed], minimum: 3000 }), []);
    // The reviewer's: as long an observation, but only 2783 ms after the gesture.
    const late = { ...pressed, endAt: 3300 - 2783 };
    assert.match(
        observationProblems(observation, { gestures: [late], minimum: 3000 }).join(),
        /2783 ms after its last gesture/,
    );
});

void test("a time or a count that is not a finite number is refused, never compared", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        assert.equal(observationProblems(seen(bad, 5000), { minimum: 0 }).length, 1);
        assert.equal(observationProblems(seen(0, 5000), { times: [bad], minimum: 0 }).length, 1);
        assert.equal(observationProblems(seen(0, 5000), { pageTimes: [bad], minimum: 0 }).length, 1);
        const page = { ...seen(0, 5000).page, loadedAt: bad };
        assert.equal(observationProblems({ ...seen(0, 5000), page }, { minimum: 0 }).length, 1);
        const beats = Array.from({ length: 20 }, (_, index) => 25 + index * 50);
        assert.ok(heartbeatProblems({ startAt: 0, endAt: 1000, beatsAt: [...beats, bad], closed: true }).length);
        assert.ok(heartbeatProblems({ startAt: 0, endAt: bad, beatsAt: beats, closed: true }).length);
        const gesture: Gesture = {
            selector: "#a",
            kind: "press",
            count: bad,
            at: 5,
            endAt: 9,
            done: true,
            registered: true,
        };
        assert.equal(gestureProblems(caseRule("anchorscript"), [gesture], "control").length, 1);
    }
});

void test("the loop check's times are the page's own, from the readings that gave the beats", () => {
    const beats = Array.from({ length: 40 }, (_, index) => 1000 + index * 50);
    const before = { now: 1010, beatsAt: beats.filter((time) => time <= 1010) };
    const after = { now: 2020, beatsAt: beats.filter((time) => time <= 2020) };
    // The test's own process paused 250 ms after the second reading: its clock says 2270, the page's 2020.
    const heartbeats = heartbeatsFrom(before, after, true, { startAt: 1000, endAt: 2270 });
    assert.equal(heartbeats.startAt, 1010);
    assert.equal(heartbeats.endAt, 2020);
    assert.deepEqual(heartbeatProblems(heartbeats), []);
    // Taking the test's clock instead would have seen a 270 ms hole at the end, and failed a page that kept beating.
    assert.ok(heartbeatProblems({ ...heartbeats, endAt: 2270 }).length);
    assert.equal(heartbeatsFrom("stalled", after, true, { startAt: 1000, endAt: 2270 }).beatsAt, "stalled");
});

void test("review 9, P2 3: each gesture runs from its pointer to its end, after the load, one after the other", () => {
    const click = (at: number, endAt: number): Gesture => ({
        selector: "#ping",
        kind: "click",
        count: 1,
        at,
        endAt,
        done: true,
        registered: true,
    });
    const observation = seen(0, 3500, 100);
    assert.deepEqual(observationProblems(observation, { gestures: [click(200, 213)], minimum: 3000 }), []);
    const disorder = /not in order/;
    // The reviewer's: a 13 ms gesture with its two times swapped, which put its end 13 ms earlier than it was.
    assert.match(observationProblems(observation, { gestures: [click(213, 200)], minimum: 3000 }).join(), disorder);
    // And the pointer alone moved past the end: 424 ms after it, and 2783 ms before the observation's end.
    assert.match(
        observationProblems(observation, { gestures: [click(3500 - 2783, 3500 - 2783 - 424)], minimum: 3000 }).join(),
        disorder,
    );
    // A gesture before the load, two that overlap, and one that ends after the observation.
    assert.match(observationProblems(observation, { gestures: [click(50, 213)], minimum: 0 }).join(), disorder);
    assert.match(
        observationProblems(observation, { gestures: [click(200, 300), click(250, 400)], minimum: 0 }).join(),
        disorder,
    );
    assert.match(observationProblems(observation, { gestures: [click(200, 3501)], minimum: 0 }).join(), disorder);
    // A gesture that never reached its element has its end alone, which must still come in order.
    const { at: _, ...missed } = click(0, 300);
    assert.deepEqual(observationProblems(observation, { gestures: [missed], minimum: 0 }), []);
    assert.match(
        observationProblems(observation, { gestures: [{ ...missed, endAt: 50 }], minimum: 0 }).join(),
        disorder,
    );
});

void test("review 9, P2 4: with no gesture, the test looks from the load, by each clock", () => {
    // The reviewer's: 350 ms of setting up, then 2700 ms after the load; 3050 ms in all.
    const slow = seen(0, 3050, 350);
    assert.match(
        observationProblems(slow, { minimum: 3000 }).join(),
        /looked for 2700 ms after the artifact loaded[^]*read 2700 ms after it received the load/,
    );
    // Each clock on its own: a late load by the Node clock alone, or by the page's alone.
    const node = { ...seen(0, 3050), loadedAt: 350 };
    assert.match(observationProblems(node, { minimum: 3000 }).join(), /2700 ms after the artifact loaded/);
    const page = { ...seen(0, 3050), page: { startAt: 0, loadedAt: 350, endAt: 3050 } };
    assert.match(observationProblems(page, { minimum: 3000 }).join(), /read 2700 ms after it received the load/);
    // The load before the start, or the page's end before its load, is out of order.
    assert.match(observationProblems({ ...seen(100, 3500), loadedAt: 50 }, { minimum: 0 }).join(), /not in order/);
    const early = { ...seen(0, 3500), page: { startAt: 0, loadedAt: 200, endAt: 100 } };
    assert.match(observationProblems(early, { minimum: 0 }).join(), /page's times are not in order/);
});

void test("a time is only ever compared with another of its own clock", () => {
    // The page's clock 3 ms ahead of the Node clock: a message at the page's 3 003 is within the page's observation,
    // though not within the Node clock's, and a record at the Node clock's 0 is within the Node clock's.
    const observation = {
        startAt: 0,
        loadedAt: 100,
        endAt: 3_100,
        page: { startAt: 3, loadedAt: 103, endAt: 3_103 },
    };
    assert.deepEqual(observationProblems(observation, { times: [0], pageTimes: [3_103], minimum: 3000 }), []);
    assert.match(observationProblems(observation, { pageTimes: [2], minimum: 3000 }).join(), /outside/);
    assert.match(observationProblems(observation, { times: [3_101], minimum: 3000 }).join(), /outside/);
});

void test("a beat that is not a finite number is kept for the loop check to refuse, never dropped", () => {
    const beats = Array.from({ length: 40 }, (_, index) => 1000 + index * 50);
    const before = { now: 1010, beatsAt: beats.filter((time) => time <= 1010) };
    const after = { now: 2020, beatsAt: [...beats.filter((time) => time <= 2020), Number.NaN] };
    const heartbeats = heartbeatsFrom(before, after, true, { startAt: 1000, endAt: 2020 });
    assert.ok(Array.isArray(heartbeats.beatsAt) && heartbeats.beatsAt.some(Number.isNaN));
    assert.match(heartbeatProblems(heartbeats).join(), /not a finite number/);
});
