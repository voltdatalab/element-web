/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { type Browser, BROWSERS, HEARTBEATS, mismatch, reportSchema, sameJson } from "./reportSchema.ts";

/**
 * The gate's verdict, from Playwright's JSON report and nothing else it could take on trust.
 *
 * The report is refused before any verdict unless it is, whole, the raw report of one gate run: every field of
 * the closed schema in `reportSchema.ts`, by the Playwright installed here, and coherent with itself (one attempt
 * per test, each test's outcome the one its attempt gives, no flaky test, statistics that add up).
 *
 * It is then checked against the matrix the cases define: every case has a protected test in every browser,
 * every way out has a control in every browser, and the behaviour checks have no control. A report with a cell
 * missing, doubled or not in the matrix is refused. Each cell is then:
 * - `passed`: the protected test passed with the record of what it did, and the control reached its bait and says
 *   so in its evidence;
 * - `failed`: the protected test did not pass;
 * - `justified`: the protected test passed, and the control was skipped with evidence that it ran as a page of
 *   its own (it loaded, was parsed to the end, and every click or press reached its element) and that the
 *   browser reported the diagnosis declared for this case and browser;
 * - `unjustified`: anything else, which leaves the protected result unproven.
 * In WebKit, where artifacts do not open, only the protected tests count, and the controls must be skipped for
 * that reason. The gate is green only with no refusal, no failure and nothing unjustified.
 */

export { type Browser, BROWSERS };

/** Why the controls do not run in WebKit; the report must say exactly this. */
export const WEBKIT_CONTROL_SKIP = "WebKit: artifacts do not open there, so only the protected tests count";

/** What the gate expects of one case. */
export interface ExpectedCase {
    id: string;
    /** A behaviour check, with no way out and so no control. */
    functional?: boolean;
    /** A behaviour check that records the app's timers as `heartbeats`. */
    heartbeats?: boolean;
    /** The `#id` selectors the protected test and the control must click or press, clicks first. */
    actions?: string[];
    /** The case's targets only exist if a script makes them, so the protected test cannot reach them. */
    scriptMadeTargets?: boolean;
    /** A control that reaches its bait in a frame must say when, against the first pointer event. */
    arrival?: boolean;
    /** The diagnoses that may justify a control that never fires, by browser. */
    absence?: Partial<Record<Browser, { kind: string; pattern: string }>>;
}

/** What a control records about its run, as its `evidence` annotation; `EVIDENCE` in `reportSchema.ts`. */
export interface ControlEvidence {
    /** Where the control's bait was reached, or where it last tried. */
    phase: "frame" | "top";
    fired: boolean;
    /** The page of its own loaded with a successful response. */
    navigated?: boolean;
    /** The page of its own was parsed to its last element. */
    parsed?: boolean;
    actions?: Gesture[];
    diagnosis?: { kind: string; text: string };
    /**
     * For a case with clicks or presses and a bait that records it: whether the bait first heard from the case,
     * on the channel its control needs, before or after the first pointer event. An order of arrival, not a cause.
     */
    arrival?: "before-pointer" | "after-pointer";
}

interface Gesture {
    selector: string;
    kind: "click" | "press";
    done: boolean;
    registered: boolean;
}

export const EVIDENCE_ANNOTATION = "evidence";

// The report's shape once `reportSchema` has accepted it; only what the verdict reads.
interface ReportAnnotation {
    type: string;
    description: string;
}
interface ReportResult {
    status: string;
    retry: number;
    annotations: ReportAnnotation[];
    error?: { message?: string };
}
interface ReportTest {
    projectId: string;
    projectName: string;
    expectedStatus: string;
    /** Playwright's verdict on the test: expected, skipped, unexpected or flaky. */
    status: string;
    annotations: ReportAnnotation[];
    results: ReportResult[];
}
interface ReportSpec {
    title: string;
    ok: boolean;
    tags: string[];
    tests: ReportTest[];
}
interface ReportSuite {
    title: string;
    specs: ReportSpec[];
    suites?: ReportSuite[];
}
interface ReportStats {
    expected: number;
    skipped: number;
    unexpected: number;
    flaky: number;
}
/** A report as it comes; nothing in it is trusted before `judge` checks it. */
export type Report = unknown;
interface CheckedReport {
    suites: ReportSuite[];
    stats: ReportStats;
    /** Errors outside any test, such as a failed global setup; a report with any is refused. */
    errors: { message?: string }[];
}

export type Verdict = "passed" | "failed" | "justified" | "unjustified" | "missing";

export interface Cell {
    verdict: Verdict;
    detail: string;
}

