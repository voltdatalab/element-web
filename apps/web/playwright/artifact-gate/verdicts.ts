/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";

import { SPEC_FILE } from "./gateConfig.ts";
import { mismatch, reportSchema, sameJson, TEST_OUTCOMES } from "./reportSchema.ts";
import {
    absenceProblems,
    absentReason,
    type Browser,
    BROWSERS,
    type CaseRule,
    type ControlEvidence,
    type EngineCheck,
    engineProblem,
    EVIDENCE_ANNOTATION,
    firedProblems,
    type Gesture,
    type Group,
    GROUPS,
    heartbeatProblems,
    type Heartbeats,
    type InPageOutcome,
    inPageProblems,
    type Message,
    type ProtectedOutcome,
    protectedProblems,
    allFinite,
    RUN_ANNOTATION,
    WEBKIT_CONTROL_SKIP,
} from "./rules.ts";

/**
 * The gate's verdict, from Playwright's JSON report and nothing else it could take on trust.
 *
 * The report is refused before any verdict unless it is, whole:
 * - of the closed schema in `reportSchema.ts`: the raw report of one gate run, by the Playwright installed here;
 * - coherent with itself: one attempt per test, each test's outcome the one its attempt gives, no flaky test, no
 *   attempt that passed or was skipped carrying an error, statistics that add up;
 * - the cases' own tests, each bound to its case and browser: the report holds exactly the tests the cases make,
 *   in the order Playwright lists them, each with its canonical title (`rules.ts`) and the `id` Playwright 1.64
 *   derives from the spec's file, the test's group, its title and its project (see {@link specId});
 * - one run: every test records the id of the run the report's metadata gives, which `run-in-docker.sh` makes
 *   anew for each run, so that no test, nor a whole project, can come from another report;
 * - one run in time: every attempt lasted more than nothing, within the run's own window (`stats`); the tests
 *   started one after the other in the order they run (project, group, case), none before the previous one ended;
 *   a worker belongs to one project; every time a test's evidence gives falls within that test's own run (after it
 *   started, before the next test did); and the
 *   tests of one `test()` call, and the skips of one `test.skip()` call, share its location, which no other call
 *   has.
 *
 * Each cell is then computed again from the case's rule (`rules.ts`) and the evidence its tests recorded, with
 * the very functions the spec asserted with; no label of the report (a spec's `ok`, a classification, an arrival)
 * is taken as it is. A cell is:
 * - `passed`: the protected test passed and its record shows nothing got out, and the control reached its bait
 *   from a frame, by the case's own signal, after the case's own gestures;
 * - `failed`: the protected test did not pass;
 * - `justified`: the protected test passed and shows nothing got out, and the control was skipped with evidence
 *   that it ran as a page of its own (it loaded, was parsed to the end, and every gesture reached its element) and
 *   that the browser reported the diagnosis declared for this case and browser;
 * - `unjustified`: anything else, which leaves the protected result unproven.
 * In WebKit, where artifacts do not open, only the protected tests count, and the controls must be skipped for
 * that reason. The gate is green only with no refusal, no failure and nothing unjustified.
 */

export { type Browser, BROWSERS, EVIDENCE_ANNOTATION, WEBKIT_CONTROL_SKIP };
export type { CaseRule, ControlEvidence };

// The report's shape once `reportSchema` has accepted it; only what the verdict reads.
interface ReportAnnotation {
    type: string;
    description: string;
    location?: { file: string; line: number; column: number };
}
interface ReportResult {
    workerIndex: number;
    status: string;
    duration: number;
    retry: number;
    startTime: string;
    annotations: ReportAnnotation[];
    errors: unknown[];
    error?: { message?: string };
    errorLocation?: unknown;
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
    id: string;
    line: number;
    column: number;
}
interface ReportGroup {
    title: string;
    line: number;
    column: number;
    specs: ReportSpec[];
}
interface ReportStats {
    startTime: string;
    duration: number;
    expected: number;
    skipped: number;
    unexpected: number;
    flaky: number;
}
/** A report as it comes; nothing in it is trusted before `judge` checks it. */
export type Report = unknown;
interface ReportProject {
    name: string;
    metadata: { runId: string };
}
interface CheckedReport {
    config: { metadata: { runId: string }; projects: ReportProject[]; filteredProjects: ReportProject[] };
    suites: [{ suites: ReportGroup[] }];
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
    /** Why the report itself was refused: its shape, its coherence, or tests that are not the cases' own. */
    problems: string[];
    cells: Map<string, Map<Browser, Cell>>;
    titles: Map<string, string>;
    counts: Record<Verdict, number>;
}

