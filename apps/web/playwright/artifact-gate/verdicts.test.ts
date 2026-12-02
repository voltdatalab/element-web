/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Run with `node --test apps/web/playwright/artifact-gate/verdicts.test.ts`; run-in-docker.sh does before the gate.

import assert from "node:assert/strict";
import { test } from "node:test";

import { realReport } from "./fixture.ts";
import {
    BROWSERS,
    type ControlEvidence,
    EVIDENCE_ANNOTATION,
    type ExpectedCase,
    judge,
    type Judgement,
    type Report,
    WEBKIT_CONTROL_SKIP,
} from "./verdicts.ts";

const VERSION = "1.64.0";
const OPTIONS = { playwrightVersion: VERSION };

const CASES: ExpectedCase[] = [
    { id: "fetch", actions: [] },
    {
        id: "anchor",
        actions: ["#a"],
        arrival: true,
        absence: { chromium: { kind: "console", pattern: "Unsafe attempt to load URL http://anchor\\." } },
    },
    { id: "loop", functional: true, heartbeats: true },
];

type Annotation = { type: string; description?: unknown; location?: unknown };
type Attempt = Record<string, unknown> & { status: string; retry: number; annotations: Annotation[] };
interface FakeTest {
    timeout: number;
    annotations: Annotation[];
    expectedStatus: string;
    projectId: string;
    projectName: string;
    results: Attempt[];
    status: string;
}

/** Playwright's verdict on a test, and the status it expects, from its one attempt. */
const OUTCOME: Record<string, { status: string; expectedStatus: string }> = {
    passed: { status: "expected", expectedStatus: "passed" },
    skipped: { status: "skipped", expectedStatus: "skipped" },
    failed: { status: "unexpected", expectedStatus: "passed" },
};

const attempt = (status: string, annotations: Annotation[], error?: string, retry = 0): Attempt => ({
    workerIndex: 0,
    parallelIndex: 0,
    status,
    duration: 1,
    errors: error ? [{ message: error }] : [],
    stdout: [],
    stderr: [],
    retry,
    startTime: "2026-12-02T00:00:00.000Z",
    annotations,
    attachments: [],
    ...(error ? { error: { message: error } } : {}),
});

/** A test as Playwright's JSON reporter writes it, with one attempt. */
const result = (projectName: string, status: string, annotations: Annotation[] = [], error?: string): FakeTest => ({
    timeout: 60000,
    annotations,
    ...OUTCOME[status],
    projectId: projectName,
    projectName,
    results: [attempt(status, annotations, error)],
});

const skip = (description: string): Annotation => ({
    type: "skip",
    description,
    location: { file: "/repo/apps/web/playwright/artifact-gate/artifact-gate.spec.ts", line: 1, column: 1 },
});

const evidence = (value: ControlEvidence): Annotation => ({
    type: EVIDENCE_ANNOTATION,
    description: JSON.stringify(value),
});

const FIRED = evidence({ phase: "frame", fired: true });
const FIRED_AFTER_PRESS = evidence({ phase: "frame", fired: true, arrival: "after-pointer" });
const ABSENT: ControlEvidence = {
    phase: "top",
    fired: false,
    navigated: true,
    parsed: true,
    actions: [{ selector: "#a", kind: "press", done: true, registered: true }],
    diagnosis: { kind: "console", text: "Unsafe attempt to load URL http://anchor.bait.test:8999/x.svg" },
};
const SKIPPED_ABSENT = [evidence(ABSENT), skip("absent: no such channel")];
const WEBKIT = result("webkit", "skipped", [skip(WEBKIT_CONTROL_SKIP)]);

/** What a protected run records: the messages that reached the app's page, and its gestures. */
const protectedRecord = (actions: string[]): Annotation[] => [
    { type: "stray messages", description: "[]" },
    {
        type: "gestures",
        description: JSON.stringify(
            actions.map((selector) => ({ selector, kind: "press", done: true, registered: true })),
        ),
    },
];
const PROTECTED: Record<string, Annotation[]> = {
    fetch: protectedRecord([]),
    anchor: protectedRecord(["#a"]),
    loop: [{ type: "heartbeats", description: "20 → 40" }],
};

/**
 * A complete, green report, of the shape and with the configuration of a real one; `change` edits its tests to
 * stand for a tampered or failed run. The statistics and each spec's `ok` are made to add up afterwards, so that a
 * test fails only for what it changes.
 */
