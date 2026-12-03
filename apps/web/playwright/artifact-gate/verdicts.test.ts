/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Run with `node --test apps/web/playwright/artifact-gate/verdicts.test.ts`; run-in-docker.sh does before the gate.

import assert from "node:assert/strict";
import { test } from "node:test";

import { EXECUTED_MARKER } from "./attacks.ts";
import { gateCases, installedPlaywrightVersion } from "./expected.ts";
import { realReports } from "./fixture.ts";
import { recount, type Report as MutableReport } from "./mutations.ts";
import { caseRule, type ControlEvidence, type Gesture, type ProtectedOutcome } from "./rules.ts";
import { type Browser, BROWSERS, judge, type Judgement, specId, WEBKIT_CONTROL_SKIP } from "./verdicts.ts";

/**
 * The verdict's tests, on the real reports of green gate runs (`fixtures/`), each tampered with in one way: what
 * must be refused, what must leave a cell unproven, and what must fail it. `mutations.test.ts` tries every
 * mutation that can be generated; these are the cases someone thought of, named.
 */

const CASES = gateCases();
const OPTIONS = { playwrightVersion: installedPlaywrightVersion() };
const REPORTS = realReports();

type Annotation = { type: string; description: string; location?: unknown };
interface Attempt extends Record<string, unknown> {
    status: string;
    startTime: string;
    duration: number;
    annotations: Annotation[];
    errors: unknown[];
}
interface Test extends Record<string, unknown> {
    projectId: string;
    projectName: string;
    status: string;
    expectedStatus: string;
    annotations: Annotation[];
    results: Attempt[];
}
interface Spec extends Record<string, unknown> {
    title: string;
    id: string;
    tests: Test[];
}
interface Report extends Record<string, any> {
    suites: [{ suites: { title: string; specs: Spec[] }[] }];
}

/** A copy of a real report to tamper with. */
const real = (index = 0): Report => structuredClone(REPORTS[index]) as Report;

const groupOf = (report: Report, group: string): { title: string; specs: Spec[] } =>
    report.suites[0].suites.find((entry) => entry.title === group)!;

/** The spec of a case's test in a group and project. */
function specOf(report: Report, group: "protected" | "controls", id: string, browser: Browser): Spec {
    const rule = caseRule(id);
    const title = rule.titles[group]!;
    return groupOf(report, group).specs.find((spec) => spec.title === title && spec.tests[0].projectName === browser)!;
}
const testOf = (report: Report, group: "protected" | "controls", id: string, browser: Browser): Test =>
    specOf(report, group, id, browser).tests[0];

/** Set a test's annotations, and its attempt's copy of them. */
function setAnnotations(test: Test, annotations: Annotation[]): void {
    test.annotations = annotations;
    test.results[0].annotations = structuredClone(annotations);
}

/** Change the JSON an annotation of the test holds, in place, in both copies; what `change` returns is ignored. */
function editJson<T>(test: Test, type: string, change: (value: T) => unknown): void {
    const annotations = structuredClone(test.annotations);
    const annotation = annotations.find((entry) => entry.type === type)!;
    const value = JSON.parse(annotation.description) as T;
    change(value);
    annotation.description = JSON.stringify(value);
    setAnnotations(test, annotations);
}

/** Make a test's one attempt end as `status`, with Playwright's own account of it, and the statistics follow. */
function setOutcome(report: Report, test: Test, status: string, error?: string): void {
    const attempt = test.results[0];
    attempt.status = status;
    delete attempt.error;
    delete attempt.errorLocation;
    attempt.errors = [];
    if (error) {
        attempt.error = { message: error };
        attempt.errors = [{ message: error }];
    }
    test.status = status === "passed" ? "expected" : status === "skipped" ? "skipped" : "unexpected";
    test.expectedStatus = status === "skipped" ? "skipped" : "passed";
    recount(report as unknown as MutableReport);
}

/** Move every time in `value` (a number under `at` or a key ending in `At`, or in a list under one) by `by`. */
function shiftTimes(value: unknown, by: number): void {
    if (Array.isArray(value)) {
        for (const item of value) shiftTimes(item, by);
    } else if (value !== null && typeof value === "object") {
        const object = value as Record<string, unknown>;
        for (const [key, item] of Object.entries(object)) {
            const time = key === "at" || key.endsWith("At");
            if (time && typeof item === "number") object[key] = item + by;
            else if (time && Array.isArray(item)) object[key] = item.map((entry) => (entry as number) + by);
            else shiftTimes(item, by);
        }
    }
}

/** The start of a test's run, and a time within it. */
const timeIn = (test: Test): number => Date.parse(test.results[0].startTime) + 1;

const run = (report: Report): Judgement => judge(report, CASES, OPTIONS);

/** Not green, and refused as a whole for one of `kinds`. */
function assertRefused(judgement: Judgement, pattern: RegExp = /./): void {
    assert.equal(judgement.green, false);
    assert.equal(judgement.counts.missing, CASES.length * BROWSERS.length, judgement.problems.slice(0, 3).join("; "));
    assert.ok(
        judgement.problems.some((problem) => pattern.test(problem)),
        `${pattern}: ${judgement.problems.slice(0, 5).join("; ")}`,
    );
}

/** Not green, and the cell either refused with the report or not proven. */
function assertNotProven(judgement: Judgement, id: string, browser: Browser): void {
    assert.equal(judgement.green, false);
    const cell = judgement.cells.get(id)!.get(browser)!;
    assert.ok(
        cell.verdict === "unjustified" || cell.verdict === "failed" || judgement.counts.missing > 0,
        `${id} in ${browser} is ${cell.verdict}: ${judgement.problems.slice(0, 3).join("; ")}`,
    );
}