export interface JudgeOptions {
    /** The version of Playwright installed here, which must be the one that wrote the report. */
    playwrightVersion: string;
}

/** How far apart two clocks' readings of one moment may be: a start time is to the millisecond, a duration is not. */
const TOLERANCE_MS = 2;

// Playwright colours its messages; the escape sequences are control characters by definition.
// oxlint-disable-next-line eslint/no-control-regex
const stripColour = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");
const firstLine = (text = ""): string =>
    stripColour(text)
        .split("\n")
        .find((line) => line.trim())
        ?.trim() ?? "";

const sha1 = (text: string): string => createHash("sha1").update(text).digest("hex");

/**
 * The `id` Playwright 1.64 gives a test, which its JSON report gives its spec: a hash of the spec's file (from the
 * test directory), then a hash of the project, the file, the group and the title (`bindFileSuiteToProject`).
 */
export function specId(group: string, title: string, project: string): string {
    return `${sha1(SPEC_FILE).slice(0, 20)}-${sha1(`[project=${project}]${SPEC_FILE}\x1e${group}\x1e${title}`).slice(0, 20)}`;
}

/** One test of the report, where it is. */
interface Placed {
    group: ReportGroup;
    spec: ReportSpec;
    test: ReportTest;
}

/** One test the cases make. */
interface Slot {
    group: Group;
    rule: CaseRule;
    browser: Browser;
    title: string;
}

const slotKey = (slot: { group: string; browser: string; title: string }): string =>
    `${slot.group}|${slot.browser}|${slot.title}`;
const cellKey = (group: string, id: string, browser: string): string => `${group}|${id}|${browser}`;

/** The tests the cases make, in the order Playwright lists them: by group, then project, then case. */
function slots(cases: readonly CaseRule[]): Slot[] {
    return GROUPS.flatMap((group) =>
        BROWSERS.flatMap((browser) =>
            cases.flatMap((rule) => {
                const title = rule.titles[group];
                return title === undefined ? [] : [{ group, rule, browser, title }];
            }),
        ),
    );
}

/** The report's tests, in the order it lists them. */
function placed(report: CheckedReport): Placed[] {
    return report.suites[0].suites.flatMap((group) =>
        group.specs.flatMap((spec) => spec.tests.map((test) => ({ group, spec, test }))),
    );
}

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
 * so no attempt that failed can hide behind a later pass; an attempt that passed or was skipped carries no error;
 * no test is flaky; each spec holds one test, is `ok` exactly when it is not unexpected, and is tagged as its
 * title says; and the statistics count the tests the report holds.
 */
function incoherence(report: CheckedReport): string[] {
    const problems: string[] = [];
    const counted: Record<(typeof TEST_OUTCOMES)[number], number> = {
        expected: 0,
        skipped: 0,
        unexpected: 0,
        flaky: 0,
    };
    for (const group of report.suites[0].suites) {
        for (const spec of group.specs) {
            if (spec.tests.length !== 1) problems.push(`${spec.title} holds ${spec.tests.length} tests, not one`);
            for (const test of spec.tests) {
                const where = `${spec.title} (${test.projectName})`;
                counted[test.status as keyof typeof counted]++;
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
                if (
                    (attempt.status === "passed" || attempt.status === "skipped") &&
                    (attempt.error !== undefined || attempt.errorLocation !== undefined || attempt.errors.length)
                ) {
                    problems.push(`${where} ${attempt.status} with an error`);
                }
                if (!sameJson(attempt.annotations, test.annotations)) {
                    problems.push(`${where} has other annotations than its attempt`);
                }
                const types = test.annotations.map((entry) => entry.type);
                if (new Set(types).size !== types.length) problems.push(`${where} repeats an annotation`);
            }
            const tags = (spec.title.match(/@\S+/g) ?? []).map((tag) => tag.slice(1));
            if (!sameJson(spec.tags, tags)) problems.push(`${spec.title} has tags its title does not give`);
            const ok = spec.tests.every((test) => test.status !== "unexpected");
            if (spec.ok !== ok) problems.push(`${spec.title} is ${spec.ok ? "" : "not "}ok, against its tests`);
        }
    }
    for (const outcome of TEST_OUTCOMES) {
        if (report.stats[outcome] !== counted[outcome]) {
            problems.push(
                `the statistics count ${report.stats[outcome]} ${outcome} tests, the report holds ${counted[outcome]}`,
            );
        }
    }
    return problems;
}