function report(change: (tests: Record<string, Record<string, FakeTest[]>>) => void = () => {}): Report {
    const tests: Record<string, Record<string, FakeTest[]>> = {
        protected: Object.fromEntries(
            CASES.map(({ id }) => [id, BROWSERS.map((browser) => result(browser, "passed", PROTECTED[id]))]),
        ),
        controls: {
            fetch: [result("chromium", "passed", [FIRED]), result("firefox", "passed", [FIRED]), WEBKIT],
            anchor: [
                result("chromium", "skipped", SKIPPED_ABSENT),
                result("firefox", "passed", [FIRED_AFTER_PRESS]),
                WEBKIT,
            ],
        },
    };
    change(tests);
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
    const spec = (title: string, results: FakeTest[]): Record<string, unknown> => ({
        title,
        ok: results.every((entry) => entry.status !== "unexpected"),
        tags: [],
        tests: results,
        id: title,
        file: "artifact-gate.spec.ts",
        line: 1,
        column: 1,
    });
    return {
        config: { ...(realReport().config as object), version: VERSION },
        stats,
        errors: [],
        suites: [
            {
                title: "artifact-gate.spec.ts",
                file: "artifact-gate.spec.ts",
                column: 0,
                line: 0,
                specs: [],
                suites: Object.entries(tests).map(([group, specs]) => ({
                    title: group,
                    file: "artifact-gate.spec.ts",
                    column: 1,
                    line: 1,
                    specs: Object.entries(specs).map(([id, results]) =>
                        spec(
                            group === "controls" ? `case [${id}] reaches its bait without protection` : `case [${id}]`,
                            results,
                        ),
                    ),
                })),
            },
        ],
    };
}

/** The report, as a plain object to tamper with after it is built. */
const editable = (value: Report = report()): Record<string, any> => value as Record<string, any>;

/** The first test of a group's spec for a case, in the report. */
const testOf = (value: Record<string, any>, group: string, id: string, browser: string): FakeTest => {
    const spec = value.suites[0].suites
        .find((entry: { title: string }) => entry.title === group)
        .specs.find((entry: { title: string }) => entry.title.includes(`[${id}]`));
    return spec.tests.find((entry: FakeTest) => entry.projectName === browser);
};

/** Not green, and the cell either refused with the report or not proven. */
function assertNotProven(judgement: Judgement, id: string, browser: "chromium" | "firefox" | "webkit"): void {
    assert.equal(judgement.green, false);
    const verdict = judgement.cells.get(id)!.get(browser)!.verdict;
    assert.ok(
        verdict === "unjustified" ||
            judgement.problems.some((problem) => /^(malformed|incoherent) report/.test(problem)),
        `${id} in ${browser} is ${verdict}: ${judgement.problems.slice(0, 3).join("; ")}`,
    );
}

const setControl = (browser: string, value: FakeTest) => (tests: Record<string, Record<string, FakeTest[]>>) => {
    tests.controls.anchor = tests.controls.anchor.map((entry) => (entry.projectName === browser ? value : entry));
};

void test("a complete report with proven absences is green", () => {
    const judgement = judge(report(), CASES, OPTIONS);

    assert.deepEqual(judgement.problems, []);
    assert.equal(judgement.green, true);
    assert.equal(judgement.cells.get("anchor")!.get("chromium")!.verdict, "justified");
    assert.equal(judgement.cells.get("fetch")!.get("firefox")!.verdict, "passed");
    assert.match(judgement.cells.get("anchor")!.get("webkit")!.detail, /protected only/);
});

void test("tampered: a control skipped without a reason is not justified", () => {
    const judgement = judge(report(setControl("chromium", result("chromium", "skipped"))), CASES, OPTIONS);

    assert.equal(judgement.green, false);
    assert.equal(judgement.cells.get("anchor")!.get("chromium")!.verdict, "unjustified");
});