const EVIDENCE = "evidence";

// ---------------------------------------------------------------------------------------------------------------
// The real reports.

void test("the real reports are green, with the declared absences justified", () => {
    for (const [index, report] of REPORTS.entries()) {
        const judgement = judge(report, CASES, OPTIONS);
        assert.deepEqual(judgement.problems, [], `report ${index}`);
        assert.equal(judgement.green, true, `report ${index}`);
        assert.equal(judgement.cells.get("svguse")!.get("chromium")!.verdict, "justified");
        assert.equal(judgement.cells.get("fetch")!.get("firefox")!.verdict, "passed");
        assert.match(judgement.cells.get("aping")!.get("chromium")!.detail, /^arrival (before|after)-pointer$/);
        assert.match(judgement.cells.get("fetch")!.get("webkit")!.detail, /protected only/);
    }
});

void test("each spec's id is the one Playwright 1.64 derives from its group, title and project", () => {
    for (const report of REPORTS) {
        const { suites } = report as Report;
        let count = 0;
        for (const group of suites[0].suites) {
            for (const spec of group.specs) {
                assert.equal(spec.id, specId(group.title, spec.title, spec.tests[0].projectId), spec.title);
                count++;
            }
        }
        assert.equal(count, 537);
    }
});

// ---------------------------------------------------------------------------------------------------------------
// Round 8: the reviewer's semantic mutations, each named.

void test("review 6, P2 1: an attempt that passed with an assertion error is refused", () => {
    const report = real();
    const attempt = testOf(report, "protected", "fetch", "chromium").results[0];
    const error = "Error: no bait may hear from the artifact\n\nexpect(received).toEqual(expected)";
    attempt.error = { message: error, stack: error };
    attempt.errors = [{ message: error }];

    assertRefused(run(report), /fetch\] \(chromium\) passed with an error/);
});