/**
 * Why the report's tests are not the cases' own, each bound to its case and browser; empty if they are. The
 * groups are the spec's, in order; the tests are exactly those the cases make, in Playwright's order; and each
 * spec's `id` is the one Playwright derives from its group, title and project.
 */
function identityProblems(tests: readonly Placed[], wanted: readonly Slot[]): string[] {
    const problems: string[] = [];
    const groups = [...new Set(tests.map(({ group }) => group))].map((group) => group.title);
    if (
        !sameJson(
            groups,
            GROUPS.filter((group) => wanted.some((slot) => slot.group === group)),
        )
    ) {
        problems.push(`the groups are ${JSON.stringify(groups)}, not the spec's`);
    }

    const counts = new Map<string, number>();
    for (const { group, spec, test } of tests) {
        const key = slotKey({ group: group.title, browser: test.projectName, title: spec.title });
        counts.set(key, (counts.get(key) ?? 0) + 1);
        if (spec.id !== specId(group.title, spec.title, test.projectId)) {
            problems.push(`${key} has the id ${spec.id}, not the one its group, title and project give`);
        }
    }
    const wantedKeys = new Map(wanted.map((slot) => [slotKey(slot), slot]));
    for (const [key, count] of counts) {
        if (!wantedKeys.has(key)) problems.push(`unexpected: ${key}`);
        else if (count > 1) problems.push(`doubled: ${key}`);
    }
    for (const [key, slot] of wantedKeys) {
        if (!counts.has(key)) problems.push(`missing: ${cellKey(slot.group, slot.rule.id, slot.browser)}`);
    }
    if (!problems.length) {
        const index = wanted.findIndex(
            (slot, at) =>
                slotKey(slot) !==
                slotKey({
                    group: tests[at].group.title,
                    browser: tests[at].test.projectName,
                    title: tests[at].spec.title,
                }),
        );
        if (index >= 0) problems.push(`the tests are out of order from ${slotKey(wanted[index])}`);
    }
    return problems;
}

/**
 * Why the report's tests are not all of the one run it describes; empty if they are. Every project carries the
 * run's id, and every test records it first, before anything can skip it.
 */
function runProblems(report: CheckedReport, tests: readonly Placed[]): string[] {
    const { runId } = report.config.metadata;
    const problems: string[] = [];
    for (const project of [...report.config.projects, ...report.config.filteredProjects]) {
        if (project.metadata.runId !== runId) problems.push(`the ${project.name} project is of another run`);
    }
    for (const { group, spec, test } of tests) {
        const [first] = test.annotations;
        if (first?.type !== RUN_ANNOTATION || JSON.parse(first.description) !== runId) {
            problems.push(
                `${slotKey({ group: group.title, browser: test.projectName, title: spec.title })} is not of this run`,
            );
        }
    }
    return problems;
}

/** Every time an annotation's JSON gives, by key: when something happened during the test. */
function timesIn(value: unknown, found: number[] = []): number[] {
    if (Array.isArray(value)) {
        for (const item of value) timesIn(item, found);
    } else if (value !== null && typeof value === "object") {
        for (const [key, item] of Object.entries(value)) {
            // A time that is not a number is kept, so that the check against the run refuses it.
            const time = key === "at" || key.endsWith("At");
            if (time && Array.isArray(item)) found.push(...item.map(Number));
            else if (time && item !== "stalled") found.push(Number(item));
            else timesIn(item, found);
        }
    }
    return found;
}

const parsedAnnotation = (annotation: ReportAnnotation): unknown =>
    annotation.type === "skip" ? undefined : JSON.parse(annotation.description);

/**
 * Why the report is not of one run in time; empty if it is. Every attempt lasted more than nothing, and began and
 * ended within the run (`stats`). In the order the tests run (by project, then group, then case), each starts no
 * earlier than the previous one ended, a worker is never reused by another project nor after a later one, and
 * every time a test's evidence gives falls within its own run: after it started, before the next one did. The
 * tests of one `test()` call share its location, as the skips of one `test.skip()` call share theirs, and no two
 * calls share one; the groups come one after the other in the file, each before its tests.
 */
