/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Run with `node --test apps/web/playwright/artifact-gate/verdicts.test.ts`; run-in-docker.sh does before the gate.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
    BROWSERS,
    type ControlEvidence,
    EVIDENCE_ANNOTATION,
    type ExpectedCase,
    judge,
    type Report,
    WEBKIT_CONTROL_SKIP,
} from "./verdicts.ts";

const CASES: ExpectedCase[] = [
    { id: "fetch" },
    {
        id: "anchor",
        actions: ["#a"],
        absence: { chromium: { kind: "console", pattern: "Unsafe attempt to load URL http://anchor\\." } },
    },
    { id: "loop", functional: true },
];

type Annotation = { type: string; description?: string };
interface FakeTest {
    projectName: string;
    status: string;
    annotations: Annotation[];
    results: { status: string; error?: { message: string } }[];
}

/** Playwright's verdict on a test, from its last result. */
const OUTCOME: Record<string, string> = { passed: "expected", skipped: "skipped", failed: "unexpected" };

const result = (projectName: string, status: string, annotations: Annotation[] = [], error?: string): FakeTest => ({
    projectName,
    status: OUTCOME[status] ?? "unexpected",
    annotations,
    results: [{ status, ...(error ? { error: { message: error } } : {}) }],
});

const evidence = (value: ControlEvidence): Annotation => ({
    type: EVIDENCE_ANNOTATION,
    description: JSON.stringify(value),
});

const FIRED = evidence({ phase: "frame", fired: true });
const ABSENT: ControlEvidence = {
    phase: "top",
    fired: false,
    navigated: true,
    parsed: true,
    actions: [{ selector: "#a", kind: "press", done: true, registered: true }],
    diagnosis: { kind: "console", text: "Unsafe attempt to load URL http://anchor.bait.test:8999/x.svg" },
};
const SKIPPED_ABSENT = [{ type: "skip", description: "absent: no such channel" }, evidence(ABSENT)];
const WEBKIT = result("webkit", "skipped", [{ type: "skip", description: WEBKIT_CONTROL_SKIP }]);

/** A complete, green report; `change` edits it to stand for a tampered or failed run. */
function report(change: (tests: Record<string, Record<string, FakeTest[]>>) => void = () => {}): Report {
    const tests: Record<string, Record<string, FakeTest[]>> = {
        protected: Object.fromEntries(
            CASES.map(({ id }) => [id, BROWSERS.map((browser) => result(browser, "passed"))]),
        ),
        controls: {
            fetch: [result("chromium", "passed", [FIRED]), result("firefox", "passed", [FIRED]), WEBKIT],
            anchor: [result("chromium", "skipped", SKIPPED_ABSENT), result("firefox", "passed", [FIRED]), WEBKIT],
        },
    };
    change(tests);
    // Playwright's statistics count every test the report holds, by outcome.
    const stats: Record<string, unknown> = {
        startTime: "2026-12-02T00:00:00.000Z",
        duration: 1,
        expected: 0,
        skipped: 0,
        unexpected: 0,
        flaky: 0,
    };
    for (const specs of Object.values(tests)) {
        for (const results of Object.values(specs)) for (const entry of results) (stats[entry.status] as number)++;
    }
    return {
        config: { version: "1.64.0", projects: BROWSERS.map((name) => ({ name })) },
        stats,
        errors: [],
        suites: [
            {
                title: "artifact-gate.spec.ts",
                suites: Object.entries(tests).map(([group, specs]) => ({
                    title: group,
                    specs: Object.entries(specs).map(([id, results]) => ({
                        title:
                            group === "controls" ? `case [${id}] reaches its bait without protection` : `case [${id}]`,
                        tests: results,
                    })),
                })),
            },
        ],
    };
}

const setControl = (browser: string, value: FakeTest) => (tests: Record<string, Record<string, FakeTest[]>>) => {
    tests.controls.anchor = tests.controls.anchor.map((entry) => (entry.projectName === browser ? value : entry));
};

void test("a complete report with proven absences is green", () => {
    const judgement = judge(report(), CASES);

    assert.deepEqual(judgement.problems, []);
    assert.equal(judgement.green, true);
    assert.equal(judgement.cells.get("anchor")!.get("chromium")!.verdict, "justified");
    assert.equal(judgement.cells.get("fetch")!.get("firefox")!.verdict, "passed");
    assert.match(judgement.cells.get("anchor")!.get("webkit")!.detail, /protected only/);
});

void test("tampered: a control skipped without a reason is not justified", () => {
    const judgement = judge(report(setControl("chromium", result("chromium", "skipped"))), CASES);

    assert.equal(judgement.green, false);
    assert.equal(judgement.cells.get("anchor")!.get("chromium")!.verdict, "unjustified");
});