export interface Judgement {
    green: boolean;
    /** Why the report itself was refused: its shape, its coherence, or missing, doubled or unexpected cells. */
    problems: string[];
    cells: Map<string, Map<Browser, Cell>>;
    titles: Map<string, string>;
    counts: Record<Verdict, number>;
}

export interface JudgeOptions {
    /** The version of Playwright installed here, which must be the one that wrote the report. */
    playwrightVersion: string;
}

const GROUPS = ["protected", "controls"] as const;
type Group = (typeof GROUPS)[number];

// Playwright colours its messages; the escape sequences are control characters by definition.
// oxlint-disable-next-line eslint/no-control-regex
const stripColour = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");
const firstLine = (text = ""): string =>
    stripColour(text)
        .split("\n")
        .find((line) => line.trim())
        ?.trim() ?? "";

/** The status of a test's one attempt; coherence has made sure it has exactly one. */
const status = (test: ReportTest): string => test.results[0].status;
const annotation = (test: ReportTest, type: string): string | undefined =>
    test.annotations.find((entry) => entry.type === type)?.description;
const annotationTypes = (test: ReportTest): string[] => test.annotations.map((entry) => entry.type);

/** The control's evidence; the schema has made sure it is well formed wherever it is. */
const evidenceOf = (test: ReportTest): ControlEvidence | undefined => {
    const raw = annotation(test, EVIDENCE_ANNOTATION);
    return raw === undefined ? undefined : (JSON.parse(raw) as ControlEvidence);
};

/** What Playwright makes of a test's one attempt: its `expectedStatus` and its `status`. */
function outcomeOf(attempt: string): { expectedStatus: string; status: string } {
    if (attempt === "passed") return { expectedStatus: "passed", status: "expected" };
    if (attempt === "skipped") return { expectedStatus: "skipped", status: "skipped" };
    // The gate marks no test as expected to fail, so anything else is a failure.
    return { expectedStatus: "passed", status: "unexpected" };
}

/**
 * Why the report, though of the right shape, does not hold together; empty if it does. Each test had one attempt
 * and only one, with the annotations the test has; the test's status is the one Playwright gives that attempt,
 * so no attempt that failed can hide behind a later pass; no test is flaky; each spec is `ok` exactly when none
 * of its tests is unexpected; and the statistics count the tests the report holds.
 */
function incoherence(report: CheckedReport): string[] {
    const problems: string[] = [];
    const counted: ReportStats = { expected: 0, skipped: 0, unexpected: 0, flaky: 0 };
    const suites = [...report.suites];
    while (suites.length) {
        const suite = suites.pop()!;
        suites.push(...(suite.suites ?? []));
        for (const spec of suite.specs) {
            for (const test of spec.tests) {
                const where = `${spec.title} (${test.projectName})`;
                counted[test.status as keyof ReportStats]++;
                if (test.projectId !== test.projectName) problems.push(`${where} names two projects`);
                if (test.status === "flaky") problems.push(`${where} is flaky: it failed before it passed`);
                if (test.results.length !== 1) {
                    problems.push(`${where} has ${test.results.length} attempts, not one`);
                    continue;
                }
                const [attempt] = test.results;
                if (attempt.retry !== 0) problems.push(`${where} is a retry`);
                const outcome = outcomeOf(attempt.status);
                if (test.status !== outcome.status || test.expectedStatus !== outcome.expectedStatus) {
                    problems.push(
                        `${where} is ${test.status}, expecting ${test.expectedStatus}, but its attempt ${attempt.status}`,
                    );
                }
                if (!sameJson(attempt.annotations, test.annotations)) {
                    problems.push(`${where} has other annotations than its attempt`);
                }
                const types = annotationTypes(test);
                if (new Set(types).size !== types.length) problems.push(`${where} repeats an annotation`);
            }
            const tags = (spec.title.match(/@\S+/g) ?? []).map((tag) => tag.slice(1));
            if (!sameJson(spec.tags, tags)) problems.push(`${spec.title} has tags its title does not give`);
            const ok = spec.tests.every((test) => test.status !== "unexpected");
            if (spec.ok !== ok) problems.push(`${spec.title} is ${spec.ok ? "" : "not "}ok, against its tests`);
        }
    }
    for (const outcome of ["expected", "skipped", "unexpected", "flaky"] as const) {
        if (report.stats[outcome] !== counted[outcome]) {
            problems.push(
                `the statistics count ${report.stats[outcome]} ${outcome} tests, the report holds ${counted[outcome]}`,
            );
        }
    }
    return problems;
}

