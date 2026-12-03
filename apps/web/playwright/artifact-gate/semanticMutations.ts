/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { EXECUTED_MARKER } from "./attacks.ts";
import { BAIT_HTTP_PORT } from "./baits.ts";
import {
    chosenSpecs,
    type Container,
    edit,
    isObject,
    JSON_ANNOTATIONS,
    JSON_STEP,
    type Mutation,
    pathName,
    recount,
    type Report,
    type Step,
} from "./mutations.ts";
import { reportSchema, sameJson, type Schema, mismatch } from "./reportSchema.ts";
import {
    BROWSERS,
    type CaseRule,
    caseHost,
    type Gesture,
    LOOP_WINDOW_MS,
    type Observation,
    RUN_ANNOTATION,
    SETTLE_MS,
} from "./rules.ts";

/**
 * Mutations of a real gate report that keep its format and change its meaning, for `mutations.test.ts`: the
 * tampering a closed schema cannot see, since every value is of the right type.
 *
 * - `swap`, `exchange`: a value replaced by the same field's value in a neighbouring test (the next case in the
 *   same group and project, the same case in the other projects, the same case's test in the other group), or the
 *   two values exchanged; outside the tests, between the configuration's projects and between the groups.
 * - `enum`: every other value an enumerated field (or a boolean) may have.
 * - `error on pass`: an error, an entry in `errors`, or an error location, on an attempt that passed or was skipped.
 * - `gesture`: each gesture's selector and kind replaced by every other gesture of the cases', and a gesture added.
 * - `absent target`: a gesture on a target only a script makes, marked as reached, done or registered.
 * - `marker`: a message carrying a script's marker, from each kind of window and origin, added to what reached the
 *   app's page; and a control's message replaced by another case's marker.
 * - `time`: a time moved across the first pointer event or the signal's arrival, and out of the test's run.
 * - `http record`: a request's host and path exchanged, or its host another case's with this case's in its path,
 *   or this case's without the bait's port, on another port, or under a subdomain; its method changed, its
 *   `Upgrade` header added or taken away.
 * - `dns name`: a lookup's name with a label before or after it, after another case's name, or carried by a
 *   request instead of a lookup; a lookup of another type.
 * - `count`: the elements a gesture's selector matched, as one more or one fewer: a target only a script makes
 *   found hidden, a target found twice or not at all.
 * - `splice`: a whole project, or one test, from another real report (another run), as it is.
 * - `duration`: an attempt that lasted no time, or less, or ran past the end of the run; one that started before
 *   the run, or after it.
 * - `beats`: the loop check's beats bunched in a moment, all at its start or at its end, with a hole, or over a
 *   check shorter than it must be.
 * - `observation`: a test's observation cut short, or moved out of its run, with its times; its last gesture
 *   ending too close to its end.
 * - `load`: the load seen late, by the Node clock or by the page's: after the first gesture, after the end, or too
 *   late to have looked long enough after it.
 * - `clock`: one clock's times in an observation moved against the others': the baits' ahead of the test's, the
 *   test's (its load, gestures and pointer) ahead of the end or behind the baits' cursor; the page's read before
 *   its load, or started after it.
 * - `gesture order`: a gesture's pointer and end swapped, its pointer alone after its end, a gesture before the
 *   load, over the one before it, or ending after the observation.
 * - `collected`: each field of what the test collected (a bait's record, a message, a gesture, an observation and
 *   its page's clock) missing, or `null`.
 * - `invalid`: every number and time of a test, of its attempt and of the run made `NaN`, infinite or empty, and
 *   every date one that does not exist (a 13th month, a 30th of February) or none.
 * - `run id`: another run's id in a test, in the report's metadata, or in one project's.
 *
 * A mutation that leaves the report as it was, value for value, is not generated. Neither is a swap of a field in
 * {@link FREE_FIELDS}, which the gate leaves free on purpose. Where a mutation changes a test's annotations, it
 * changes its attempt's copy of them too, and where it changes an outcome, the statistics follow, so that only the
 * meaning is wrong.
 */

/**
 * Fields whose value a neighbour's may stand in for without changing what the report means, so that swapping them is
 * not generated: those the gate neither pins nor binds to anything, and, for `sameCase`, a value the same case's
 * test in another project gave, which is only as good as this one.
 */
export const FREE_FIELDS: readonly { role: RegExp; sameCase?: boolean; reason: string }[] = [
    {
        role: /\.results\[\*\]\.duration$/,
        reason:
            "how long a test took: more than nothing, bounded by the next test's start and the run's end, and " +
            "otherwise not something the verdict reads (it leaves out part of a test's setup)",
    },
    {
        role: /\.results\[\*\]\.(stdout|stderr|attachments)\b/,
        reason: "what a test printed or attached, which the verdict does not read",
    },
    {
        role: /\[evidence\]\.description\(json\)\.record\.(path|type)$/,
        reason:
            "what a request or lookup of the case's own host, on the case's own channel, asked for: its path, or the " +
            "type of record (an address or HTTPS); the host or name, the method and the Upgrade header are what " +
            "make it the case's, and are never left free",
    },
    {
        role: /\[evidence\]\.description\(json\)\.record\.name$/,
        sameCase: true,
        reason:
            "the name the same case's lookup asked in another browser (Chromium looks up `_8999._https.<case host>`, " +
            "Firefox `<case host>`): the case's own signal as much as this one's, while its time, which binds it to " +
            "this test, stays; a name from any other case is swapped in, and refused",
    },
];