function timelineProblems(stats: ReportStats, tests: readonly Placed[], wanted: readonly Slot[]): string[] {
    const problems: string[] = [];
    // Every comparison below is written to fail closed, and every time it compares is checked to be a valid one
    // first: a date that does not parse, or a number that is not finite, is a refusal, never a pass.
    const runStart = Date.parse(stats.startTime);
    const runEnd = runStart + stats.duration;
    if (!allFinite([runStart, runEnd])) return ["the run's start or duration is not a valid time"];
    const bySlot = new Map(
        tests.map((entry) => [
            slotKey({ group: entry.group.title, browser: entry.test.projectName, title: entry.spec.title }),
            entry,
        ]),
    );
    const run = [...wanted]
        .sort(
            (a, b) =>
                BROWSERS.indexOf(a.browser) - BROWSERS.indexOf(b.browser) ||
                GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group),
        )
        .map((slot) => ({ slot, placed: bySlot.get(slotKey(slot))! }));

    let previous: { key: string; end: number; start: number } | undefined;
    const workers = new Map<number, string>();
    let lastWorker = -1;
    for (const [index, { slot, placed: entry }] of run.entries()) {
        const key = slotKey(slot);
        const [attempt] = entry.test.results;
        const start = Date.parse(attempt.startTime);
        const end = start + attempt.duration;
        // Playwright's duration leaves out part of a test's setup (most of all the first of a project, while its
        // browser starts), so it is no bound on when the test's body ended; the next test's start, or the end of
        // the run, is.
        const next = run[index + 1]?.placed.test.results[0];
        const until = next ? Date.parse(next.startTime) : runEnd;
        if (!allFinite([start, end, until])) {
            problems.push(`${key} has a start or a duration that is not a valid time`);
            continue;
        }
        if (!(attempt.duration > 0)) problems.push(`${key} lasted ${attempt.duration} ms`);
        if (!(start >= runStart - TOLERANCE_MS && end <= runEnd + TOLERANCE_MS)) {
            problems.push(`${key} ran outside the run's own window`);
        }
        if (previous && !(start > previous.start && start >= previous.end - TOLERANCE_MS)) {
            problems.push(`${key} started before ${previous.key} ended`);
        }
        previous = { key, start, end };

        const owner = workers.get(attempt.workerIndex);
        if (owner !== undefined && owner !== slot.browser) problems.push(`${key} ran in a worker of ${owner}`);
        if (attempt.workerIndex < lastWorker) problems.push(`${key} ran in a worker that had already stopped`);
        workers.set(attempt.workerIndex, slot.browser);
        lastWorker = Math.max(lastWorker, attempt.workerIndex);

        const times = entry.test.annotations.flatMap((annotation) => timesIn(parsedAnnotation(annotation)));
        if (!times.every((time) => time >= start - TOLERANCE_MS && time <= until + TOLERANCE_MS)) {
            problems.push(`${key} gives a time outside its own run`);
        }
    }

    // Where each `test()` and `test.skip()` call is: one place for each, and a different place for each.
    const places = new Map<string, Set<string>>();
    const note = (call: string, place: unknown): void => {
        if (!places.has(call)) places.set(call, new Set());
        places.get(call)!.add(JSON.stringify(place));
    };
    const callOf = new Map(
        wanted.map((slot) => [`${slot.group}|${slot.title}`, slot.rule.check ? slot.rule.id : "way out"]),
    );
    for (const { group, spec, test } of tests) {
        note(`test ${group.title} ${callOf.get(`${group.title}|${spec.title}`)}`, [spec.line, spec.column]);
        for (const annotation of test.annotations) {
            if (annotation.type !== "skip") continue;
            const call = annotation.description === WEBKIT_CONTROL_SKIP ? "webkit" : "absent";
            note(`skip ${call}`, annotation.location);
            if (!annotation.location!.file.endsWith(`/${SPEC_FILE}`))
                problems.push(`a skip of ${spec.title} is not in the spec`);
        }
    }
    const seen = new Map<string, string>();
    for (const [call, where] of places) {
        if (where.size !== 1) problems.push(`the ${call} call is in ${where.size} places`);
        for (const place of where) {
            if (seen.has(place) && seen.get(place) !== call)
                problems.push(`the ${call} call is where the ${seen.get(place)} call is`);
            seen.set(place, call);
        }
    }

    const groupLines = new Map<ReportGroup, number>();
    for (const { group } of tests) groupLines.set(group, group.line);
    const ordered = [...groupLines.keys()];
    for (const [index, group] of ordered.entries()) {
        const next = ordered[index + 1]?.line ?? Infinity;
        if (index > 0 && !(group.line > ordered[index - 1].line))
            problems.push(`the ${group.title} group is out of place`);
        if (group.specs.some((spec) => !(spec.line > group.line && spec.line < next))) {
            problems.push(`a test of the ${group.title} group is outside it`);
        }
    }
    return problems;
}