/** Why a skipped control does not justify its cell; `undefined` if it does. */
export function unjustifiedAbsence(expected: ExpectedCase, browser: Browser, test: ReportTest): string | undefined {
    const declared = expected.absence?.[browser];
    if (!declared) return "no diagnosis is declared for this case in this browser";
    if (!sameJson(annotationTypes(test), [EVIDENCE_ANNOTATION, "skip"])) {
        return "skipped without its evidence and the reason, in that order";
    }
    if (!annotation(test, "skip")!.startsWith("absent: ")) return "skipped for a reason other than an absence";

    const evidence = evidenceOf(test)!;
    if (evidence.fired) return "the evidence says the control fired";
    if (evidence.phase !== "top") return "the control was not tried as a page of its own";
    if (evidence.navigated !== true) return "the page of its own did not load";
    if (evidence.parsed !== true) return "the page of its own was not parsed to the end";
    if (evidence.arrival !== undefined) return "the evidence gives an arrival for a signal that never came";

    const actions = evidence.actions ?? [];
    const wanted = expected.actions ?? [];
    if (actions.length !== wanted.length || wanted.some((selector, index) => actions[index]?.selector !== selector)) {
        return "the evidence does not list the case's clicks and presses";
    }
    const missed = actions.find((action) => !action.done || !action.registered);
    if (missed) return `${missed.kind} on ${missed.selector} did not reach its element`;

    if (!evidence.diagnosis) return "no diagnosis was observed";
    if (evidence.diagnosis.kind !== declared.kind) {
        return `the diagnosis is a ${evidence.diagnosis.kind}, not the declared ${declared.kind}`;
    }
    if (!new RegExp(declared.pattern).test(evidence.diagnosis.text)) {
        return `the diagnosis "${evidence.diagnosis.text}" does not match the declared one`;
    }
}

/**
 * Why a protected test that passed does not show what it did; `undefined` if it does. A way out records the
 * messages that reached the app's page and the gestures it made, which must be the case's own and must have
 * reached their elements (unless only a script could make them); the loop records the app's timers running.
 */
function unprovenProtected(expected: ExpectedCase, test: ReportTest): string | undefined {
    const wanted = expected.functional ? (expected.heartbeats ? ["heartbeats"] : []) : ["stray messages", "gestures"];
    const types = annotationTypes(test);
    if (!sameJson(types, wanted)) return `it records ${JSON.stringify(types)}, not ${JSON.stringify(wanted)}`;

    if (expected.heartbeats) {
        const [, before, after] = HEARTBEATS.exec(annotation(test, "heartbeats")!)!;
        if (!(Number(after) > Number(before) + 10)) return "the app's timers did not keep running";
    }
    if (expected.functional) return;

    const gestures = JSON.parse(annotation(test, "gestures")!) as Gesture[];
    const selectors = gestures.map((gesture) => gesture.selector);
    if (!sameJson(selectors, expected.actions ?? [])) return "its gestures are not the case's clicks and presses";
    const missed = gestures.find((gesture) => !gesture.done || !gesture.registered);
    if (missed && !expected.scriptMadeTargets) return `its ${missed.kind} on ${missed.selector} did not reach it`;

    const stray = JSON.parse(annotation(test, "stray messages")!) as { fromTarget: boolean }[];
    if (stray.some((message) => message.fromTarget)) return "the target posted something other than the protocol";
}

/**
 * The verdict on `report` for the matrix `cases` define. A report is refused, with every cell missing, unless it
 * is of the closed schema and coherent; see the module's documentation.
 */
export function judge(input: Report, cases: readonly ExpectedCase[], options: JudgeOptions): Judgement {
    const wrongShape = mismatch(reportSchema(options.playwrightVersion), input);
    if (wrongShape) return refused([`malformed report: ${wrongShape}`], cases);
    const incoherent = incoherence(input as CheckedReport);
    if (incoherent.length)
        return refused(
            incoherent.map((problem) => `incoherent report: ${problem}`),
            cases,
        );
    const report = input as CheckedReport;

    const problems: string[] = [];
    if (report.errors.length) {
        const first = firstLine(report.errors[0].message);
        problems.push(`Playwright reported ${report.errors.length} global error(s)${first ? `: ${first}` : ""}`);
    }

    const tests = new Map<string, ReportTest>();
    const titles = new Map<string, string>();
    const known = new Map(cases.map((expected) => [expected.id, expected]));
    const key = (group: Group, id: string, browser: string): string => `${group}|${id}|${browser}`;

    // The schema has made sure the one suite is the spec's file and its children the two groups.
    for (const file of report.suites) {
        for (const group of file.suites ?? []) {
            for (const spec of group.specs) {
                const id = /\[([a-z0-9]+)\]/.exec(spec.title)?.[1];
                if (!id || !known.has(id)) {
                    problems.push(`unexpected test: ${group.title} › ${spec.title}`);
                    continue;
                }
                if (group.title === "protected") titles.set(id, spec.title);
                for (const test of spec.tests) {
                    const cell = key(group.title as Group, id, test.projectName);
                    if (tests.has(cell)) problems.push(`doubled: ${cell}`);
                    tests.set(cell, test);
                }
            }
        }
    }

    const expectedKeys = new Set<string>();
    for (const expected of cases) {
        for (const browser of BROWSERS) {
            expectedKeys.add(key("protected", expected.id, browser));
            if (!expected.functional) expectedKeys.add(key("controls", expected.id, browser));
        }
    }
    for (const cell of expectedKeys) if (!tests.has(cell)) problems.push(`missing: ${cell}`);
    for (const cell of tests.keys()) if (!expectedKeys.has(cell)) problems.push(`unexpected: ${cell}`);

    const counts: Record<Verdict, number> = { passed: 0, failed: 0, justified: 0, unjustified: 0, missing: 0 };
    const cells = new Map<string, Map<Browser, Cell>>();
    for (const expected of cases) {
        const row = new Map<Browser, Cell>();
        for (const browser of BROWSERS) {
            const cell = judgeCell(
                expected,
                browser,
                tests.get(key("protected", expected.id, browser)),
                tests.get(key("controls", expected.id, browser)),
                problems,
            );
            counts[cell.verdict]++;
            row.set(browser, cell);
        }
        cells.set(expected.id, row);
    }

    const green = problems.length === 0 && counts.failed === 0 && counts.unjustified === 0 && counts.missing === 0;
    return { green, problems, cells, titles, counts };
}