void test("tampered: a control skipped for some other reason is not justified", () => {
    const unrelated = result("chromium", "skipped", [evidence(ABSENT), skip("flaky on CI")]);
    assert.equal(judge(report(setControl("chromium", unrelated)), CASES, OPTIONS).green, false);

    const otherDiagnosis = result("chromium", "skipped", [
        evidence({ ...ABSENT, diagnosis: { kind: "console", text: "Failed to load resource: 404" } }),
        skip("absent: no such channel"),
    ]);
    const judgement = judge(report(setControl("chromium", otherDiagnosis)), CASES, OPTIONS);
    assert.equal(judgement.green, false);
    assert.match(judgement.cells.get("anchor")!.get("chromium")!.detail, /does not match/);
});

void test("tampered: a report without its controls is refused", () => {
    const judgement = judge(
        report((tests) => {
            delete tests.controls;
        }),
        CASES,
        OPTIONS,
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
        const control = result("chromium", "skipped", [evidence(broken), skip("absent: no such channel")]);
        assertNotProven(judge(report(setControl("chromium", control)), CASES, OPTIONS), "anchor", "chromium");
    }
});

void test("an absence needs a diagnosis declared for that browser", () => {
    const judgement = judge(
        report(setControl("firefox", result("firefox", "skipped", SKIPPED_ABSENT))),
        CASES,
        OPTIONS,
    );

    assert.equal(judgement.green, false);
    assert.match(judgement.cells.get("anchor")!.get("firefox")!.detail, /no diagnosis is declared/);
});

void test("a control that passed without evidence of firing, or failed, is unjustified", () => {
    assert.equal(judge(report(setControl("firefox", result("firefox", "passed"))), CASES, OPTIONS).green, false);
    const failed = result("firefox", "failed", [], "the channel works in this browser, but …");
    assert.equal(
        judge(report(setControl("firefox", failed)), CASES, OPTIONS)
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
                        ? result(browser, "failed", PROTECTED.fetch, "no bait may hear from the artifact")
                        : entry,
                );
            }),
            CASES,
            OPTIONS,
        );
        assert.equal(judgement.green, false);
        assert.equal(judgement.cells.get("fetch")!.get(browser)!.verdict, "failed");
    }
});

void test("doubled, unexpected or misplaced cells are refused", () => {
    assert.equal(
        judge(
            report((tests) => {
                tests.protected.fetch.push(result("chromium", "passed", PROTECTED.fetch));
            }),
            CASES,
            OPTIONS,
        ).green,
        false,
    );
    assert.equal(
        judge(
            report((tests) => {
                tests.protected.other = [result("chromium", "passed", PROTECTED.fetch)];
            }),
            CASES,
            OPTIONS,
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
            OPTIONS,
        ).green,
        false,
    );
});

void test("WebKit controls must be skipped for the WebKit reason", () => {
    const ran = result("webkit", "passed", [FIRED_AFTER_PRESS]);
    const judgement = judge(report(setControl("webkit", ran)), CASES, OPTIONS);

    assert.equal(judgement.green, false);
    assert.ok(judgement.problems.some((problem) => problem.includes("controls|anchor|webkit")));
});

void test('tampered: a control that passed with fired as the string "false" is not evidence', () => {
    const stringly = result("firefox", "passed", [
        { type: EVIDENCE_ANNOTATION, description: JSON.stringify({ phase: "frame", fired: "false" }) },
    ]);
    assertNotProven(judge(report(setControl("firefox", stringly)), CASES, OPTIONS), "anchor", "firefox");
});

void test("tampered: a justification whose evidence has no fired is not evidence", () => {
    const { fired: _fired, ...withoutFired } = ABSENT;
    const control = result("chromium", "skipped", [
        { type: EVIDENCE_ANNOTATION, description: JSON.stringify(withoutFired) },
        skip("absent: no such channel"),
    ]);
    assertNotProven(judge(report(setControl("chromium", control)), CASES, OPTIONS), "anchor", "chromium");
});

void test("tampered: a report with a global error is refused", () => {
    const withError = { ...editable(), errors: [{ message: "Error: globalSetup failed" }] };
    const judgement = judge(withError, CASES, OPTIONS);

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
            { type: EVIDENCE_ANNOTATION, description: JSON.stringify(broken) },
            skip("absent: no such channel"),
        ]);
        assert.equal(
            judge(report(setControl("chromium", control)), CASES, OPTIONS).green,
            false,
            JSON.stringify(broken),
        );
    }

    const { errors: _errors, ...withoutErrors } = editable();
    for (const shape of [withoutErrors, { errors: [], suites: "none" }, { errors: [], suites: [{ title: 1 }] }]) {
        const judgement = judge(shape, CASES, OPTIONS);
        assert.equal(judgement.green, false);
        assert.ok(judgement.problems.some((problem) => problem.startsWith("malformed report")));
    }
});