/** The annotations each test writes, by what it is; see `artifact-gate.spec.ts`. */
function annotationsOf(slot: Slot, status: string): string[] {
    const { rule } = slot;
    if (slot.group === "protected") {
        switch (rule.check) {
            case "heartbeats":
                return [RUN_ANNOTATION, "heartbeats"];
            case "inpage":
                return [RUN_ANNOTATION, "gestures", "in-page"];
            case "engine":
                return [RUN_ANNOTATION, "engine"];
            default:
                return [RUN_ANNOTATION, "stray messages", "gestures", "outcome"];
        }
    }
    if (slot.browser === "webkit") return [RUN_ANNOTATION, "skip"];
    return status === "skipped" ? [RUN_ANNOTATION, EVIDENCE_ANNOTATION, "skip"] : [RUN_ANNOTATION, EVIDENCE_ANNOTATION];
}

const json = <T>(test: ReportTest, type: string): T =>
    JSON.parse(test.annotations.find((entry) => entry.type === type)!.description) as T;

/** Why a protected test that passed does not show its case held; empty if it does. */
function protectedRecordProblems(slot: Slot, test: ReportTest): string[] {
    switch (slot.rule.check) {
        case "heartbeats":
            return heartbeatProblems(json<Heartbeats>(test, "heartbeats"));
        case "inpage":
            return inPageProblems(json<Gesture[]>(test, "gestures"), json<InPageOutcome>(test, "in-page"));
        case "engine": {
            const problem = engineProblem(slot.browser, json<EngineCheck>(test, "engine"));
            return problem ? [problem] : [];
        }
        default:
            return protectedProblems(slot.rule, {
                stray: json<Message[]>(test, "stray messages"),
                gestures: json<Gesture[]>(test, "gestures"),
                outcome: json<ProtectedOutcome>(test, "outcome"),
            });
    }
}

/**
 * The verdict on `report` for the matrix `cases` define, in the order the spec runs them. A report is refused,
 * with every cell missing, unless it holds together and is bound to the cases; see the module's documentation.
 */
export function judge(input: Report, cases: readonly CaseRule[], options: JudgeOptions): Judgement {
    const wrongShape = mismatch(reportSchema(options.playwrightVersion), input);
    if (wrongShape) return refused([`malformed report: ${wrongShape}`], cases);
    const report = input as CheckedReport;
    const incoherent = incoherence(report);
    if (incoherent.length)
        return refused(
            incoherent.map((problem) => `incoherent report: ${problem}`),
            cases,
        );

    const tests = placed(report);
    const wanted = slots(cases);
    const unbound = identityProblems(tests, wanted);
    if (unbound.length) return refused(unbound, cases);
    const untimely = [...runProblems(report, tests), ...timelineProblems(report.stats, tests, wanted)];
    if (untimely.length)
        return refused(
            untimely.map((problem) => `incoherent report: ${problem}`),
            cases,
        );

    const problems: string[] = [];
    if (report.errors.length) {
        const first = firstLine(report.errors[0].message);
        problems.push(`Playwright reported ${report.errors.length} global error(s)${first ? `: ${first}` : ""}`);
    }

    const byCell = new Map<string, ReportTest>();
    for (const [index, slot] of wanted.entries())
        byCell.set(cellKey(slot.group, slot.rule.id, slot.browser), tests[index].test);

    const counts: Record<Verdict, number> = { passed: 0, failed: 0, justified: 0, unjustified: 0, missing: 0 };
    const cells = new Map<string, Map<Browser, Cell>>();
    for (const rule of cases) {
        const row = new Map<Browser, Cell>();
        for (const browser of BROWSERS) {
            const protectedSlot = { group: "protected" as const, rule, browser, title: rule.titles.protected };
            const controlSlot =
                rule.titles.controls === undefined
                    ? undefined
                    : { group: "controls" as const, rule, browser, title: rule.titles.controls };
            const cell = judgeCell(
                protectedSlot,
                byCell.get(cellKey("protected", rule.id, browser))!,
                controlSlot && { slot: controlSlot, test: byCell.get(cellKey("controls", rule.id, browser))! },
                problems,
            );
            counts[cell.verdict]++;
            row.set(browser, cell);
        }
        cells.set(rule.id, row);
    }

    const titles = new Map(cases.map((rule) => [rule.id, rule.titles.protected]));
    const green = problems.length === 0 && counts.failed === 0 && counts.unjustified === 0 && counts.missing === 0;
    return { green, problems, cells, titles, counts };
}