/** A test's place: the path to its spec, and what it is. */
interface Place {
    path: Step[];
    group: string;
    browser: string;
    id: string;
    /** Its index among its group's tests for its project, in order. */
    index: number;
}

interface Slot {
    /** From the spec, with annotations named by type: the same field in another spec, whatever its index. */
    logical: (Step | { annotation: string })[];
    /** From the spec. */
    concrete: Step[];
    role: string;
    value: unknown;
}

type SpecValue = { tests: { annotations: { type: string; description: string }[] }[] } & Record<string, unknown>;

const at = (node: unknown, path: readonly Step[]): unknown =>
    path.reduce<unknown>((value, step) => {
        if (value === undefined) return undefined;
        if (step === JSON_STEP) return JSON.parse(value as string);
        return (value as Container)[step as string | number];
    }, node);

const roleOf = (logical: Slot["logical"]): string =>
    logical
        .map((step) =>
            typeof step === "object"
                ? `[${step.annotation}]`
                : step === JSON_STEP
                  ? "(json)"
                  : typeof step === "number"
                    ? "[*]"
                    : `.${step}`,
        )
        .join("");

/**
 * Every value inside a spec, with its paths, going into the JSON of its annotations, but not into the attempt's
 * copy of the annotations, which follows the test's.
 * @yields each value, parents before children.
 */
function* slotsOf(spec: unknown): Generator<Slot> {
    function* visit(value: unknown, concrete: Step[], logical: Slot["logical"]): Generator<Slot> {
        if (concrete.length) yield { concrete, logical, role: roleOf(logical), value };
        if (Array.isArray(value)) {
            const annotations = concrete.at(-1) === "annotations";
            for (const [index, item] of value.entries()) {
                const step = annotations ? { annotation: (item as { type: string }).type } : index;
                yield* visit(item, [...concrete, index], [...logical, step]);
            }
        } else if (isObject(value)) {
            for (const [key, item] of Object.entries(value)) {
                if (key === "annotations" && concrete.at(-2) === "results") continue;
                if (key === "description" && typeof value.type === "string" && JSON_ANNOTATIONS.has(value.type)) {
                    yield {
                        concrete: [...concrete, key],
                        logical: [...logical, key],
                        role: roleOf([...logical, key]),
                        value: item,
                    };
                    yield* visit(
                        JSON.parse(item as string),
                        [...concrete, key, JSON_STEP],
                        [...logical, key, JSON_STEP],
                    );
                    continue;
                }
                yield* visit(item, [...concrete, key], [...logical, key]);
            }
        }
    }
    yield* visit(spec, [], []);
}

/** The same field in another spec, if it has it. */
function resolve(spec: unknown, logical: Slot["logical"]): Step[] | undefined {
    const concrete: Step[] = [];
    let node = spec;
    for (const step of logical) {
        if (typeof step === "object") {
            const index = (node as { type: string }[]).findIndex((entry) => entry?.type === step.annotation);
            if (index < 0) return;
            concrete.push(index);
            node = (node as unknown[])[index];
        } else if (step === JSON_STEP) {
            concrete.push(step);
            node = JSON.parse(node as string);
        } else {
            if (!isObject(node) && !Array.isArray(node)) return;
            if (!Object.hasOwn(node as object, step)) return;
            concrete.push(step);
            node = (node as Container)[step];
        }
    }
    return concrete;
}

/** The test's annotations' twin in its attempt. */
function twin(path: readonly Step[]): Step[] | undefined {
    // report suites 0 suites g specs s tests t annotations a …
    if (path[7] === "tests" && path[9] === "annotations") return [...path.slice(0, 9), "results", 0, ...path.slice(9)];
}

/** Set the value at each path (and at its twin), copying only what is on the way. */
function setAll(report: unknown, changes: readonly [Step[], unknown][]): unknown {
    let box: unknown = { report };
    for (const [path, value] of changes) {
        for (const target of [path, twin(path)]) {
            if (!target) continue;
            box = edit(box, target, (container, key) => {
                container[key] = structuredClone(value);
            });
        }
    }
    return (box as { report: unknown }).report;
}

/** The report with the tests' outcomes counted again. */
function recounted(report: unknown): unknown {
    const copy = structuredClone(report) as Report;
    recount(copy);
    return copy;
}

const free = (role: string, sameCase: boolean): boolean =>
    FREE_FIELDS.some((field) => field.role.test(role) && (!field.sameCase || sameCase));

/**
 * Every value the schema says is one of a few, with its other values, by path from the report.
 * @yields each such value's path and the values it could have instead.
 */