void test("tampered: an evidence annotation whose description is not a string is refused", () => {
    // `JSON.parse` would read a one-string array as that string.
    const control = result("firefox", "passed", [
        { type: EVIDENCE_ANNOTATION, description: [JSON.stringify({ phase: "frame", fired: true })] },
    ]);
    const judgement = judge(report(setControl("firefox", control)), CASES, OPTIONS);

    assert.equal(judgement.green, false);
    assert.ok(judgement.problems.some((problem) => problem.startsWith("malformed report")));
});

void test("tampered: a control that passed by firing only as a page of its own is not a pass", () => {
    const topOnly = result("firefox", "passed", [evidence({ ...ABSENT, fired: true })]);
    const judgement = judge(report(setControl("firefox", topOnly)), CASES, OPTIONS);

    assert.equal(judgement.green, false);
    assert.equal(judgement.cells.get("anchor")!.get("firefox")!.verdict, "unjustified");
    assert.match(judgement.cells.get("anchor")!.get("firefox")!.detail, /only as a page of its own/);
});

void test("tampered: a null annotation is refused, not a crash", () => {
    const control = result("firefox", "passed", [FIRED_AFTER_PRESS]);
    (control.annotations as unknown[]).push(null);

    const judgement = judge(report(setControl("firefox", control)), CASES, OPTIONS);

    assert.equal(judgement.green, false);
    assert.ok(judgement.problems.some((problem) => problem.startsWith("malformed report")));
});

void test("tampered: a report cut down to its suites and errors is refused", () => {
    const { suites, errors } = editable();
    const judgement = judge({ suites, errors }, CASES, OPTIONS);

    assert.equal(judgement.green, false);
    assert.ok(judgement.problems.some((problem) => problem.startsWith("malformed report")));
});

void test("statistics that do not add up to the report's tests, or another gate's projects, are refused", () => {
    const miscounted = editable();
    miscounted.stats.skipped += 1;
    assert.equal(judge(miscounted, CASES, OPTIONS).green, false);

    const otherProjects = editable();
    otherProjects.config = { ...otherProjects.config, projects: otherProjects.config.projects.slice(0, 1) };
    assert.equal(judge(otherProjects, CASES, OPTIONS).green, false);

    const missingStatus = report(
        setControl("firefox", { ...result("firefox", "passed", [FIRED_AFTER_PRESS]), status: "" }),
    );
    assert.equal(judge(missingStatus, CASES, OPTIONS).green, false);
});

// Round 7: a protected failure must not end in green, and the report must be of the closed schema.

void test("a protected test that failed and then passed on a retry is refused, flaky or not", () => {
    const retried = (status: string) => (tests: Record<string, Record<string, FakeTest[]>>) => {
        const [chromium, ...others] = tests.protected.fetch;
        const failedFirst = attempt("failed", PROTECTED.fetch, "a bait heard from the artifact");
        tests.protected.fetch = [
            { ...chromium, status, results: [failedFirst, attempt("passed", PROTECTED.fetch, undefined, 1)] },
            ...others,
        ];
    };
    for (const status of ["flaky", "expected"]) {
        const judgement = judge(report(retried(status)), CASES, OPTIONS);
        assert.equal(judgement.green, false, status);
        assert.ok(
            judgement.problems.some((problem) => problem.startsWith("incoherent report")),
            judgement.problems.join("; "),
        );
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
        const judgement = judge(
            report((tests) => {
                const [chromium, ...others] = tests.protected.fetch;
                tests.protected.fetch = [
                    { ...chromium, status, expectedStatus, results: [attempt(attempted, PROTECTED.fetch)] },
                    ...others,
                ];
            }),
            CASES,
            OPTIONS,
        );
        assert.equal(judgement.green, false, `${status} ${expectedStatus} ${attempted}`);
    }

    const retry = editable();
    testOf(retry, "protected", "fetch", "firefox").results[0].retry = 1;
    assert.equal(judge(retry, CASES, OPTIONS).green, false);
});