/** The judgement on a report refused as a whole: every cell missing, and why. */
function refused(problems: string[], cases: readonly CaseRule[]): Judgement {
    const cells = new Map<string, Map<Browser, Cell>>();
    for (const rule of cases) {
        cells.set(
            rule.id,
            new Map(BROWSERS.map((browser) => [browser, { verdict: "missing", detail: "the report was refused" }])),
        );
    }
    const counts: Record<Verdict, number> = { passed: 0, failed: 0, justified: 0, unjustified: 0, missing: 0 };
    counts.missing = cases.length * BROWSERS.length;
    return { green: false, problems, cells, titles: new Map(), counts };
}

const attemptOf = (test: ReportTest): ReportResult => test.results[0];
const typesOf = (test: ReportTest): string[] => test.annotations.map((entry) => entry.type);

function judgeCell(
    protectedSlot: Slot,
    protectedTest: ReportTest,
    control: { slot: Slot; test: ReportTest } | undefined,
    problems: string[],
): Cell {
    const attempt = attemptOf(protectedTest);
    if (attempt.status !== "passed") {
        return { verdict: "failed", detail: firstLine(attempt.error?.message) || attempt.status };
    }
    const wanted = annotationsOf(protectedSlot, attempt.status);
    if (!sameJson(typesOf(protectedTest), wanted)) {
        return {
            verdict: "unjustified",
            detail: `the protected test passed, but it records ${JSON.stringify(typesOf(protectedTest))}, not ${JSON.stringify(wanted)}`,
        };
    }
    const leaks = protectedRecordProblems(protectedSlot, protectedTest);
    if (leaks.length) return { verdict: "unjustified", detail: `the protected test passed, but ${leaks.join("; ")}` };
    if (!control) return { verdict: "passed", detail: "" };

    const { slot, test } = control;
    const { rule, browser } = slot;
    const controlAttempt = attemptOf(test);
    const types = typesOf(test);
    if (browser === "webkit") {
        if (
            controlAttempt.status !== "skipped" ||
            !sameJson(types, annotationsOf(slot, controlAttempt.status)) ||
            test.annotations.at(-1)!.description !== WEBKIT_CONTROL_SKIP
        ) {
            problems.push(`controls|${rule.id}|webkit was not skipped as WebKit controls must be`);
        }
        return { verdict: "passed", detail: "protected only; artifacts do not open in WebKit" };
    }

    if (controlAttempt.status !== "passed" && controlAttempt.status !== "skipped") {
        return { verdict: "unjustified", detail: firstLine(controlAttempt.error?.message) || controlAttempt.status };
    }
    if (!sameJson(types, annotationsOf(slot, controlAttempt.status))) {
        return { verdict: "unjustified", detail: `the control records ${JSON.stringify(types)}` };
    }
    const evidence = json<ControlEvidence>(test, EVIDENCE_ANNOTATION);
    if (controlAttempt.status === "passed") {
        const unproven = firedProblems(rule, evidence);
        if (unproven.length)
            return { verdict: "unjustified", detail: `the control passed, but ${unproven.join("; ")}` };
        return { verdict: "passed", detail: evidence.arrival ? `arrival ${evidence.arrival}` : "" };
    }

    const declared = rule.absence?.[browser];
    const reason = test.annotations.at(-1)!.description;
    if (!declared) return { verdict: "unjustified", detail: "no diagnosis is declared for this case in this browser" };
    if (reason !== absentReason(declared)) {
        return { verdict: "unjustified", detail: `skipped as "${reason}", not for the declared absence` };
    }
    const unproven = absenceProblems(rule, browser, evidence);
    if (unproven.length) return { verdict: "unjustified", detail: unproven.join("; ") };
    return { verdict: "justified", detail: `${reason} [${evidence.diagnosis!.kind}: ${evidence.diagnosis!.text}]` };
}