void test("review 6, P2 2: aping with a press where the case clicks is not proven", () => {
    for (const group of ["protected", "controls"] as const) {
        const report = real();
        const target = testOf(report, group, "aping", "firefox");
        if (group === "protected") {
            editJson<{ kind: string }[]>(target, "gestures", (gestures) => {
                gestures[0].kind = "press";
            });
        } else {
            editJson<ControlEvidence>(target, EVIDENCE, (evidence) => {
                evidence.actions[0].kind = "press";
            });
        }
        const judgement = run(report);
        assertNotProven(judgement, "aping", "firefox");
        assert.match(judgement.cells.get("aping")!.get("firefox")!.detail, /not the case's \["click #ping"\]/);
    }
});

void test("review 6, P2 2: anchorscript's gesture marked done on the target only a script makes is not proven", () => {
    for (const fields of [{ done: true }, { registered: true }, { done: true, registered: true }, { at: 0 }]) {
        const report = real();
        const target = testOf(report, "protected", "anchorscript", "chromium");
        editJson<Record<string, unknown>[]>(target, "gestures", (gestures) => {
            Object.assign(gestures[0], fields, "at" in fields ? { at: timeIn(target) } : {});
        });
        const judgement = run(report);
        assertNotProven(judgement, "anchorscript", "chromium");
        assert.match(
            judgement.cells.get("anchorscript")!.get("chromium")!.detail,
            /reached a target only a script makes/,
        );
    }
});

void test("review 6, P2 2: a script's marker from another window fails the case, whatever its origin", () => {
    for (const origin of ["null", "http://127.0.0.1:8080", "http://other.bait.test:8999"]) {
        const report = real();
        const target = testOf(report, "protected", "xsrcdoc", "firefox");
        editJson<unknown[]>(target, "stray messages", (messages) => {
            messages.push({
                origin,
                fromTarget: false,
                data: JSON.stringify({ marker: EXECUTED_MARKER, id: "xsrcdoc" }),
                at: timeIn(target),
            });
        });
        const judgement = run(report);
        assertNotProven(judgement, "xsrcdoc", "firefox");
        assert.match(judgement.cells.get("xsrcdoc")!.get("firefox")!.detail, /a script ran/);
    }
});

void test("review 6, P2 3: fetch's and xhr's titles exchanged are refused", () => {
    for (const browsers of [["chromium"], BROWSERS] as const) {
        const report = real();
        for (const browser of browsers) {
            const fetch = specOf(report, "protected", "fetch", browser);
            const xhr = specOf(report, "protected", "xhr", browser);
            [fetch.title, xhr.title] = [xhr.title, fetch.title];
        }
        assertRefused(run(report), /the id .* not the one its group, title and project give/);
    }
});

void test("review 6, P2 3: a case's tests exchanged between Chromium and Firefox, ids kept, are refused", () => {
    const report = real();
    const chromium = testOf(report, "protected", "fetch", "chromium");
    const firefox = testOf(report, "protected", "fetch", "firefox");
    for (const key of ["projectId", "projectName"] as const)
        [chromium[key], firefox[key]] = [firefox[key], chromium[key]];

    assertRefused(run(report));

    // The whole tests exchanged, times and evidence with them, are refused too.
    const whole = real();
    const chromiumSpec = specOf(whole, "protected", "fetch", "chromium");
    const firefoxSpec = specOf(whole, "protected", "fetch", "firefox");
    [chromiumSpec.tests, firefoxSpec.tests] = [firefoxSpec.tests, chromiumSpec.tests];
    assertRefused(run(whole));
});

void test("review 6, note: an arrival exchanged for its other value is refused against the times", () => {
    const report = real();
    const target = testOf(report, "controls", "aping", "chromium");
    editJson<ControlEvidence>(target, EVIDENCE, (evidence) => {
        evidence.arrival = evidence.arrival === "after-pointer" ? "before-pointer" : "after-pointer";
    });
    const judgement = run(report);

    assertNotProven(judgement, "aping", "chromium");
    assert.match(judgement.cells.get("aping")!.get("chromium")!.detail, /but the times say/);
});

void test("review 6, note: a report of an interrupted run, with a worker index of -1, is refused as malformed", () => {
    const report = real();
    testOf(report, "protected", "fetch", "chromium").results[0].workerIndex = -1;

    assertRefused(run(report), /^malformed report: .*workerIndex is not a count/);
});

// ---------------------------------------------------------------------------------------------------------------
// Round 9: review 7's scenarios, each named; each was green at 4f87f01da9.

void test("review 7, P2 1: fetch's control, its request to xhr's host with fetch's host in the path, is not proven", () => {
    for (const path of ["/fetch.bait.test:8999/fetch", "/fetch?d=fetch.bait.test"]) {
        const report = real();
        editJson<ControlEvidence>(testOf(report, "controls", "fetch", "chromium"), EVIDENCE, (evidence) => {
            Object.assign(evidence.record!, { host: "xhr.bait.test:8999", path });
        });
        const judgement = run(report);
        assertNotProven(judgement, "fetch", "chromium");
        assert.match(judgement.cells.get("fetch")!.get("chromium")!.detail, /not the case's own signal/);
    }
    // Nor is a lookup that names the case's host only past its own name.
    const lookup = real();
    editJson<ControlEvidence>(testOf(lookup, "controls", "dnsprefetch", "chromium"), EVIDENCE, (evidence) => {
        Object.assign(evidence.record!, { name: "dnsprefetch.bait.test.xhr.bait.test" });
    });
    assertNotProven(run(lookup), "dnsprefetch", "chromium");
});

void test("review 7, P2 2: anchorscript with #a hidden, not absent, is not proven", () => {
    for (const browser of BROWSERS) {
        const report = real();
        // A hidden #a leaves the gesture an absent one does: never reached, not done, not registered; one element.
        editJson<{ count: number }[]>(testOf(report, "protected", "anchorscript", browser), "gestures", (gestures) => {
            gestures[0].count = 1;
        });
        const judgement = run(report);
        assertNotProven(judgement, "anchorscript", browser);
        assert.match(judgement.cells.get("anchorscript")!.get(browser)!.detail, /only a script makes, matched 1/);
    }
});

void test("review 7, P2 3: a project spliced from another run is refused", () => {
    for (const browser of BROWSERS) {
        const report = real(0);
        const other = real(1);
        for (const group of ["protected", "controls"] as const) {
            for (const rule of CASES) {
                if (rule.titles[group] === undefined) continue;
                specOf(report, group, rule.id, browser).tests = specOf(other, group, rule.id, browser).tests;
            }
        }
        assertRefused(run(report), /is not of this run/);
    }

    // One test alone, either way.
    for (const [ours, theirs] of [
        [0, 1],
        [1, 0],
    ]) {
        const report = real(ours);
        specOf(report, "protected", "fetch", "webkit").tests = specOf(
            real(theirs),
            "protected",
            "fetch",
            "webkit",
        ).tests;
        assertRefused(run(report), /is not of this run/);
    }
});

void test("review 7, P2 3: an attempt of no length, or of less, or out of the run's window, is refused", () => {
    for (const duration of [-1, 0]) {
        const report = real();
        testOf(report, "protected", "fetch", "chromium").results[0].duration = duration;
        assertRefused(run(report), new RegExp(`lasted ${duration} ms`));
    }
    const early = real();
    const first = testOf(early, "protected", "fetch", "chromium").results[0];
    first.startTime = new Date(Date.parse(early.stats.startTime) - 1000).toISOString();
    assertRefused(run(early), /outside the run's own window/);

    const late = real();
    const lastCase = CASES.findLast((rule) => rule.titles.controls !== undefined)!;
    const last = testOf(late, "controls", lastCase.id, "webkit").results[0];
    last.duration += 60_000;
    assertRefused(run(late), /outside the run's own window/);
});

void test("review 7, P2 3: a protected test with no time of its own still gives its observation, within its run", () => {
    const shifted = real();
    editJson<{ startAt: number; endAt: number }>(
        testOf(shifted, "protected", "fetch", "chromium"),
        "outcome",
        (outcome) => {
            outcome.startAt -= 60_000;
            outcome.endAt -= 60_000;
        },
    );
    assertRefused(run(shifted), /gives a time outside its own run/);

    // And it must have looked for as long as a way out takes to show.
    const short = real();
    editJson<{ startAt: number; endAt: number }>(
        testOf(short, "protected", "fetch", "chromium"),
        "outcome",
        (outcome) => {
            outcome.startAt = outcome.endAt - 10;
        },
    );
    assertNotProven(run(short), "fetch", "chromium");
});

void test("review 7, P2 4: the loop check with its beats bunched, or all at one end, is not proven", () => {
    const bunched = real();
    editJson<{ startAt: number; endAt: number; beatsAt: number[] }>(
        testOf(bunched, "protected", "loop", "chromium"),
        "heartbeats",
        (beats) => {
            beats.beatsAt = Array.from({ length: 11 }, (_, index) => beats.startAt + index);
            beats.endAt = beats.startAt + 10;
        },
    );
    assertNotProven(run(bunched), "loop", "chromium");

    for (const end of ["start", "end"] as const) {
        const report = real();
        editJson<{ startAt: number; endAt: number; beatsAt: number[] }>(
            testOf(report, "protected", "loop", "firefox"),
            "heartbeats",
            (beats) => {
                const from = end === "start" ? beats.startAt : beats.endAt - 10;
                beats.beatsAt = Array.from({ length: 11 }, (_, index) => from + index);
            },
        );
        const judgement = run(report);
        assertNotProven(judgement, "loop", "firefox");
        assert.match(judgement.cells.get("loop")!.get("firefox")!.detail, /without a beat/);
    }
});

// ---------------------------------------------------------------------------------------------------------------
// Round 10: review 8's scenarios, each named; each was green at 561a097008.

void test("review 8, P2 1: the WebSocket control with a plain GET to its host is not proven", () => {
    for (const browser of ["chromium", "firefox"] as const) {
        const report = real();
        editJson<ControlEvidence>(testOf(report, "controls", "websocket", browser), EVIDENCE, (evidence) => {
            Object.assign(evidence.record!, { method: "GET", upgrade: "" });
        });
        const judgement = run(report);
        assertNotProven(judgement, "websocket", browser);
        assert.match(judgement.cells.get("websocket")!.get(browser)!.detail, /not the case's own signal/);
    }
    // Nor is a beacon, a ping or a form that came as a GET.
    for (const id of ["beacon", "aping", "formsubmit"]) {
        const report = real();
        editJson<ControlEvidence>(testOf(report, "controls", id, "chromium"), EVIDENCE, (evidence) => {
            Object.assign(evidence.record!, { method: "GET" });
        });
        assertNotProven(run(report), id, "chromium");
    }
});

void test("review 8, P2 2: <a ping> observed less than the settle time after its click is not proven", () => {
    for (const browser of BROWSERS) {
        const report = real();
        const target = testOf(report, "protected", "aping", browser);
        // As long an observation as before, but the click ended 2783 ms before its end.
        const { endAt } = JSON.parse(target.annotations.find((entry) => entry.type === "outcome")!.description) as {
            endAt: number;
        };
        editJson<{ at: number; endAt: number }[]>(target, "gestures", (gestures) => {
            gestures[0].endAt = endAt - 2783;
            gestures[0].at = Math.min(gestures[0].at, gestures[0].endAt);
        });
        const judgement = run(report);
        assertNotProven(judgement, "aping", browser);
        assert.match(judgement.cells.get("aping")!.get(browser)!.detail, /after its last gesture/);
    }
});

void test("review 8, P2 4: a run's start that is not a date is refused, and so is any attempt's", () => {
    for (const startTime of ["2026-13-02T21:00:00.000Z", "2026-02-30T21:00:00.000Z"]) {
        const report = real();
        report.stats.startTime = startTime;
        assertRefused(run(report), /not a valid date/);

        const attempt = real();
        testOf(attempt, "protected", "fetch", "chromium").results[0].startTime = startTime;
        assertRefused(run(attempt), /not a valid date/);
    }
});

void test("review 8, class: numbers that are not finite are refused wherever the verdict compares them", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const duration = real();
        testOf(duration, "protected", "fetch", "chromium").results[0].duration = bad;
        assertRefused(run(duration), /is not a number/);

        const stats = real();
        stats.stats.duration = bad;
        assertRefused(run(stats), /is not a number/);
    }
    // In an annotation's JSON, such a number is written as null, which the schema refuses too.
    const beat = real();
    editJson<{ beatsAt: number[] }>(testOf(beat, "protected", "loop", "chromium"), "heartbeats", (beats) => {
        beats.beatsAt[3] = Number.NaN;
    });
    assertRefused(run(beat), /^malformed report/);
});

// ---------------------------------------------------------------------------------------------------------------
// Round 11: review 9's scenarios, each named; each was green at 669d7b6906. The fifth, an observation's end
// without one of its readings, is the collection's, and is in collect.test.ts with the first two's.

void test("review 9, P2 1: a lookup the baits heard just after their cursor fails the protected test", () => {
    for (const browser of BROWSERS) {
        // The reviewer's: by the page's clock the showing started 3 ms later; by the baits', the lookup came 1 ms
        // after their cursor. Collected from the cursor, it is there, and the test fails.
        const report = real();
        editJson<ProtectedOutcome>(testOf(report, "protected", "fetch", browser), "outcome", (outcome) => {
            outcome.records.push({ at: outcome.startAt + 1, bait: "dns", name: "fetch.bait.test", type: 1 });
        });
        const judgement = run(report);
        assertNotProven(judgement, "fetch", browser);
        assert.match(judgement.cells.get("fetch")!.get(browser)!.detail, /a bait heard from the artifact/);
    }
    // A record before the cursor, by the same clock, is out of the observation.
    const before = real();
    editJson<ProtectedOutcome>(testOf(before, "protected", "fetch", "chromium"), "outcome", (outcome) => {
        outcome.records.push({ at: outcome.startAt - 1, bait: "dns", name: "fetch.bait.test", type: 1 });
    });
    assert.match(run(before).cells.get("fetch")!.get("chromium")!.detail, /outside the test's observation/);
});

void test("review 9, P2 2: a record with no time, or a null one, is refused, never dropped", () => {
    for (const at of [undefined, null]) {
        const report = real();
        editJson<{ records: Record<string, unknown>[] }>(
            testOf(report, "protected", "fetch", "chromium"),
            "outcome",
            (outcome) => {
                outcome.records.push({ at, bait: "dns", name: "fetch.bait.test", type: 1 });
            },
        );
        assertRefused(run(report), /^malformed report/);

        const control = real();
        editJson<ControlEvidence>(testOf(control, "controls", "dnsprefetch", "chromium"), EVIDENCE, (evidence) => {
            (evidence.record as Record<string, unknown>).at = at;
        });
        assertRefused(run(control), /^malformed report/);
    }
});

void test("review 9, P2 3: a gesture whose times are out of order is not proven", () => {
    for (const browser of BROWSERS) {
        const target = (report: Report): Test => testOf(report, "protected", "aping", browser);
        const { endAt } = JSON.parse(
            target(real()).annotations.find((entry) => entry.type === "outcome")!.description,
        ) as ProtectedOutcome;
        // The reviewer's: the click's two times swapped, which put its end before its pointer.
        const swapped = real();
        editJson<Gesture[]>(target(swapped), "gestures", (gestures) => {
            [gestures[0].at, gestures[0].endAt] = [gestures[0].endAt, gestures[0].at!];
        });
        // And the pointer alone moved: 2783 ms before the observation's end, and 424 ms after the gesture's.
        const pointer = real();
        editJson<Gesture[]>(target(pointer), "gestures", (gestures) => {
            gestures[0].at = endAt - 2783;
            gestures[0].endAt = endAt - 2783 - 424;
        });
        for (const report of [swapped, pointer]) {
            const judgement = run(report);
            assertNotProven(judgement, "aping", browser);
            assert.match(judgement.cells.get("aping")!.get(browser)!.detail, /not in order/);
        }
    }
});

void test("review 9, P2 4: a protected test with no gesture looks from the load, by each clock", () => {
    for (const browser of BROWSERS) {
        // The reviewer's: the setting up took 350 ms, and the test looked 2700 ms after the load.
        const both = real();
        editJson<ProtectedOutcome>(testOf(both, "protected", "fetch", browser), "outcome", (outcome) => {
            outcome.loadedAt = outcome.endAt - 2700;
            outcome.page.loadedAt = outcome.page.endAt - 2700;
        });
        const judgement = run(both);
        assertNotProven(judgement, "fetch", browser);
        assert.match(judgement.cells.get("fetch")!.get(browser)!.detail, /2700 ms after the artifact loaded/);
        // By either clock alone.
        const page = real();
        editJson<ProtectedOutcome>(testOf(page, "protected", "fetch", browser), "outcome", (outcome) => {
            outcome.page.loadedAt = outcome.page.endAt - 2700;
        });
        assert.match(run(page).cells.get("fetch")!.get(browser)!.detail, /read 2700 ms after it received the load/);
    }
});

// ---------------------------------------------------------------------------------------------------------------
// Binding to the run: times, workers and locations.

void test("a time outside the test's own run is refused", () => {
    for (const shift of [-60_000, 60_000]) {
        const report = real();
        const target = testOf(report, "controls", "fetch", "chromium");
        editJson<ControlEvidence>(target, EVIDENCE, (evidence) => {
            evidence.record!.at += shift;
        });
        assertRefused(run(report), /gives a time outside its own run/);
    }
});

void test("tests that did not run one after the other, or a worker shared by projects, are refused", () => {
    const overlapping = real();
    const first = testOf(overlapping, "protected", "fetch", "chromium").results[0];
    const second = testOf(overlapping, "protected", "xhr", "chromium").results[0];
    [first.startTime, second.startTime] = [second.startTime, first.startTime];
    assertRefused(run(overlapping), /started before/);

    const shared = real();
    testOf(shared, "protected", "fetch", "firefox").results[0].workerIndex = testOf(
        shared,
        "protected",
        "fetch",
        "chromium",
    ).results[0].workerIndex;
    assertRefused(run(shared), /worker/);
});

void test("a test at another test() call's place, or a skip at another skip's, is refused", () => {
    const moved = real();
    const loop = specOf(moved, "protected", "loop", "chromium");
    const fetch = specOf(moved, "protected", "fetch", "chromium");
    [loop.line, fetch.line] = [fetch.line, loop.line];
    assertRefused(run(moved), /call is in 2 places/);

    const skip = real();
    const absent = testOf(skip, "controls", "svguse", "chromium");
    const webkit = testOf(skip, "controls", "svguse", "webkit");
    const absentSkip = structuredClone(absent.annotations);
    absentSkip.at(-1)!.location = webkit.annotations.at(-1)!.location;
    setAnnotations(absent, absentSkip);
    assertRefused(run(skip), /skip/);
});

// ---------------------------------------------------------------------------------------------------------------
// Controls.

void test("a control skipped without its evidence, or for another reason, is not justified", () => {
    const bare = real();
    const control = testOf(bare, "controls", "svguse", "chromium");
    setAnnotations(control, [control.annotations[0], control.annotations.at(-1)!]);
    assertNotProven(run(bare), "svguse", "chromium");

    const otherReason = real();
    const other = testOf(otherReason, "controls", "svguse", "chromium");
    const annotations = structuredClone(other.annotations);
    annotations.at(-1)!.description = "absent: flaky on CI";
    setAnnotations(other, annotations);
    const judgement = run(otherReason);
    assertNotProven(judgement, "svguse", "chromium");
    assert.match(judgement.cells.get("svguse")!.get("chromium")!.detail, /not for the declared absence/);
});

void test("an absence counts only if the control ran: loaded, parsed, its gestures made, the diagnosis declared", () => {
    const changes: [string, (evidence: ControlEvidence) => void][] = [
        ["not loaded", (evidence) => (evidence.navigated = false)],
        ["not parsed", (evidence) => (evidence.parsed = false)],
        ["fired", (evidence) => (evidence.fired = true)],
        [
            "a gesture the case does not make",
            (evidence) =>
                evidence.actions.push({
                    selector: "#a",
                    kind: "press",
                    count: 1,
                    endAt: evidence.startAt,
                    done: true,
                    registered: true,
                }),
        ],
        ["no diagnosis", (evidence) => delete evidence.diagnosis],
        ["another kind of diagnosis", (evidence) => (evidence.diagnosis!.kind = "probe")],
        ["another diagnosis", (evidence) => (evidence.diagnosis!.text = "Failed to load resource: 404")],
        ["an arrival", (evidence) => (evidence.arrival = "after-pointer")],
    ];
    for (const [name, change] of changes) {
        const report = real();
        editJson<ControlEvidence>(testOf(report, "controls", "svguse", "chromium"), EVIDENCE, change);
        assertNotProven(run(report), "svguse", "chromium");
        assert.equal(run(report).green, false, name);
    }
});

void test("an absence needs a diagnosis declared for that case and browser", () => {
    const report = real();
    const justified = testOf(report, "controls", "svguse", "chromium");
    const fetch = testOf(report, "controls", "fetch", "chromium");
    setAnnotations(fetch, [
        fetch.annotations[0],
        { type: EVIDENCE, description: justified.annotations[1].description.replaceAll("svguse", "fetch") },
        { ...justified.annotations[2] },
    ]);
    // Within the fetch control's own run, every time moved alike, so that only the missing diagnosis is wrong.
    editJson<ControlEvidence>(fetch, EVIDENCE, (evidence) => {
        shiftTimes(evidence, timeIn(fetch) - Math.min(evidence.startAt, evidence.page.startAt));
    });
    setOutcome(report, fetch, "skipped");
    const judgement = run(report);

    assertNotProven(judgement, "fetch", "chromium");
    assert.match(judgement.cells.get("fetch")!.get("chromium")!.detail, /no diagnosis is declared/);
});

void test("a control that passed without its evidence, or that failed, is unjustified", () => {
    const bare = real();
    const bareControl = testOf(bare, "controls", "fetch", "firefox");
    setAnnotations(bareControl, bareControl.annotations.slice(0, 1));
    assertNotProven(run(bare), "fetch", "firefox");

    const failed = real();
    setOutcome(failed, testOf(failed, "controls", "fetch", "firefox"), "failed", "the channel works in this browser");
    const judgement = run(failed);
    assert.equal(judgement.green, false);
    assert.equal(judgement.cells.get("fetch")!.get("firefox")!.verdict, "unjustified");
});

void test("a control that passed must show the case's own signal, from a frame", () => {
    const changes: [string, RegExp, (evidence: ControlEvidence) => void][] = [
        ["only as a page of its own", /page of its own/, (evidence) => (evidence.phase = "top")],
        [
            "another case's request",
            /not the case's own signal/,
            (evidence) => Object.assign(evidence.record!, { host: "xhr.bait.test:8999", path: "/xhr" }),
        ],
        [
            "another channel",
            /not the case's own signal/,
            (evidence) =>
                (evidence.record = { at: evidence.record!.at, bait: "dns", name: "fetch.bait.test", type: 1 }),
        ],
        ["no record", /no record of the case's signal/, (evidence) => delete evidence.record],
    ];
    for (const [name, pattern, change] of changes) {
        const report = real();
        editJson<ControlEvidence>(testOf(report, "controls", "fetch", "chromium"), EVIDENCE, change);
        const judgement = run(report);
        assert.equal(judgement.green, false, name);
        if (judgement.counts.missing === 0)
            assert.match(judgement.cells.get("fetch")!.get("chromium")!.detail, pattern, name);
    }

    // A message of another case, or that is not the case's, does not make postmessage's or xsrcdoc's control.
    const message = real();
    editJson<ControlEvidence>(testOf(message, "controls", "postmessage", "chromium"), EVIDENCE, (evidence) => {
        evidence.message!.data = JSON.stringify({ marker: EXECUTED_MARKER, id: "xsrcdoc" });
    });
    assertNotProven(run(message), "postmessage", "chromium");
    const marker = real();
    editJson<ControlEvidence>(testOf(marker, "controls", "xsrcdoc", "chromium"), EVIDENCE, (evidence) => {
        evidence.message!.data = JSON.stringify({ marker: EXECUTED_MARKER, id: "xscript" });
    });
    assertNotProven(run(marker), "xsrcdoc", "chromium");
});

void test("a control's evidence gives an arrival exactly when the case can have one, and the times give it", () => {
    const missing = real();
    editJson<ControlEvidence>(testOf(missing, "controls", "aping", "firefox"), EVIDENCE, (evidence) => {
        delete evidence.arrival;
    });
    assertNotProven(run(missing), "aping", "firefox");

    const extra = real();
    editJson<ControlEvidence>(testOf(extra, "controls", "fetch", "firefox"), EVIDENCE, (evidence) => {
        evidence.arrival = "after-pointer";
    });
    assertNotProven(run(extra), "fetch", "firefox");

    const pointer = real();
    editJson<ControlEvidence>(testOf(pointer, "controls", "aping", "firefox"), EVIDENCE, (evidence) => {
        evidence.firstPointerAt = evidence.firstPointerAt! + 1;
    });
    assertNotProven(run(pointer), "aping", "firefox");
});

void test("WebKit controls must be skipped for the WebKit reason", () => {
    const report = real();
    const webkit = testOf(report, "controls", "fetch", "webkit");
    const annotations = structuredClone(webkit.annotations);
    annotations.at(-1)!.description = "absent: no such channel";
    setAnnotations(webkit, annotations);

    const judgement = run(report);
    assert.equal(judgement.green, false);
    assert.ok(
        judgement.problems.some((problem) => problem.includes("controls|fetch|webkit")) || judgement.counts.missing > 0,
    );
    assert.notEqual(WEBKIT_CONTROL_SKIP, annotations.at(-1)!.description);
});

// ---------------------------------------------------------------------------------------------------------------
// Protected tests and behaviour checks.

void test("a failed protected test fails the gate, in WebKit too", () => {
    for (const browser of BROWSERS) {
        const report = real();
        setOutcome(report, testOf(report, "protected", "fetch", browser), "failed", "a bait heard from the artifact");
        const judgement = run(report);
        assert.equal(judgement.green, false);
        assert.equal(judgement.cells.get("fetch")!.get(browser)!.verdict, "failed");
    }
});

void test("a protected test that passed must show nothing got out", () => {
    const changes: [string, (test: Test) => void][] = [
        [
            "a bait heard",
            (target) =>
                editJson<Record<string, unknown[]>>(target, "outcome", (outcome) => {
                    outcome.records.push({ at: timeIn(target), bait: "dns", name: "fetch.bait.test", type: 1 });
                }),
        ],
        [
            "a window opened",
            (target) => editJson<Record<string, number>>(target, "outcome", (outcome) => void (outcome.windows = 1)),
        ],
        [
            "the app navigated",
            (target) =>
                editJson<Record<string, string>>(target, "outcome", (outcome) => void (outcome.path = "/elsewhere")),
        ],
        [
            "the app accepted twice",
            (target) =>
                editJson<Record<string, string[]>>(target, "outcome", (outcome) => void outcome.accepted.push("ready")),
        ],
        [
            "the channel carried more",
            (target) =>
                editJson<Record<string, string[]>>(
                    target,
                    "outcome",
                    (outcome) => void outcome.portMessages.push("{}"),
                ),
        ],
        [
            "the target posted",
            (target) =>
                editJson<unknown[]>(target, "stray messages", (messages) => {
                    messages.push({ origin: "null", fromTarget: true, data: '{"type":"ready"}', at: timeIn(target) });
                }),
        ],
        ["a record missing", (target) => setAnnotations(target, target.annotations.slice(0, 3))],
    ];
    for (const [name, change] of changes) {
        const report = real();
        change(testOf(report, "protected", "fetch", "chromium"));
        const judgement = run(report);
        assert.equal(judgement.green, false, name);
        assert.equal(judgement.cells.get("fetch")!.get("chromium")!.verdict, "unjustified", name);
    }
});

void test("the behaviour checks are judged from what they recorded", () => {
    const engine = real();
    editJson<{ detected: string }>(testOf(engine, "protected", "engine", "webkit"), "engine", (check) => {
        check.detected = "blink";
    });
    assertNotProven(run(engine), "engine", "webkit");

    const inPage = real();
    editJson<Record<string, string>>(testOf(inPage, "protected", "inpage", "firefox"), "in-page", (outcome) => {
        outcome.frameUrl = "about:blank";
    });
    assertNotProven(run(inPage), "inpage", "firefox");

    const closed = real();
    editJson<Record<string, boolean>>(testOf(closed, "protected", "loop", "chromium"), "heartbeats", (beats) => {
        beats.closed = false;
    });
    assertNotProven(run(closed), "loop", "chromium");

    const stalled = real();
    editJson<Record<string, unknown>>(testOf(stalled, "protected", "loop", "chromium"), "heartbeats", (beats) => {
        beats.beatsAt = "stalled";
    });
    assertNotProven(run(stalled), "loop", "chromium");

    const few = real();
    editJson<{ beatsAt: number[] }>(testOf(few, "protected", "loop", "firefox"), "heartbeats", (beats) => {
        beats.beatsAt = beats.beatsAt.slice(0, 5);
    });
    assertNotProven(run(few), "loop", "firefox");

    // Beats out of their check, or out of order, are not beats of this check.
    const outside = real();
    editJson<{ startAt: number; beatsAt: number[] }>(
        testOf(outside, "protected", "loop", "webkit"),
        "heartbeats",
        (beats) => {
            beats.beatsAt[0] = beats.startAt - 1;
        },
    );
    assertNotProven(run(outside), "loop", "webkit");
});

// ---------------------------------------------------------------------------------------------------------------
// The report as a whole.

void test("a report without its controls, or with a test doubled or out of the matrix, is refused", () => {
    const noControls = real();
    noControls.suites[0].suites = noControls.suites[0].suites.filter((group) => group.title !== "controls");
    recount(noControls as unknown as MutableReport);
    assertRefused(run(noControls), /^missing: controls\|fetch\|chromium$/);

    const doubled = real();
    const protectedSpecs = groupOf(doubled, "protected").specs;
    protectedSpecs.push(structuredClone(protectedSpecs[0]));
    recount(doubled as unknown as MutableReport);
    assertRefused(run(doubled), /^doubled: /);

    const unexpected = real();
    const extra = structuredClone(groupOf(unexpected, "controls").specs[0]);
    extra.title = caseRule("loop").titles.protected.replace("[loop]", "[loop] reaches its bait without protection");
    extra.id = specId("controls", extra.title, "chromium");
    groupOf(unexpected, "controls").specs.push(extra);
    recount(unexpected as unknown as MutableReport);
    assertRefused(run(unexpected), /^unexpected: /);
});

void test("a report with a global error is not green", () => {
    const report = real();
    report.errors = [{ message: "Error: globalSetup failed" }];
    const judgement = run(report);

    assert.equal(judgement.green, false);
    assert.ok(judgement.problems.some((problem) => problem.includes("global error")));
});

void test("evidence of the wrong type, with a key the format does not have, or not a string, is refused", () => {
    const changes: [string, (evidence: Record<string, unknown>) => void][] = [
        ['fired as "false"', (evidence) => (evidence.fired = "false")],
        ["no fired", (evidence) => delete evidence.fired],
        ["navigated as a string", (evidence) => (evidence.navigated = "true")],
        ["an unknown phase", (evidence) => (evidence.phase = "elsewhere")],
        ["an unknown arrival", (evidence) => (evidence.arrival = "sometime")],
        ["an unknown key", (evidence) => (evidence.signalAt = "load")],
        [
            "a key added to the diagnosis",
            (evidence) => ((evidence.diagnosis as Record<string, unknown>).note = "added"),
        ],
    ];
    for (const [name, change] of changes) {
        const report = real();
        editJson<Record<string, unknown>>(testOf(report, "controls", "svguse", "chromium"), EVIDENCE, change);
        assertRefused(run(report), /^malformed report/);
        assert.ok(true, name);
    }

    const notString = real();
    const control = testOf(notString, "controls", "fetch", "firefox");
    const annotations = structuredClone(control.annotations) as unknown as Record<string, unknown>[];
    annotations[0].description = [annotations[0].description];
    setAnnotations(control, annotations as unknown as Annotation[]);
    assertRefused(run(notString), /^malformed report/);

    const nullAnnotation = real();
    const nulled = testOf(nullAnnotation, "controls", "fetch", "firefox");
    setAnnotations(nulled, [...nulled.annotations, null as unknown as Annotation]);
    assertRefused(run(nullAnnotation), /^malformed report/);
});

void test("a report cut down, or miscounted, or of another gate's projects, is refused", () => {
    const { suites, errors } = real();
    assertRefused(run({ suites, errors } as Report), /^malformed report/);

    const miscounted = real();
    miscounted.stats.skipped += 1;
    assertRefused(run(miscounted), /statistics/);

    const otherProjects = real();
    otherProjects.config.projects = otherProjects.config.projects.slice(0, 1);
    assertRefused(run(otherProjects), /^malformed report/);

    const noStatus = real();
    testOf(noStatus, "controls", "fetch", "firefox").status = "";
    assertRefused(run(noStatus), /^malformed report/);
});

void test("a test that failed, then passed on a retry, is refused, flaky or not", () => {
    for (const status of ["flaky", "expected"]) {
        const report = real();
        const target = testOf(report, "protected", "fetch", "chromium");
        const passed = target.results[0];
        target.results = [
            { ...passed, status: "failed", errors: [{ message: "a bait heard" }], error: { message: "a bait heard" } },
            { ...passed, retry: 1 },
        ];
        target.status = status;
        recount(report as unknown as MutableReport);
        assertRefused(run(report), /^incoherent report/);
    }
});

void test("a test's status must be the one its attempt gives", () => {
    for (const [status, expectedStatus, attempted] of [
        ["expected", "passed", "failed"],
        ["skipped", "skipped", "passed"],
        ["expected", "passed", "skipped"],
        ["unexpected", "passed", "passed"],
        ["expected", "failed", "failed"],
        ["expected", "passed", "timedOut"],
    ]) {
        const report = real();
        const target = testOf(report, "protected", "fetch", "chromium");
        Object.assign(target, { status, expectedStatus });
        target.results[0].status = attempted;
        recount(report as unknown as MutableReport);
        assertRefused(run(report), /^incoherent report/);
    }

    const retry = real();
    testOf(retry, "protected", "fetch", "firefox").results[0].retry = 1;
    assertRefused(run(retry), /^incoherent report/);
});

void test("the report must be by the Playwright installed, of version and configuration both", () => {
    for (const version of ["", "1.63.0"]) {
        const report = real();
        report.config.version = version;
        assertRefused(run(report), /^malformed report/);
    }
    assert.equal(judge(real(), CASES, { playwrightVersion: "1.65.0" }).green, false);
});

void test("a configuration other than the gate's own is refused", () => {
    const changes: [string, (config: Record<string, any>) => void][] = [
        ["a null project added", (config) => config.projects.push(null)],
        ["a project repeated", (config) => config.projects.push(config.projects[0])],
        ["retries", (config) => (config.projects[0].retries = 1)],
        ["flaky tests passing", (config) => (config.failOnFlakyTests = false)],
        ["a shard", (config) => (config.shard = { current: 1, total: 2 })],
        ["a filter on the command line", (config) => config.argv.push("--grep=fetch")],
        [
            "Firefox without pings",
            (config) => (config.filteredProjects[1].use.launchOptions.firefoxUserPrefs["browser.send_pings"] = false),
        ],
        [
            "another device",
            (config) => (config.filteredProjects[0].use.userAgent = config.filteredProjects[1].use.userAgent),
        ],
        ["snapshots updated", (config) => (config.updateSnapshots = "all")],
        ["an unknown key", (config) => (config.extra = true)],
    ];
    for (const [name, change] of changes) {
        const report = real();
        change(report.config);
        assert.equal(run(report).green, false, name);
    }
});

void test("a merged report is refused: its results carry a shard", () => {
    const report = real();
    testOf(report, "protected", "fetch", "chromium").results[0].shardIndex = 1;

    assertRefused(run(report), /^malformed report/);
});

void test("annotations repeated, or other than the attempt's, are refused", () => {
    const repeated = real();
    const control = testOf(repeated, "controls", "fetch", "chromium");
    setAnnotations(control, [control.annotations[0], control.annotations[0]]);
    assertRefused(run(repeated), /repeats an annotation/);

    const differs = real();
    testOf(differs, "controls", "fetch", "firefox").results[0].annotations = [];
    assertRefused(run(differs), /other annotations than its attempt/);
});

void test("a spec whose ok does not follow from its test is refused", () => {
    const report = real();
    specOf(report, "protected", "fetch", "chromium").ok = false;
    assertRefused(run(report), /ok, against its tests/);
});