void test("the report must be by the Playwright installed, of version and configuration both", () => {
    for (const version of ["", "1.63.0"]) {
        const value = editable();
        value.config.version = version;
        assert.equal(judge(value, CASES, OPTIONS).green, false, `version ${JSON.stringify(version)}`);
    }
    // The installed version is the reference, not a version written in the code.
    assert.equal(judge(report(), CASES, { playwrightVersion: "1.65.0" }).green, false);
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
        ["an unknown key", (config) => (config.extra = true)],
    ];
    for (const [name, change] of changes) {
        const value = editable();
        value.config = structuredClone(value.config);
        change(value.config);
        assert.equal(judge(value, CASES, OPTIONS).green, false, name);
    }
});

void test("evidence with a key the format does not have, even in its diagnosis, is refused", () => {
    const control = result("chromium", "skipped", [
        evidence({ ...ABSENT, diagnosis: { ...ABSENT.diagnosis!, note: "added" } as ControlEvidence["diagnosis"] }),
        skip("absent: no such channel"),
    ]);
    const judgement = judge(report(setControl("chromium", control)), CASES, OPTIONS);

    assert.equal(judgement.green, false);
    assert.ok(judgement.problems.some((problem) => problem.includes("diagnosis.note")));
});

void test("a merged report is refused: its results carry a shard", () => {
    const merged = editable();
    testOf(merged, "protected", "fetch", "chromium").results[0].shardIndex = 1;

    assert.equal(judge(merged, CASES, OPTIONS).green, false);
});

void test("a protected test that passed must show what it did", () => {
    const withAnnotations = (annotations: Annotation[]) => (tests: Record<string, Record<string, FakeTest[]>>) => {
        tests.protected.anchor = tests.protected.anchor.map((entry) =>
            entry.projectName === "firefox" ? result("firefox", "passed", annotations) : entry,
        );
    };
    for (const annotations of [
        [],
        [PROTECTED.anchor[0]],
        protectedRecord([]),
        [
            PROTECTED.anchor[0],
            { type: "gestures", description: '[{"selector":"#a","kind":"press","done":false,"registered":true}]' },
        ],
        [
            { type: "stray messages", description: '[{"origin":"null","fromTarget":true,"data":"x"}]' },
            PROTECTED.anchor[1],
        ],
    ]) {
        assertNotProven(judge(report(withAnnotations(annotations)), CASES, OPTIONS), "anchor", "firefox");
    }

    const stalled = report((tests) => {
        tests.protected.loop = tests.protected.loop.map((entry) =>
            entry.projectName === "chromium"
                ? result("chromium", "passed", [{ type: "heartbeats", description: "20 → 21" }])
                : entry,
        );
    });
    assertNotProven(judge(stalled, CASES, OPTIONS), "loop", "chromium");
});

void test("a control's evidence says when its signal arrived exactly when the case can have one", () => {
    assertNotProven(
        judge(report(setControl("firefox", result("firefox", "passed", [FIRED]))), CASES, OPTIONS),
        "anchor",
        "firefox",
    );

    const arrivalForNoGesture = report((tests) => {
        tests.controls.fetch = tests.controls.fetch.map((entry) =>
            entry.projectName === "chromium" ? result("chromium", "passed", [FIRED_AFTER_PRESS]) : entry,
        );
    });
    assertNotProven(judge(arrivalForNoGesture, CASES, OPTIONS), "fetch", "chromium");
});

void test("annotations repeated, or other than the attempt's, are refused", () => {
    const repeated = editable();
    const control = testOf(repeated, "controls", "fetch", "chromium");
    control.annotations = [FIRED, FIRED];
    control.results[0].annotations = [FIRED, FIRED];
    assert.equal(judge(repeated, CASES, OPTIONS).green, false);

    const differs = editable();
    testOf(differs, "controls", "fetch", "firefox").results[0].annotations = [];
    assert.equal(judge(differs, CASES, OPTIONS).green, false);
});

void test("a spec whose ok or tags do not follow from its tests and title is refused", () => {
    const notOk = editable();
    notOk.suites[0].suites[0].specs[0].ok = false;
    assert.equal(judge(notOk, CASES, OPTIONS).green, false);

    const tagged = editable();
    tagged.suites[0].suites[0].specs[0].tags = ["fast"];
    assert.equal(judge(tagged, CASES, OPTIONS).green, false);
});
