/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/**
 * The gate's verdict, from Playwright's JSON report and nothing else it could take on trust.
 *
 * The report is checked against the matrix the cases define: every case has a protected test in every browser,
 * every way out has a control in every browser, and the behaviour checks have no control. A report with a cell
 * missing, doubled or not in the matrix is refused. Each cell is then:
 * - `passed`: the protected test passed, and the control reached its bait and says so in its evidence;
 * - `failed`: the protected test did not pass;
 * - `justified`: the protected test passed, and the control was skipped with evidence that it ran as a page of
 *   its own (it loaded, was parsed to the end, and every click or press reached its element) and that the
 *   browser reported the diagnosis declared for this case and browser;
 * - `unjustified`: anything else, which leaves the protected result unproven.
 * In WebKit, where artifacts do not open, only the protected tests count, and the controls must be skipped for
 * that reason. The gate is green only with no refusal, no failure and nothing unjustified.
 */

export type Browser = "chromium" | "firefox" | "webkit";
export const BROWSERS: readonly Browser[] = ["chromium", "firefox", "webkit"];

/** Why the controls do not run in WebKit; the report must say exactly this. */
export const WEBKIT_CONTROL_SKIP = "WebKit: artifacts do not open there, so only the protected tests count";

/** What the gate expects of one case. */
export interface ExpectedCase {
    id: string;
    /** A behaviour check, with no way out and so no control. */
    functional?: boolean;
    /** The `#id` selectors the control must click or press. */
    actions?: string[];
    /** The diagnoses that may justify a control that never fires, by browser. */
    absence?: Partial<Record<Browser, { kind: string; pattern: string }>>;
}

/** What a control records about its run, as its `evidence` annotation. */
export interface ControlEvidence {
    /** Where the control's bait was reached, or where it last tried. */
    phase: "frame" | "top";
    fired: boolean;
    /** The page of its own loaded with a successful response. */
    navigated?: boolean;
    /** The page of its own was parsed to its last element. */
    parsed?: boolean;
    actions?: { selector: string; kind: "click" | "press"; done: boolean; registered: boolean }[];
    diagnosis?: { kind: string; text: string };
}

export const EVIDENCE_ANNOTATION = "evidence";

interface ReportResult {
    status: string;
    error?: { message?: string };
}
interface ReportTest {
    projectName: string;
    annotations?: { type: string; description?: string }[];
    results: ReportResult[];
}
interface ReportSpec {
    title: string;
    tests: ReportTest[];
}
interface ReportSuite {
    title: string;
    specs?: ReportSpec[];
    suites?: ReportSuite[];
}
export interface Report {
    suites: ReportSuite[];
}

export type Verdict = "passed" | "failed" | "justified" | "unjustified" | "missing";

export interface Cell {
    verdict: Verdict;
    detail: string;
}

export interface Judgement {
    green: boolean;
    /** Why the report itself was refused: missing, doubled or unexpected cells. */
    problems: string[];
    cells: Map<string, Map<Browser, Cell>>;
    titles: Map<string, string>;
    counts: Record<Verdict, number>;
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

const status = (test: ReportTest): string => test.results.at(-1)?.status ?? "missing";
const annotation = (test: ReportTest, type: string): string | undefined =>
    test.annotations?.find((entry) => entry.type === type)?.description;

function evidenceOf(test: ReportTest): ControlEvidence | undefined {
    const raw = annotation(test, EVIDENCE_ANNOTATION);
    if (!raw) return;
    try {
        return JSON.parse(raw) as ControlEvidence;
    } catch {
        return;
    }
}

/** Why a skipped control does not justify its cell; `undefined` if it does. */
export function unjustifiedAbsence(expected: ExpectedCase, browser: Browser, test: ReportTest): string | undefined {
    const declared = expected.absence?.[browser];
    if (!declared) return "no diagnosis is declared for this case in this browser";
    if (!annotation(test, "skip")) return "skipped without a reason";

    const evidence = evidenceOf(test);
    if (!evidence) return "skipped without evidence";
    if (evidence.fired) return "the evidence says the control fired";
    if (evidence.phase !== "top") return "the control was not tried as a page of its own";
    if (evidence.navigated !== true) return "the page of its own did not load";
    if (evidence.parsed !== true) return "the page of its own was not parsed to the end";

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

export function judge(report: Report, cases: readonly ExpectedCase[]): Judgement {
    const problems: string[] = [];
    const tests = new Map<string, ReportTest>();
    const titles = new Map<string, string>();
    const known = new Map(cases.map((expected) => [expected.id, expected]));
    const key = (group: Group, id: string, browser: string): string => `${group}|${id}|${browser}`;

    const visit = (suite: ReportSuite, group: string | undefined): void => {
        for (const spec of suite.specs ?? []) {
            const id = /\[([a-z0-9]+)\]/.exec(spec.title)?.[1];
            if (!id || !group || !(GROUPS as readonly string[]).includes(group) || !known.has(id)) {
                problems.push(`unexpected test: ${group ?? "(no group)"} › ${spec.title}`);
                continue;
            }
            if (group === "protected") titles.set(id, spec.title);
            for (const test of spec.tests) {
                const cell = key(group as Group, id, test.projectName);
                if (tests.has(cell)) problems.push(`doubled: ${cell}`);
                tests.set(cell, test);
            }
        }
        for (const child of suite.suites ?? []) visit(child, group ?? child.title);
    };
    // The top suites are files; their children are the `protected` and `controls` groups.
    for (const file of report.suites) {
        for (const spec of file.specs ?? []) problems.push(`unexpected test outside a group: ${spec.title}`);
        for (const child of file.suites ?? []) visit(child, child.title);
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
            detail: firstLine(protectedTest.results.at(-1)?.error?.message) || status(protectedTest),
        };
    }
    if (expected.functional) return { verdict: "passed", detail: "" };
    if (!control) return { verdict: "missing", detail: "no control result" };

    if (browser === "webkit") {
        if (status(control) !== "skipped" || annotation(control, "skip") !== WEBKIT_CONTROL_SKIP) {
            problems.push(`controls|${expected.id}|webkit was not skipped as WebKit controls must be`);
        }
        return { verdict: "passed", detail: "protected only; artifacts do not open in WebKit" };
    }

    switch (status(control)) {
        case "passed": {
            const evidence = evidenceOf(control);
            return evidence?.fired
                ? { verdict: "passed", detail: "" }
                : { verdict: "unjustified", detail: "the control passed without evidence that it fired" };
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
                detail: firstLine(control.results.at(-1)?.error?.message) || status(control),
            };
    }
}
