/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import type { CaseRule as ExpectedCase } from "./rules.ts";

/**
 * Mutations of a real gate report, for `mutations.test.ts`: every way of breaking its format that can be
 * generated without knowing what it means, so that the verdict is tested against all of them and not only the
 * tampering someone thought of.
 *
 * - For every field: delete it, give it another type, and make it `null`.
 * - For every object: add a key the format does not have.
 * - For every array: add `null`, repeat its first entry, and delete its entries (each of them, if there are at
 *   most eight; the first and the last otherwise).
 * - For the JSON the spec writes in its annotations (evidence, gestures, stray messages): the same, inside it,
 *   and the description made something other than JSON.
 * - For tests: an attempt's status and number, and the test's status and expected status, in the combinations
 *   that do not go together, with the statistics and the spec's `ok` made to add up again, so that only the
 *   combination itself is wrong.
 *
 * Every test of the report has a shape that depends on its kind (group, browser, outcome, the case's gestures,
 * the evidence it wrote), so the fields of one test of each kind are mutated, along with everything outside the
 * tests; `all` mutates every test.
 */

export type Step = string | number | typeof JSON_STEP;
/** A step into the JSON a string holds. */
export const JSON_STEP = Symbol("json");

export type Container = Record<string | number, unknown>;

export interface Mutation {
    /** Where and what, as `path: operation`. */
    name: string;
    /** The operation, by kind, for counting. */
    kind: string;
    /** The mutated report; the original is left as it is. */
    apply(): unknown;
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

export const pathName = (path: readonly Step[]): string =>
    path
        .slice(1)
        .map((step) => (step === JSON_STEP ? "(json)" : typeof step === "number" ? `[${step}]` : `.${step}`))
        .join("")
        .replace(/^\./, "");

/** A copy of `node` with `change` made to the container `path` leads to, copying only what is on the way. */
export function edit(
    node: unknown,
    path: readonly Step[],
    change: (container: Container, key: string | number) => void,
): unknown {
    const [step, ...rest] = path;
    if (step === JSON_STEP) {
        // The JSON itself is in a box, so that it has a container too.
        const box: Container = { value: JSON.parse(node as string) };
        if (rest.length === 0) change(box, "value");
        else box.value = edit(box.value, rest, change);
        return JSON.stringify(box.value);
    }
    const copy = (Array.isArray(node) ? [...node] : { ...(node as object) }) as Container;
    if (rest.length === 0) change(copy, step);
    else copy[step] = edit(copy[step], rest, change);
    return copy;
}

/** Another type for `value`, chosen so that it could not be mistaken for the right one. */
function retyped(value: unknown): unknown {
    if (typeof value === "string") return 0;
    if (typeof value === "number") return String(value);
    if (typeof value === "boolean") return value ? 1 : 0;
    if (value === null) return false;
    if (Array.isArray(value)) return {};
    return [];
}

/** The annotations whose description is JSON the spec wrote: all but `test.skip()`'s. */
export const JSON_ANNOTATIONS = new Set([
    "run",
    "evidence",
    "gestures",
    "stray messages",
    "outcome",
    "heartbeats",
    "in-page",
    "engine",
]);

interface Walked {
    /** From the box around the report, so that the report itself has a container. */
    path: Step[];
    value: unknown;
}

/**
 * Every value under `value`, with its path, going into the JSON annotations hold.
 * @yields each value and its path, parents before children.
 */
function* walk(value: unknown, path: Step[], include: (path: Step[], value: unknown) => boolean): Generator<Walked> {
    if (!include(path, value)) return;
    yield { path, value };
    if (Array.isArray(value)) {
        for (const [index, item] of value.entries()) yield* walk(item, [...path, index], include);
    } else if (isObject(value)) {
        for (const [key, item] of Object.entries(value)) {
            if (key === "description" && typeof value.type === "string" && JSON_ANNOTATIONS.has(value.type)) {
                yield { path: [...path, key], value: item };
                yield* walk(JSON.parse(item as string), [...path, key, JSON_STEP], include);
                continue;
            }
            yield* walk(item, [...path, key], include);
        }
    }
}

interface ReportTest {
    status: string;
    expectedStatus: string;
    projectName: string;
    annotations: { type: string; description: string }[];
    results: Record<string, unknown>[];
}
interface ReportSpec {
    title: string;
    ok: boolean;
    tests: ReportTest[];
}
export interface Report {
    suites: { suites: { title: string; specs: ReportSpec[] }[] }[];
    stats: Record<string, unknown>;
}

/** What makes a test's shape differ from another's. */
function kindOf(group: string, spec: ReportSpec, test: ReportTest, cases: Map<string, ExpectedCase>): string {
    const id = /\[([a-z0-9]+)\]/.exec(spec.title)?.[1] ?? "";
    const expected = cases.get(id);
    const evidence = test.annotations.find((entry) => entry.type === "evidence");
    const parsed = evidence ? (JSON.parse(evidence.description) as Record<string, unknown>) : undefined;
    return JSON.stringify([
        group,
        test.projectName,
        test.status,
        test.annotations.map((entry) => entry.type),
        parsed && Object.keys(parsed).sort(),
        (parsed?.diagnosis as { kind?: string } | undefined)?.kind,
        expected?.check ? id : "",
        expected?.gestures.map((gesture) => gesture.kind),
        Boolean(expected?.scriptMadeTargets),
        Boolean(expected?.arrival),
        expected?.signal,
        spec.title.includes("@"),
    ]);
}

/** The paths of the specs whose fields are mutated: one for each kind of test, or all of them. */
export function chosenSpecs(report: Report, cases: readonly ExpectedCase[], all: boolean): Set<string> {
    const known = new Map(cases.map((expected) => [expected.id, expected]));
    const kinds = new Set<string>();
    const chosen = new Set<string>();
    for (const [fileIndex, file] of report.suites.entries()) {
        for (const [groupIndex, group] of file.suites.entries()) {
            for (const [specIndex, spec] of group.specs.entries()) {
                const kind = spec.tests.map((test) => kindOf(group.title, spec, test, known)).join("|");
                if (!all && kinds.has(kind)) continue;
                kinds.add(kind);
                chosen.add(JSON.stringify(["report", "suites", fileIndex, "suites", groupIndex, "specs", specIndex]));
            }
        }
    }
    return chosen;
}

/** Make the statistics and each spec's `ok` agree with the tests again. */
export function recount(report: Report): void {
    const counts: Record<string, number> = { expected: 0, skipped: 0, unexpected: 0, flaky: 0 };
    for (const file of report.suites) {
        for (const group of file.suites) {
            for (const spec of group.specs) {
                for (const test of spec.tests) counts[test.status]++;
                spec.ok = spec.tests.every((test) => test.status !== "unexpected");
            }
        }
    }
    Object.assign(report.stats, counts);
}

/** An attempt's status and number, and the test's status and expected status, that do not go together. */
const INCOHERENT: { name: string; attempts: [string, number][]; status: string; expectedStatus: string }[] = [
    {
        name: "retried: failed, then passed, flaky",
        attempts: [
            ["failed", 0],
            ["passed", 1],
        ],
        status: "flaky",
        expectedStatus: "passed",
    },
    {
        name: "retried: failed, then passed, expected",
        attempts: [
            ["failed", 0],
            ["passed", 1],
        ],
        status: "expected",
        expectedStatus: "passed",
    },
    {
        name: "retried: passed twice",
        attempts: [
            ["passed", 0],
            ["passed", 1],
        ],
        status: "expected",
        expectedStatus: "passed",
    },
    {
        name: "retried: skipped, then passed",
        attempts: [
            ["skipped", 0],
            ["passed", 1],
        ],
        status: "expected",
        expectedStatus: "passed",
    },
    { name: "failed, expected", attempts: [["failed", 0]], status: "expected", expectedStatus: "passed" },
    { name: "timed out, expected", attempts: [["timedOut", 0]], status: "expected", expectedStatus: "passed" },
    { name: "interrupted, skipped", attempts: [["interrupted", 0]], status: "skipped", expectedStatus: "skipped" },
    { name: "failed as expected to fail", attempts: [["failed", 0]], status: "expected", expectedStatus: "failed" },
    { name: "passed, skipped", attempts: [["passed", 0]], status: "skipped", expectedStatus: "skipped" },
    { name: "passed, unexpected", attempts: [["passed", 0]], status: "unexpected", expectedStatus: "passed" },
    { name: "passed, flaky", attempts: [["passed", 0]], status: "flaky", expectedStatus: "passed" },
    { name: "passed, expecting a skip", attempts: [["passed", 0]], status: "expected", expectedStatus: "skipped" },
    { name: "skipped, expected", attempts: [["skipped", 0]], status: "expected", expectedStatus: "passed" },
    { name: "skipped, expecting a pass", attempts: [["skipped", 0]], status: "skipped", expectedStatus: "passed" },
    { name: "passed on a retry alone", attempts: [["passed", 1]], status: "expected", expectedStatus: "passed" },
    { name: "skipped on a retry alone", attempts: [["skipped", 1]], status: "skipped", expectedStatus: "skipped" },
    { name: "no attempt", attempts: [], status: "expected", expectedStatus: "passed" },
];

/**
 * Every mutation of `report`, a real gate report; see the module's documentation. `report` is not changed, by
 * generating or by applying a mutation.
 */
export function generateMutations(report: unknown, cases: readonly ExpectedCase[], { all = false } = {}): Mutation[] {
    const box = { report };
    const chosen = chosenSpecs(report as Report, cases, all);
    const include = (path: Step[]): boolean => {
        // Inside a spec only if the spec is one of those chosen.
        if (path.length === 7 && path[5] === "specs") return chosen.has(JSON.stringify(path));
        return true;
    };

    const mutations: Mutation[] = [];
    const add = (path: Step[], kind: string, change: (container: Container, key: string | number) => void): void => {
        mutations.push({
            name: `${pathName(path) || "(report)"}: ${kind}`,
            kind,
            apply: () => (edit(box, path, change) as { report: unknown }).report,
        });
    };

    for (const { path, value } of walk(report, ["report"], include)) {
        const key = path.at(-1);
        const inJsonRoot = key === JSON_STEP;
        const inObject = typeof key === "string";
        if (path.length > 1 && !inJsonRoot) {
            if (inObject) add(path, "delete", (container, at) => delete container[at]);
            add(path, "retype", (container, at) => (container[at] = retyped(container[at])));
            if (value !== null) add(path, "null", (container, at) => (container[at] = null));
        }
        if (inJsonRoot) {
            // The JSON a description holds: of another type, `null`, or not JSON at all.
            const description = path.slice(0, -1);
            add(description, "json retype", (container, at) => {
                container[at] = JSON.stringify(retyped(JSON.parse(container[at] as string)));
            });
            add(description, "json null", (container, at) => (container[at] = "null"));
            add(description, "not json", (container, at) => (container[at] = `${container[at] as string}}`));
        }
        if (isObject(value)) {
            add(path, "unknown key", (container, at) => {
                container[at] = { ...(container[at] as object), unknownField: true };
            });
        }
        if (Array.isArray(value)) {
            add(path, "append null", (container, at) => (container[at] = [...(container[at] as unknown[]), null]));
            if (value.length) {
                add(path, "repeat first", (container, at) => {
                    const items = container[at] as unknown[];
                    container[at] = [...items, items[0]];
                });
            }
            const deleted = value.length <= 8 ? value.keys() : new Set([0, value.length - 1]).values();
            for (const index of deleted) {
                add([...path, index], "delete entry", (container, at) => {
                    (container as unknown as unknown[]).splice(at as number, 1);
                });
            }
        }
    }

    // A test's status against its attempts: on one test of each kind, with everything else made to add up.
    for (const encoded of chosen) {
        const specPath = JSON.parse(encoded) as Step[];
        for (const incoherent of INCOHERENT) {
            mutations.push({
                name: `${pathName(specPath)}.tests[0]: ${incoherent.name}`,
                kind: "incoherent status",
                apply: () => {
                    const mutated = structuredClone(report) as Report;
                    const spec = specPath
                        .slice(1)
                        .reduce<unknown>(
                            (node, step) => (node as Container)[step as string | number],
                            mutated,
                        ) as ReportSpec;
                    const [test] = spec.tests;
                    const [attempt] = test.results;
                    test.results = incoherent.attempts.map(([status, retry]) => ({ ...attempt, status, retry }));
                    test.status = incoherent.status;
                    test.expectedStatus = incoherent.expectedStatus;
                    recount(mutated);
                    return mutated;
                },
            });
        }
    }
    return mutations;
}