function* enumerated(schema: Schema, value: unknown, path: Step[]): Generator<{ path: Step[]; others: unknown[] }> {
    switch (schema.type) {
        case "enum":
            yield { path, others: schema.values.filter((other) => !Object.is(other, value)) };
            return;
        case "boolean":
            yield { path, others: [!value] };
            return;
        case "array":
            for (const [index, item] of (value as unknown[]).entries())
                yield* enumerated(schema.items, item, [...path, index]);
            return;
        case "tuple":
            for (const [index, item] of (value as unknown[]).entries()) {
                yield* enumerated(schema.items[index], item, [...path, index]);
            }
            return;
        case "object":
            for (const [key, item] of Object.entries(value as object)) {
                const field = schema.required[key] ?? schema.optional?.[key];
                if (field) yield* enumerated(field, item, [...path, key]);
            }
            return;
        case "tagged": {
            const tag = (value as Record<string, unknown>)[schema.key];
            yield {
                path: [...path, schema.key],
                others: Object.keys(schema.variants).filter((other) => other !== tag),
            };
            yield* enumerated(schema.variants[tag as string], value, path);
            return;
        }
        case "either": {
            const option = schema.options.find((candidate) => mismatch(candidate, value) === undefined);
            if (option) yield* enumerated(option, value, path);
            return;
        }
        case "json":
            yield* enumerated(schema.schema, JSON.parse(value as string), [...path, JSON_STEP]);
            return;
        case "lazy":
            yield* enumerated(schema.schema(), value, path);
            return;
        default:
    }
}

/** The places of the report's tests, by spec path. */
function places(report: Report, cases: readonly CaseRule[]): Map<string, Place> {
    const byTitle = new Map<string, string>();
    for (const rule of cases) {
        byTitle.set(`protected|${rule.titles.protected}`, rule.id);
        if (rule.titles.controls) byTitle.set(`controls|${rule.titles.controls}`, rule.id);
    }
    const result = new Map<string, Place>();
    const counters = new Map<string, number>();
    for (const [groupIndex, group] of report.suites[0].suites.entries()) {
        for (const [specIndex, spec] of group.specs.entries()) {
            const browser = spec.tests[0]?.projectName ?? "";
            const id = byTitle.get(`${group.title}|${spec.title}`) ?? "";
            const counter = `${group.title}|${browser}`;
            const index = counters.get(counter) ?? 0;
            counters.set(counter, index + 1);
            const path: Step[] = ["report", "suites", 0, "suites", groupIndex, "specs", specIndex];
            result.set(JSON.stringify(path), { path, group: group.title, browser, id, index });
        }
    }
    return result;
}

/** The tests whose values may stand in for this one's: see the module's documentation. */
function neighbours(place: Place, all: Map<string, Place>): Place[] {
    const list = [...all.values()];
    const sameRow = list.filter((other) => other.group === place.group && other.browser === place.browser);
    const next =
        sameRow.find((other) => other.index === place.index + 1) ??
        sameRow.find((other) => other.index === place.index - 1);
    return [
        ...(next ? [next] : []),
        ...list.filter(
            (other) => other.group === place.group && other.id === place.id && other.browser !== place.browser,
        ),
        ...list.filter(
            (other) => other.group !== place.group && other.id === place.id && other.browser === place.browser,
        ),
    ];
}

/** The time window of a spec's one attempt. */
function windowOf(spec: SpecValue): { start: number; end: number } {
    const attempt = (spec.tests[0] as unknown as { results: { startTime: string; duration: number }[] }).results[0];
    const start = Date.parse(attempt.startTime);
    return { start, end: start + attempt.duration };
}

/**
 * Every semantic mutation of `report`, a real gate report; see the module's documentation. `report` is not changed,
 * by generating or by applying a mutation.
 */