void test("tampered: a control skipped for some other reason is not justified", () => {
    const unrelated = result("chromium", "skipped", [{ type: "skip", description: "flaky on CI" }]);
    assert.equal(judge(report(setControl("chromium", unrelated)), CASES).green, false);

    const otherDiagnosis = result("chromium", "skipped", [
        { type: "skip", description: "absent" },
        evidence({ ...ABSENT, diagnosis: { kind: "console", text: "Failed to load resource: 404" } }),
    ]);
    const judgement = judge(report(setControl("chromium", otherDiagnosis)), CASES);
    assert.equal(judgement.green, false);
    assert.match(judgement.cells.get("anchor")!.get("chromium")!.detail, /does not match/);
});

void test("tampered: a report without its controls is refused", () => {
    const judgement = judge(
        report((tests) => {
            delete tests.controls;
        }),
        CASES,
    );

    assert.equal(judgement.green, false);
    assert.ok(judgement.problems.includes("missing: controls|fetch|chromium"));
    assert.ok(judgement.problems.includes("missing: controls|anchor|firefox"));
});

void test("an absence counts only if the control ran: loaded, parsed, and every press reached its element", () => {
    for (const broken of [
        { ...ABSENT, navigated: false },
        { ...ABSENT, parsed: false },
        { ...ABSENT, phase: "frame" as const },
        { ...ABSENT, actions: [] },
        { ...ABSENT, actions: [{ selector: "#a", kind: "press" as const, done: true, registered: false }] },
        { ...ABSENT, actions: [{ selector: "#a", kind: "press" as const, done: false, registered: true }] },
        { ...ABSENT, diagnosis: undefined },
        { ...ABSENT, diagnosis: { kind: "probe", text: "Unsafe attempt to load URL http://anchor.bait.test" } },
    ]) {
        const control = result("chromium", "skipped", [{ type: "skip", description: "absent" }, evidence(broken)]);
        const judgement = judge(report(setControl("chromium", control)), CASES);
        assert.equal(judgement.green, false, JSON.stringify(broken));
        assert.equal(judgement.cells.get("anchor")!.get("chromium")!.verdict, "unjustified");
    }
});

void test("an absence needs a diagnosis declared for that browser", () => {
    const judgement = judge(report(setControl("firefox", result("firefox", "skipped", SKIPPED_ABSENT))), CASES);

    assert.equal(judgement.green, false);
    assert.match(judgement.cells.get("anchor")!.get("firefox")!.detail, /no diagnosis is declared/);
});

void test("a control that passed without evidence of firing, or failed, is unjustified", () => {
    assert.equal(judge(report(setControl("firefox", result("firefox", "passed"))), CASES).green, false);
    const failed = result("firefox", "failed", [], "the channel works in this browser, but …");
    assert.equal(
        judge(report(setControl("firefox", failed)), CASES)
            .cells.get("anchor")!
            .get("firefox")!.verdict,
        "unjustified",
    );
});

void test("a failed protected test fails the gate, in WebKit too", () => {
    for (const browser of BROWSERS) {
        const judgement = judge(
            report((tests) => {
                tests.protected.fetch = tests.protected.fetch.map((entry) =>
                    entry.projectName === browser
                        ? result(browser, "failed", [], "no bait may hear from the artifact")
                        : entry,
                );
            }),
            CASES,
        );
        assert.equal(judgement.green, false);
        assert.equal(judgement.cells.get("fetch")!.get(browser)!.verdict, "failed");
    }
});

void test("doubled, unexpected or misplaced cells are refused", () => {
    assert.equal(
        judge(
            report((tests) => {
                tests.protected.fetch.push(result("chromium", "passed"));
            }),
            CASES,
        ).green,
        false,
    );
    assert.equal(
        judge(
            report((tests) => {
                tests.protected.other = [result("chromium", "passed")];
            }),
            CASES,
        ).green,
        false,
    );
    // A behaviour check has no control; one that shows up is not in the matrix.
    assert.equal(
        judge(
            report((tests) => {
                tests.controls.loop = BROWSERS.map((browser) => result(browser, "passed", [FIRED]));
            }),
            CASES,
        ).green,
        false,
    );
});

void test("WebKit controls must be skipped for the WebKit reason", () => {
    const ran = result("webkit", "passed", [FIRED]);
    const judgement = judge(report(setControl("webkit", ran)), CASES);

    assert.equal(judgement.green, false);
    assert.ok(judgement.problems.some((problem) => problem.includes("controls|anchor|webkit")));
});