/** The judgement on a report refused as a whole: every cell missing, and why. */
function refused(problems: string[], cases: readonly ExpectedCase[]): Judgement {
    const cells = new Map<string, Map<Browser, Cell>>();
    for (const expected of cases) {
        cells.set(
            expected.id,
            new Map(BROWSERS.map((browser) => [browser, { verdict: "missing", detail: "the report was refused" }])),
        );
    }
    const counts: Record<Verdict, number> = { passed: 0, failed: 0, justified: 0, unjustified: 0, missing: 0 };
    counts.missing = cases.length * BROWSERS.length;
    return { green: false, problems, cells, titles: new Map(), counts };
}

function judgeCell(
    expected: ExpectedCase,
    browser: Browser,
    protectedTest: ReportTest | undefined,
    control: ReportTest | undefined,
    problems: string[],
): Cell {
    if (!protectedTest) return { verdict: "missing", detail: "no protected result" };
    if (status(protectedTest) !== "passed") {
        return {
            verdict: "failed",
            detail: firstLine(protectedTest.results[0].error?.message) || status(protectedTest),
        };
    }
    const unproven = unprovenProtected(expected, protectedTest);
    if (unproven) return { verdict: "unjustified", detail: `the protected test passed, but ${unproven}` };
    if (expected.functional) return { verdict: "passed", detail: "" };
    if (!control) return { verdict: "missing", detail: "no control result" };

    if (browser === "webkit") {
        if (
            status(control) !== "skipped" ||
            !sameJson(annotationTypes(control), ["skip"]) ||
            annotation(control, "skip") !== WEBKIT_CONTROL_SKIP
        ) {
            problems.push(`controls|${expected.id}|webkit was not skipped as WebKit controls must be`);
        }
        return { verdict: "passed", detail: "protected only; artifacts do not open in WebKit" };
    }

    switch (status(control)) {
        case "passed": {
            // A control passes only by reaching its bait in a frame; one that only fires as a page of its own fails.
            if (!sameJson(annotationTypes(control), [EVIDENCE_ANNOTATION])) {
                return { verdict: "unjustified", detail: "the control passed without its evidence, and only it" };
            }
            const evidence = evidenceOf(control)!;
            if (evidence.phase !== "frame") {
                return { verdict: "unjustified", detail: "the control passed, but fired only as a page of its own" };
            }
            if ((evidence.arrival !== undefined) !== Boolean(expected.arrival)) {
                return {
                    verdict: "unjustified",
                    detail: expected.arrival
                        ? "the control's evidence does not say when its signal arrived"
                        : "the control's evidence gives an arrival the case cannot have",
                };
            }
            return { verdict: "passed", detail: evidence.arrival ? `arrival ${evidence.arrival}` : "" };
        }
        case "skipped": {
            const reason = unjustifiedAbsence(expected, browser, control);
            if (reason) return { verdict: "unjustified", detail: reason };
            const evidence = evidenceOf(control)!;
            return {
                verdict: "justified",
                detail: `${annotation(control, "skip")} [${evidence.diagnosis!.kind}: ${evidence.diagnosis!.text}]`,
            };
        }
        default:
            return {
                verdict: "unjustified",
                detail: firstLine(control.results[0].error?.message) || status(control),
            };
    }
}