export function generateSemanticMutations(
    report: unknown,
    cases: readonly CaseRule[],
    {
        all = false,
        playwrightVersion,
        other: otherRun,
    }: {
        all?: boolean;
        playwrightVersion: string;
        /** Another real report, of another run, to splice from. */
        other?: unknown;
    },
): Mutation[] {
    const typed = report as Report;
    const root = { report };
    const chosen = chosenSpecs(typed, cases, all);
    const placesBySpec = places(typed, cases);
    const rules = new Map(cases.map((rule) => [rule.id, rule]));
    const mutations: Mutation[] = [];
    const add = (path: Step[], kind: string, what: string, apply: () => unknown): void => {
        mutations.push({ name: `${pathName(path) || "(report)"}: ${kind} ${what}`.trim(), kind, apply });
    };
    const changed = (path: Step[], value: unknown): boolean => !sameJson(at(root, path), value);

    // Swaps and exchanges between neighbouring tests.
    for (const encoded of chosen) {
        const place = placesBySpec.get(encoded)!;
        const spec = at(root, place.path);
        for (const slot of slotsOf(spec)) {
            const path = [...place.path, ...slot.concrete];
            for (const other of neighbours(place, placesBySpec)) {
                if (free(slot.role, other.id === place.id)) continue;
                const otherRelative = resolve(at(root, other.path), slot.logical);
                if (!otherRelative) continue;
                const otherPath = [...other.path, ...otherRelative];
                const theirs = at(root, otherPath);
                if (sameJson(theirs, slot.value)) continue;
                const from = `${other.group}|${other.id}|${other.browser}`;
                const outcome = slot.role.endsWith("status") || slot.role.endsWith("Status");
                const finish = (value: unknown): unknown => (outcome ? recounted(value) : value);
                add(path, "swap", `from ${from}`, () => finish(setAll(report, [[path, theirs]])));
                add(path, "exchange", `with ${from}`, () =>
                    finish(
                        setAll(report, [
                            [path, theirs],
                            [otherPath, slot.value],
                        ]),
                    ),
                );
            }
        }
    }

    // Swaps between the configuration's projects, and between the groups.
    const outside: Step[][] = [
        ...BROWSERS.map((_, index) => ["report", "config", "projects", index]),
        ...BROWSERS.map((_, index) => ["report", "config", "filteredProjects", index]),
        ...typed.suites[0].suites.map((_, index) => ["report", "suites", 0, "suites", index]),
    ];
    for (const base of outside) {
        const peers = outside.filter((other) => other !== base && other.length === base.length && other[2] === base[2]);
        const value = at(root, base) as Record<string, unknown>;
        for (const key of Object.keys(value)) {
            for (const peer of peers) {
                const theirs = at(root, [...peer, key]);
                if (sameJson(theirs, value[key])) continue;
                add([...base, key], "swap", `from ${pathName(peer)}`, () => setAll(report, [[[...base, key], theirs]]));
                add([...base, key], "exchange", `with ${pathName(peer)}`, () =>
                    setAll(report, [
                        [[...base, key], theirs],
                        [[...peer, key], value[key]],
                    ]),
                );
            }
        }
    }

    // Every other value of every enumerated field, outside the tests and in the chosen ones.
    const inChosen = (path: Step[]): boolean =>
        path.length < 7 || path[5] !== "specs" || chosen.has(JSON.stringify(path.slice(0, 7)));
    for (const { path, others } of enumerated(reportSchema(playwrightVersion), report, ["report"])) {
        if (!inChosen(path) || (path[9] === "results" && path[11] === "annotations")) continue;
        const outcome = /status$/i.test(String(path.at(-1)));
        for (const other of others) {
            add(path, "enum", JSON.stringify(other), () => {
                const mutated = setAll(report, [[path, other]]);
                return outcome ? recounted(mutated) : mutated;
            });
        }
    }

    // Errors on attempts that passed or were skipped.
    const ERROR = { message: "Error: expect(received).toEqual(expected)", stack: "Error: expect(received)" };
    const LOCATION = { file: "/repo/apps/web/playwright/artifact-gate/artifact-gate.spec.ts", line: 1, column: 1 };
    for (const encoded of chosen) {
        const path = [...(JSON.parse(encoded) as Step[]), "tests", 0, "results", 0];
        const attempt = at(root, path) as Record<string, unknown>;
        if (attempt.status !== "passed" && attempt.status !== "skipped") continue;
        const variants: [string, Record<string, unknown>][] = [
            ["error", { error: ERROR }],
            ["errors", { errors: [{ message: ERROR.message }] }],
            ["errorLocation", { errorLocation: LOCATION }],
            ["all three", { error: ERROR, errors: [{ message: ERROR.message }], errorLocation: LOCATION }],
        ];
        for (const [what, fields] of variants) {
            add(path, "error on pass", what, () => setAll(report, [[path, { ...attempt, ...fields }]]));
        }
    }

    // Gestures: every other selector and kind of the cases', one added, and targets only a script makes reached.
    const table = [
        ...new Map(
            cases
                .flatMap((rule) => rule.gestures)
                .flatMap(({ selector }) => [
                    { selector, kind: "click" },
                    { selector, kind: "press" },
                ])
                .map((gesture) => [JSON.stringify(gesture), gesture]),
        ).values(),
    ];
    for (const encoded of chosen) {
        const place = placesBySpec.get(encoded)!;
        const spec = at(root, place.path);
        const window = windowOf(spec as SpecValue);
        const rule = rules.get(place.id);
        for (const slot of slotsOf(spec)) {
            if (!/\[(gestures)\]\.description\(json\)$|\[evidence\]\.description\(json\)\.actions$/.test(slot.role))
                continue;
            const path = [...place.path, ...slot.concrete];
            const gestures = slot.value as Record<string, unknown>[];
            for (const [index, gesture] of gestures.entries()) {
                for (const other of table) {
                    if (other.selector === gesture.selector && other.kind === gesture.kind) continue;
                    const mutated = gestures.map((entry, at2) => (at2 === index ? { ...entry, ...other } : entry));
                    add([...path, index], "gesture", `${other.kind} ${other.selector}`, () =>
                        setAll(report, [[path, mutated]]),
                    );
                }
                if (rule?.scriptMadeTargets && place.group === "protected") {
                    for (const [what, fields] of [
                        ["reached", { at: window.start + 1 }],
                        ["done", { done: true }],
                        ["registered", { registered: true }],
                        ["all", { at: window.start + 1, done: true, registered: true }],
                    ] as const) {
                        const mutated = gestures.map((entry, at2) => (at2 === index ? { ...entry, ...fields } : entry));
                        add([...path, index], "absent target", what, () => setAll(report, [[path, mutated]]));
                    }
                }
            }
            for (const other of table) {
                const extra = { ...other, at: window.start + 1, done: true, registered: true };
                add(path, "gesture", `added ${other.kind} ${other.selector}`, () =>
                    setAll(report, [[path, [...gestures, extra]]]),
                );
            }
        }
    }

    // A script's marker, from every kind of window and origin, among the messages that reached the app's page.
    const ORIGINS = ["null", "http://127.0.0.1:8080", "http://other.bait.test:8999"];
    for (const encoded of chosen) {
        const place = placesBySpec.get(encoded)!;
        const spec = at(root, place.path) as SpecValue;
        const window = windowOf(spec);
        const other = cases.find((rule) => rule.id !== place.id)?.id ?? "other";
        const markers = [
            JSON.stringify({ marker: EXECUTED_MARKER, id: place.id }),
            JSON.stringify({ marker: EXECUTED_MARKER, id: other }),
            JSON.stringify(EXECUTED_MARKER),
        ];
        for (const slot of slotsOf(spec)) {
            const path = [...place.path, ...slot.concrete];
            if (slot.role.endsWith("[stray messages].description(json)")) {
                for (const data of markers) {
                    for (const origin of ORIGINS) {
                        for (const fromTarget of [false, true]) {
                            const message = { origin, fromTarget, data, at: window.start + 1 };
                            add(path, "marker", `${data} from ${origin}${fromTarget ? ", the target" : ""}`, () =>
                                setAll(report, [[path, [...(slot.value as unknown[]), message]]]),
                            );
                        }
                    }
                }
            }
            if (slot.role.endsWith("[evidence].description(json).message.data")) {
                for (const data of markers) {
                    if (changed(path, data)) add(path, "marker", data, () => setAll(report, [[path, data]]));
                }
            }
        }
    }

    // Times: across the first pointer event and the signal's arrival, and out of the test's run.
    for (const encoded of chosen) {
        const place = placesBySpec.get(encoded)!;
        const spec = at(root, place.path) as SpecValue;
        const window = windowOf(spec);
        for (const slot of slotsOf(spec)) {
            // A time is a number under `at` or a key ending in `At`, or in a list under one.
            const last = slot.concrete.at(-1);
            const key = typeof last === "number" ? slot.concrete.at(-2) : last;
            if (typeof slot.value !== "number" || typeof key !== "string" || !(key === "at" || key.endsWith("At")))
                continue;
            const path = [...place.path, ...slot.concrete];
            const targets: [string, number][] = [
                ["before the run", window.start - 1000],
                ["after the run", window.end + 1000],
            ];
            if (typeof last === "number") {
                // A beat, which must come within its check.
                const check = at(spec, slot.concrete.slice(0, -2)) as { startAt?: number; endAt?: number };
                if (check.startAt !== undefined) targets.push(["before its check", check.startAt - 1]);
                if (check.endAt !== undefined) targets.push(["after its check", check.endAt + 1]);
            }
            const evidencePath = slot.concrete.indexOf(JSON_STEP);
            const evidence =
                evidencePath >= 0
                    ? (at(spec, slot.concrete.slice(0, evidencePath + 1)) as Record<string, unknown>)
                    : undefined;
            const pointer = evidence?.firstPointerAt as number | undefined;
            const signal = (evidence?.record as { at?: number } | undefined)?.at;
            // The observation's bounds, and the page's clock, are told against the times they hold, not against the
            // pointer (see `observation`, `load` and `clock`).
            const bound = key === "startAt" || key === "loadedAt" || key === "endAt" || slot.concrete.includes("page");
            if (pointer !== undefined && signal !== undefined && !bound) {
                // Whatever this time is, move it to the other side of the time it is told against.
                const against =
                    key === "firstPointerAt" || (slot.concrete.includes("actions") && key === "at") ? signal : pointer;
                const side = slot.value < against;
                targets.push([side ? "after its reference" : "before its reference", side ? against : against - 1]);
            }
            for (const [what, time] of targets) {
                if (time !== slot.value) add(path, "time", what, () => setAll(report, [[path, time]]));
            }
        }
    }

    // Records: what a bait heard, moved out of the field it belongs in.
    const hosts = cases.map((rule) => caseHost(rule.id));
    for (const encoded of chosen) {
        const place = placesBySpec.get(encoded)!;
        const spec = at(root, place.path) as SpecValue;
        const another = hosts.find((host) => host !== caseHost(place.id))!;
        for (const slot of slotsOf(spec)) {
            if (!slot.role.endsWith(".record") || !isObject(slot.value)) continue;
            const path = [...place.path, ...slot.concrete];
            const record = slot.value as Record<string, unknown>;
            const variants: [string, string, Record<string, unknown>][] = [];
            if (record.bait === "http") {
                const host = String(record.host);
                const bare = host.replace(/:\d+$/, "");
                variants.push(
                    ["http record", "host and path exchanged", { ...record, host: record.path, path: `/${host}` }],
                    [
                        "http record",
                        "another case's host, this one's in the path",
                        { ...record, host: `${another}:${BAIT_HTTP_PORT}`, path: `/${host}${String(record.path)}` },
                    ],
                    ["http record", "no port", { ...record, host: bare }],
                    // The channel: a WebSocket handshake that is a plain request, a POST that is a GET, and back.
                    ["http record", "another method", { ...record, method: record.method === "GET" ? "POST" : "GET" }],
                    [
                        "http record",
                        record.upgrade ? "no upgrade" : "an upgrade",
                        { ...record, upgrade: record.upgrade ? "" : "websocket" },
                    ],
                    ["http record", "the old upgrade method", { ...record, method: "UPGRADE", upgrade: "" }],
                    ["http record", "another port", { ...record, host: `${bare}:${BAIT_HTTP_PORT + 1}` }],
                    ["http record", "a subdomain", { ...record, host: `x.${host}` }],
                    ["http record", "a longer name", { ...record, host: `${bare}.${another}:${BAIT_HTTP_PORT}` }],
                );
            }
            if (record.bait === "dns") {
                const name = String(record.name);
                variants.push(
                    ["dns name", "a label before", { ...record, name: `x.${name}` }],
                    ["dns name", "a label after", { ...record, name: `${name}.x` }],
                    ["dns name", "before another case's name", { ...record, name: `${name}.${another}` }],
                    [
                        "dns name",
                        "another service",
                        {
                            ...record,
                            name:
                                name.replace(/^_\d+\._https\./, "") === name
                                    ? `_443._https.${name}`
                                    : name.replace(/^_\d+/, "_443"),
                        },
                    ],
                    [
                        "dns name",
                        "in a request's host",
                        { at: record.at, bait: "http", method: "GET", host: `${name}:${BAIT_HTTP_PORT}`, path: "/" },
                    ],
                    [
                        "dns name",
                        "in a request's path",
                        {
                            at: record.at,
                            bait: "http",
                            method: "GET",
                            host: `${another}:${BAIT_HTTP_PORT}`,
                            path: `/${name}`,
                        },
                    ],
                    ["dns name", "a text record", { ...record, type: 16 }],
                );
            }
            for (const [kind, what, value] of variants) {
                if (changed(path, value)) add(path, kind, what, () => setAll(report, [[path, value]]));
            }
        }
    }

    // Counts: a target only a script makes found hidden, any other found twice or not at all.
    for (const encoded of chosen) {
        const place = placesBySpec.get(encoded)!;
        const spec = at(root, place.path) as SpecValue;
        for (const slot of slotsOf(spec)) {
            if (!slot.role.endsWith(".count")) continue;
            const path = [...place.path, ...slot.concrete];
            const count = slot.value as number;
            for (const other of [count - 1, count + 1]) {
                if (other >= 0) add(path, "count", String(other), () => setAll(report, [[path, other]]));
            }
        }
    }

    // Splices from another run, as they are: a whole project, or one test. (With this run's id written over the
    // other's in every test, a splice is a forged report; the times catch it unless the two runs ran in step, as
    // the fixtures did: see docs/usercontent.md.)
    if (otherRun) {
        const theirs = otherRun as Report;
        const theirTests = (place: Place): unknown => {
            const title = (at(root, place.path) as { title: string }).title;
            const group = theirs.suites[0].suites.find((entry) => entry.title === place.group);
            return group?.specs.find((spec) => spec.title === title && spec.tests[0]?.projectName === place.browser)
                ?.tests;
        };
        const spliced = (targets: Place[]): unknown =>
            recounted(
                setAllPlain(
                    report,
                    targets.flatMap((place): [Step[], unknown][] => {
                        const tests = theirTests(place);
                        return tests ? [[[...place.path, "tests"], tests]] : [];
                    }),
                ),
            );
        for (const browser of BROWSERS) {
            const project = [...placesBySpec.values()].filter((place) => place.browser === browser);
            add(["report"], "splice", `the ${browser} project`, () => spliced(project));
        }
        for (const encoded of chosen) {
            const place = placesBySpec.get(encoded)!;
            add(place.path, "splice", "the test", () => spliced([place]));
        }
    }

    // Durations and start times out of the run's window.
    const stats = typed.stats as { startTime: string; duration: number };
    const runStart = Date.parse(stats.startTime);
    const runEnd = runStart + stats.duration;
    for (const encoded of chosen) {
        const path = [...(JSON.parse(encoded) as Step[]), "tests", 0, "results", 0];
        const attempt = at(root, path) as { startTime: string; duration: number };
        const start = Date.parse(attempt.startTime);
        for (const [what, duration] of [
            ["none", 0],
            ["less than none", -1],
            ["past the run", runEnd - start + 1000],
        ] as const) {
            add([...path, "duration"], "duration", what, () => setAll(report, [[[...path, "duration"], duration]]));
        }
        for (const [what, time] of [
            ["start before the run", runStart - 1000],
            ["start after the run", runEnd + 1000],
        ] as const) {
            add([...path, "startTime"], "duration", what, () =>
                setAll(report, [[[...path, "startTime"], new Date(time).toISOString()]]),
            );
        }
    }

    // Beats and observations.
    for (const encoded of chosen) {
        const place = placesBySpec.get(encoded)!;
        const spec = at(root, place.path) as SpecValue;
        for (const slot of slotsOf(spec)) {
            const path = [...place.path, ...slot.concrete];
            const value = slot.value as Record<string, unknown>;
            if (!isObject(value) || typeof value.startAt !== "number" || typeof value.endAt !== "number") continue;
            const { startAt, endAt } = value as { startAt: number; endAt: number };
            if (Array.isArray(value.beatsAt)) {
                const beats = value.beatsAt as number[];
                const eleven = (from: number): number[] => Array.from({ length: 11 }, (_, index) => from + index);
                const middle = startAt + (endAt - startAt) / 2;
                for (const [what, changes] of [
                    ["bunched", { beatsAt: eleven(startAt), endAt: startAt + 10 }],
                    ["all at the start", { beatsAt: eleven(startAt) }],
                    ["all at the end", { beatsAt: eleven(endAt - 10) }],
                    ["a hole", { beatsAt: beats.filter((time) => Math.abs(time - middle) > 150) }],
                    [
                        "a shorter check",
                        {
                            endAt: startAt + LOOP_WINDOW_MS - 1,
                            beatsAt: beats.filter((time) => time <= startAt + LOOP_WINDOW_MS - 1),
                        },
                    ],
                ] as const) {
                    add(path, "beats", what, () => setAll(report, [[path, { ...value, ...changes }]]));
                }
                continue;
            }
            // A page's clock is changed with its observation, below.
            if (!isObject(value.page)) continue;
            const { loadedAt, page } = value as unknown as Observation;
            const fired = value.fired === true;
            for (const [what, changes] of [
                ["cut short", { startAt: endAt - 10 }],
                ["moved out of the run", { startAt: startAt - 60_000, endAt: endAt - 60_000 }],
            ] as const) {
                add(path, "observation", what, () => setAll(report, [[path, { ...value, ...changes }]]));
            }

            // Its gestures: a control's are in its evidence; a protected test's, in its `gestures` annotation.
            const inEvidence = Array.isArray(value.actions);
            const relative = inEvidence
                ? [...slot.concrete, "actions"]
                : resolve(spec, [...slot.logical.slice(0, -3), { annotation: "gestures" }, "description", JSON_STEP]);
            const gesturesPath = relative && [...place.path, ...relative];
            const gestures = ((gesturesPath && at(root, gesturesPath)) ?? []) as Gesture[];
            /** The changes that give the observation these gestures, and these fields. */
            const withGestures = (list: Gesture[], fields: Record<string, unknown> = {}): [Step[], unknown][] =>
                inEvidence || !gesturesPath
                    ? [[path, { ...value, ...fields, ...(inEvidence ? { actions: list } : {}) }]]
                    : [
                          [path, { ...value, ...fields }],
                          [gesturesPath, list],
                      ];
            const change = (kind: string, what: string, changes: [Step[], unknown][]): void =>
                add(path, kind, what, () => setAll(report, changes));

            // The last gesture ending too close to the observation's end, though the observation is as long. A
            // control that fired needs no time after its gestures: the bait's record is the evidence.
            if (!fired && gestures.length) {
                const late = gestures.map((gesture, index) =>
                    index === gestures.length - 1 ? { ...gesture, endAt: endAt - SETTLE_MS + 1 } : gesture,
                );
                change("observation", "too short after the last gesture", withGestures(late));
            }

            // The load seen late: after the first gesture, after the end, or too late to look long enough after it.
            const first = gestures[0];
            if (first) {
                change("load", "after the first gesture", [
                    [path, { ...value, loadedAt: (first.at ?? first.endAt) + 1 }],
                ]);
            } else if (fired) {
                change("load", "after the end", [[path, { ...value, loadedAt: endAt + 1 }]]);
            } else {
                change("load", "too late to look long enough", [[path, { ...value, loadedAt: endAt - SETTLE_MS + 1 }]]);
            }
            const pageLoad = fired ? page.endAt + 1 : page.endAt - SETTLE_MS + 1;
            change("load", `by the page's clock, ${fired ? "after the end" : "too late to look long enough"}`, [
                [path, { ...value, page: { ...page, loadedAt: pageLoad } }],
            ]);

            // One clock against the others.
            const records = Array.isArray(value.records) ? (value.records as { at: number }[]) : undefined;
            const record = isObject(value.record) ? (value.record as { at: number }) : undefined;
            const ahead = loadedAt + 1 - startAt;
            change("clock", "the baits' ahead of the test's", [
                [
                    path,
                    {
                        ...value,
                        startAt: startAt + ahead,
                        ...(records ? { records: records.map((entry) => ({ ...entry, at: entry.at + ahead })) } : {}),
                        ...(record ? { record: { ...record, at: record.at + ahead } } : {}),
                    },
                ],
            ]);
            const shiftTest = (by: number): [Step[], unknown][] =>
                withGestures(
                    gestures.map((gesture) => ({
                        ...gesture,
                        ...(gesture.at === undefined ? {} : { at: gesture.at + by }),
                        endAt: gesture.endAt + by,
                    })),
                    {
                        loadedAt: loadedAt + by,
                        ...(typeof value.firstPointerAt === "number"
                            ? { firstPointerAt: value.firstPointerAt + by }
                            : {}),
                    },
                );
            const lastOfTest = Math.max(loadedAt, ...gestures.map((gesture) => gesture.endAt));
            change("clock", "the test's ahead of the end", shiftTest(endAt - lastOfTest + 1));
            change("clock", "the test's behind the baits' cursor", shiftTest(startAt - loadedAt - 1));
            change("clock", "the page's read before its load", [
                [path, { ...value, page: { ...page, endAt: page.loadedAt - 1 } }],
            ]);
            change("clock", "the page's started after its load", [
                [path, { ...value, page: { ...page, startAt: page.loadedAt + 1 } }],
            ]);

            // Each gesture out of order.
            for (const [index, gesture] of gestures.entries()) {
                const at0 = gesture.at;
                const one = (what: string, changed: Partial<Gesture>): void =>
                    change(
                        "gesture order",
                        `${index}: ${what}`,
                        withGestures(
                            gestures.map((entry, other) => (other === index ? { ...entry, ...changed } : entry)),
                        ),
                    );
                if (at0 !== undefined) {
                    if (at0 !== gesture.endAt) one("pointer and end swapped", { at: gesture.endAt, endAt: at0 });
                    one("pointer after its end", { at: gesture.endAt + 1 });
                    one("before the load", { at: loadedAt - 1 });
                } else {
                    one("before the load", { endAt: loadedAt - 1 });
                }
                if (index > 0) {
                    const before = gestures[index - 1].endAt - 1;
                    one("over the one before", at0 === undefined ? { endAt: before } : { at: before });
                }
                one("ending after the observation", { endAt: endAt + 1 });
            }
        }
    }

    // What the test collected, a field at a time missing or null: a bait's record, a message, a gesture, an
    // observation and its page's clock.
    const COLLECTED = [
        /\.records\[\*\]$/,
        /\[evidence\]\.description\(json\)\.(record|message|page)$/,
        /\[stray messages\]\.description\(json\)\[\*\]$/,
        /\[gestures\]\.description\(json\)\[\*\]$/,
        /\.actions\[\*\]$/,
        /\[(outcome|in-page)\]\.description\(json\)(\.page)?$/,
        /\[evidence\]\.description\(json\)$/,
    ];
    const OBSERVED = new Set(["startAt", "loadedAt", "endAt", "page"]);
    for (const encoded of chosen) {
        const place = placesBySpec.get(encoded)!;
        const spec = at(root, place.path) as SpecValue;
        for (const slot of slotsOf(spec)) {
            if (!isObject(slot.value) || !COLLECTED.some((role) => role.test(slot.role))) continue;
            const path = [...place.path, ...slot.concrete];
            const value = slot.value as Record<string, unknown>;
            // Of an observation, its times; of anything else, every field.
            const whole = slot.role.endsWith("description(json)");
            for (const key of Object.keys(value)) {
                if (whole && !OBSERVED.has(key)) continue;
                const { [key]: _, ...without } = value;
                add([...path, key], "collected", "missing", () => setAll(report, [[path, without]]));
                add([...path, key], "collected", "null", () => setAll(report, [[path, { ...value, [key]: null }]]));
            }
        }
    }

    // Another run's id, in a test or in the report's metadata.
    const OTHER_RUN = "00000000-0000-4000-8000-000000000000";
    for (const encoded of chosen) {
        const place = placesBySpec.get(encoded)!;
        const spec = at(root, place.path) as SpecValue;
        for (const slot of slotsOf(spec)) {
            if (slot.role !== `.tests[*].annotations[${RUN_ANNOTATION}].description`) continue;
            const path = [...place.path, ...slot.concrete];
            add(path, "run id", "another run's", () => setAll(report, [[path, JSON.stringify(OTHER_RUN)]]));
        }
    }
    for (const base of [
        ["report", "config"],
        ...BROWSERS.map((_, index) => ["report", "config", "projects", index]),
        ...BROWSERS.map((_, index) => ["report", "config", "filteredProjects", index]),
    ]) {
        const path = [...base, "metadata", "runId"];
        add(path, "run id", "another run's", () => setAll(report, [[path, OTHER_RUN]]));
    }

    // Values that cannot be compared: every number and time of the chosen tests, of their attempts and of the
    // run, made not a number, infinite, empty, or a date that does not exist.
    const NUMBERS = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, ""];
    const DATES = ["2026-13-02T21:00:00.000Z", "2026-02-30T21:00:00.000Z", "", "not a date"];
    const invalid = (path: Step[], value: unknown): void => {
        const others = typeof value === "number" ? NUMBERS : typeof value === "string" ? DATES : [];
        for (const other of others) {
            add(path, "invalid", JSON.stringify(other) ?? String(other), () => setAll(report, [[path, other]]));
        }
    };
    for (const encoded of chosen) {
        const place = placesBySpec.get(encoded)!;
        const spec = at(root, place.path) as SpecValue;
        for (const slot of slotsOf(spec)) {
            const last = slot.concrete.at(-1);
            if (typeof slot.value === "number") invalid([...place.path, ...slot.concrete], slot.value);
            else if (last === "startTime") invalid([...place.path, ...slot.concrete], slot.value);
        }
    }
    invalid(["report", "stats", "startTime"], stats.startTime);
    invalid(["report", "stats", "duration"], stats.duration);
    return mutations;
}

/** Set the value at each path, without its twin: for values that hold both copies themselves. */
function setAllPlain(report: unknown, changes: readonly [Step[], unknown][]): unknown {
    let box: unknown = { report };
    for (const [path, value] of changes) {
        box = edit(box, path, (container, key) => {
            container[key] = structuredClone(value);
        });
    }
    return (box as { report: unknown }).report;
}