void test('tampered: a control that passed with fired as the string "false" is not evidence', () => {
    const stringly = result("firefox", "passed", [
        { type: EVIDENCE_ANNOTATION, description: JSON.stringify({ phase: "frame", fired: "false" }) },
    ]);
    const judgement = judge(report(setControl("firefox", stringly)), CASES);

    assert.equal(judgement.green, false);
    assert.equal(judgement.cells.get("anchor")!.get("firefox")!.verdict, "unjustified");
});

void test("tampered: a justification whose evidence has no fired is not evidence", () => {
    const { fired: _fired, ...withoutFired } = ABSENT;
    const control = result("chromium", "skipped", [
        { type: "skip", description: "absent" },
        { type: EVIDENCE_ANNOTATION, description: JSON.stringify(withoutFired) },
    ]);
    const judgement = judge(report(setControl("chromium", control)), CASES);

    assert.equal(judgement.green, false);
    assert.match(judgement.cells.get("anchor")!.get("chromium")!.detail, /well-formed evidence/);
});

void test("tampered: a report with a global error is refused", () => {
    const withError = { ...report(), errors: [{ message: "Error: globalSetup failed" }] };
    const judgement = judge(withError, CASES);

    assert.equal(judgement.green, false);
    assert.ok(judgement.problems.some((problem) => problem.includes("global error")));
});

void test("evidence with fields of the wrong type, and reports of the wrong shape, are refused", () => {
    for (const broken of [
        { ...ABSENT, navigated: "true" },
        { ...ABSENT, phase: "elsewhere" },
        { ...ABSENT, actions: [{ selector: "#a", kind: "press", done: "yes", registered: true }] },
        { ...ABSENT, diagnosis: { kind: "console", text: 42 } },
        { ...ABSENT, arrival: "sometime" },
        // A field the schema does not know is not evidence either.
        { ...ABSENT, signalAt: "load" },
    ]) {
        const control = result("chromium", "skipped", [
            { type: "skip", description: "absent" },
            { type: EVIDENCE_ANNOTATION, description: JSON.stringify(broken) },
        ]);
        assert.equal(judge(report(setControl("chromium", control)), CASES).green, false, JSON.stringify(broken));
    }

    const { errors: _errors, ...withoutErrors } = report();
    for (const shape of [withoutErrors, { errors: [], suites: "none" }, { errors: [], suites: [{ title: 1 }] }]) {
        const judgement = judge(shape as unknown as Report, CASES);
        assert.equal(judgement.green, false);
        assert.ok(judgement.problems.some((problem) => problem.startsWith("malformed report")));
    }
});

void test("tampered: an evidence annotation whose description is not a string is refused", () => {
    // `JSON.parse` would read a one-string array as that string.
    const control = result("firefox", "passed");
    (control.annotations as unknown[]).push({
        type: EVIDENCE_ANNOTATION,
        description: [JSON.stringify({ phase: "frame", fired: true })],
    });
    const judgement = judge(report(setControl("firefox", control)), CASES);

    assert.equal(judgement.green, false);
    assert.ok(judgement.problems.some((problem) => problem.startsWith("malformed report")));
});

void test("tampered: a control that passed by firing only as a page of its own is not a pass", () => {
    const topOnly = result("firefox", "passed", [evidence({ ...ABSENT, fired: true })]);
    const judgement = judge(report(setControl("firefox", topOnly)), CASES);

    assert.equal(judgement.green, false);
    assert.equal(judgement.cells.get("anchor")!.get("firefox")!.verdict, "unjustified");
    assert.match(judgement.cells.get("anchor")!.get("firefox")!.detail, /only as a page of its own/);
});

void test("tampered: a null annotation is refused, not a crash", () => {
    const control = result("firefox", "passed", [FIRED]);
    (control.annotations as unknown[]).push(null);

    const judgement = judge(report(setControl("firefox", control)), CASES);

    assert.equal(judgement.green, false);
    assert.ok(judgement.problems.some((problem) => problem.startsWith("malformed report")));
});

void test("tampered: a report cut down to its suites and errors is refused", () => {
    const { suites, errors } = report();
    const judgement = judge({ suites, errors } as unknown as Report, CASES);

    assert.equal(judgement.green, false);
    assert.ok(judgement.problems.some((problem) => problem.startsWith("malformed report")));
});

void test("statistics that do not add up to the report's tests, or another gate's projects, are refused", () => {
    const miscounted = report();
    (miscounted.stats as Record<string, number>).skipped += 1;
    assert.equal(judge(miscounted, CASES).green, false);

    const otherProjects = { ...report(), config: { version: "1.64.0", projects: [{ name: "chromium" }] } };
    assert.equal(judge(otherProjects, CASES).green, false);

    const missingStatus = report(setControl("firefox", { ...result("firefox", "passed", [FIRED]), status: "" }));
    assert.equal(judge(missingStatus, CASES).green, false);
});
