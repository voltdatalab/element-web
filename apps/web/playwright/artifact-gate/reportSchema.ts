/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { devices } from "@playwright/test";

import { CONFIG_FILE, DEVICES, FIREFOX_USER_PREFS, SPEC_FILE, TEST_TIMEOUT } from "./gateConfig.ts";
import { BROWSERS, type Browser, EVIDENCE_ANNOTATION, RUN_ANNOTATION } from "./rules.ts";

/**
 * The whole of the report the gate accepts, closed: every object may have only the keys listed here, each of
 * exactly its type, and anything else refuses the report before any verdict. This is the raw report of one run
 * of `run-in-docker.sh`, as Playwright's JSON reporter writes it, and only that:
 * - a merged report (`playwright merge-reports`) is refused: its results carry a `shardIndex`, its command line
 *   is not the gate's, and it may name a project more than once;
 * - the configuration must be this gate's own, down to the settings its verdict depends on: three projects,
 *   once each and in order, one attempt per test, flaky tests failing the run, no shard, no filter;
 * - the annotations the spec writes are part of the schema too, and so is the JSON inside them.
 *
 * Fields the gate does not pin or bind are accepted with their type, and are listed in `PLAYWRIGHT_FIELDS_UNUSED`.
 * A report Playwright wrote of a run it interrupted can hold a `workerIndex` of -1, which this schema refuses: such
 * a run is not green anyway, and the refusal says why the report is not one the gate can judge.
 */

export type Schema =
    | { type: "string"; pattern?: RegExp }
    /** A moment as Playwright writes one, `2026-12-02T21:49:12.626Z`, which must be a real date. */
    | { type: "time" }
    | { type: "integer" }
    | { type: "number" }
    | { type: "boolean" }
    /** This JSON value and no other. */
    | { type: "exact"; value: unknown }
    | { type: "enum"; values: readonly unknown[] }
    | { type: "array"; items: Schema }
    | { type: "tuple"; items: readonly Schema[] }
    | { type: "object"; required: Readonly<Record<string, Schema>>; optional?: Readonly<Record<string, Schema>> }
    /** An object of one of several shapes, told apart by the value of one of its keys. */
    | { type: "tagged"; key: string; variants: Readonly<Record<string, Schema>> }
    | { type: "either"; options: readonly Schema[] }
    /** A string holding JSON of this shape. */
    | { type: "json"; schema: Schema }
    | { type: "lazy"; schema: () => Schema };

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const string = (pattern?: RegExp): Schema => ({ type: "string", pattern });
export const integer: Schema = { type: "integer" };
export const time: Schema = { type: "time" };
export const number: Schema = { type: "number" };
export const boolean: Schema = { type: "boolean" };
export const exact = (value: unknown): Schema => ({ type: "exact", value });
export const oneOf = (...values: unknown[]): Schema => ({ type: "enum", values });
export const array = (items: Schema): Schema => ({ type: "array", items });
export const tuple = (...items: Schema[]): Schema => ({ type: "tuple", items });
export const object = (required: Record<string, Schema>, optional?: Record<string, Schema>): Schema => ({
    type: "object",
    required,
    optional,
});
export const tagged = (key: string, variants: Record<string, Schema>): Schema => ({ type: "tagged", key, variants });
export const either = (...options: Schema[]): Schema => ({ type: "either", options });
export const json = (schema: Schema): Schema => ({ type: "json", schema });

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether two JSON values are the same, keys and all. */
export function sameJson(a: unknown, b: unknown): boolean {
    if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
    }
    if (isPlainObject(a) || isPlainObject(b)) {
        if (!isPlainObject(a) || !isPlainObject(b)) return false;
        const keys = Object.keys(a);
        return (
            keys.length === Object.keys(b).length &&
            keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
        );
    }
    return Object.is(a, b);
}

const describe = (value: unknown): string =>
    value === null ? "null" : Array.isArray(value) ? "an array" : `a ${typeof value}`;

/** Why `value` does not match `schema`, naming where; `undefined` if it does. */
export function mismatch(schema: Schema, value: unknown, at = "report"): string | undefined {
    switch (schema.type) {
        case "string":
            if (typeof value !== "string") return `${at} is ${describe(value)}, not a string`;
            if (schema.pattern && !schema.pattern.test(value)) return `${at} is not of the form ${schema.pattern}`;
            return;
        case "time":
            // The form alone lets through a 13th month or a 30th of February; the date must also read back as it is.
            if (typeof value !== "string" || !ISO_TIME.test(value)) return `${at} is not a time`;
            if (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
                return `${at} is not a valid date`;
            }
            return;
        case "integer":
            if (!Number.isSafeInteger(value) || (value as number) < 0) return `${at} is not a count`;
            return;
        case "number":
            if (typeof value !== "number" || !Number.isFinite(value)) return `${at} is not a number`;
            return;
        case "boolean":
            if (typeof value !== "boolean") return `${at} is ${describe(value)}, not a boolean`;
            return;
        case "exact":
            if (!sameJson(value, schema.value)) return `${at} is not ${JSON.stringify(schema.value)}`;
            return;
        case "enum":
            if (!schema.values.some((allowed) => Object.is(allowed, value))) {
                return `${at} is not one of ${schema.values.map((allowed) => JSON.stringify(allowed)).join(", ")}`;
            }
            return;
        case "array": {
            if (!Array.isArray(value)) return `${at} is ${describe(value)}, not an array`;
            for (const [index, item] of value.entries()) {
                const wrong = mismatch(schema.items, item, `${at}[${index}]`);
                if (wrong) return wrong;
            }
            return;
        }
        case "tuple": {
            if (!Array.isArray(value)) return `${at} is ${describe(value)}, not an array`;
            if (value.length !== schema.items.length)
                return `${at} has ${value.length} entries, not ${schema.items.length}`;
            for (const [index, item] of value.entries()) {
                const wrong = mismatch(schema.items[index], item, `${at}[${index}]`);
                if (wrong) return wrong;
            }
            return;
        }
        case "object": {
            if (!isPlainObject(value)) return `${at} is ${describe(value)}, not an object`;
            for (const key of Object.keys(schema.required)) {
                if (!Object.hasOwn(value, key)) return `${at}.${key} is missing`;
            }
            for (const [key, item] of Object.entries(value)) {
                const field = Object.hasOwn(schema.required, key)
                    ? schema.required[key]
                    : schema.optional && Object.hasOwn(schema.optional, key)
                      ? schema.optional[key]
                      : undefined;
                if (!field) return `${at}.${key} is not a field the gate knows`;
                const wrong = mismatch(field, item, `${at}.${key}`);
                if (wrong) return wrong;
            }
            return;
        }
        case "tagged": {
            if (!isPlainObject(value)) return `${at} is ${describe(value)}, not an object`;
            const tag = value[schema.key];
            if (typeof tag !== "string" || !Object.hasOwn(schema.variants, tag)) {
                return `${at}.${schema.key} is not one of ${Object.keys(schema.variants).join(", ")}`;
            }
            return mismatch(schema.variants[tag], value, at);
        }
        case "either": {
            const reasons = schema.options.map((option) => mismatch(option, value, at));
            return reasons.includes(undefined) ? undefined : reasons.join("; and ");
        }
        case "json": {
            if (typeof value !== "string") return `${at} is ${describe(value)}, not a string`;
            let parsed: unknown;
            try {
                parsed = JSON.parse(value);
            } catch {
                return `${at} is not JSON`;
            }
            return mismatch(schema.schema, parsed, `${at}(json)`);
        }
        case "lazy":
            return mismatch(schema.schema(), value, at);
    }
}

// ---------------------------------------------------------------------------------------------------------------
// What the spec writes: its annotations and the JSON in them.

export { BROWSERS, type Browser };

/** A click or press, as the spec records it (`Gesture` in `rules.ts`). */
const gesture = object(
    {
        selector: string(/^#[a-z0-9-]+$/),
        kind: oneOf("click", "press"),
        count: integer,
        endAt: integer,
        done: boolean,
        registered: boolean,
    },
    { at: integer },
);

/** What a bait recorded (`BaitRecord` in `baits.ts`), each thing it heard in a field of its own. */
export const baitRecord = tagged("bait", {
    http: object({
        at: integer,
        bait: exact("http"),
        method: string(),
        upgrade: string(),
        host: string(),
        path: string(),
    }),
    dns: object({ at: integer, bait: exact("dns"), name: string(), type: integer }),
    stun: object({ at: integer, bait: exact("stun"), port: integer }),
    tcp: object({ at: integer, bait: exact("tcp"), detail: string() }),
    turn: object({ at: integer, bait: exact("turn"), detail: string() }),
});

/** When a test started, saw the artifact loaded and stopped looking, by two clocks (`Observation` in `rules.ts`). */
const observation = {
    startAt: integer,
    loadedAt: integer,
    endAt: integer,
    page: object({ startAt: integer, loadedAt: integer, endAt: integer }),
};

/** The id of one run, which its report's metadata and every one of its tests carry. */
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A message posted to the app's page or to the artifact's page of its own (`Message` in `rules.ts`). */
export const message = object({ origin: string(), fromTarget: boolean, data: string(), at: integer });
/** The message that made a control, which says what was posted and when, not by which window. */
const signalMessage = object({ data: string(), at: integer });

const ARRIVALS = ["before-pointer", "after-pointer"] as const;

export const DIAGNOSIS_KINDS = ["console", "probe", "preload"] as const;

/**
 * A control's evidence (`ControlEvidence` in `rules.ts`). In a frame it is written only once the bait heard the
 * case, so it says nothing of a page of its own; as a page of its own it says how far the page got, and what the
 * browser said about the channel.
 */
const signalFields = {
    firstPointerAt: integer,
    record: baitRecord,
    message: signalMessage,
    arrival: oneOf(...ARRIVALS),
};
export const EVIDENCE: Schema = tagged("phase", {
    frame: object({ phase: exact("frame"), ...observation, fired: exact(true), actions: array(gesture) }, signalFields),
    top: object(
        {
            phase: exact("top"),
            ...observation,
            fired: boolean,
            navigated: boolean,
            parsed: boolean,
            actions: array(gesture),
        },
        { ...signalFields, diagnosis: object({ kind: oneOf(...DIAGNOSIS_KINDS), text: string() }) },
    ),
});

const location = object({ file: string(), line: integer, column: integer });

/** Every annotation the spec writes, and only those; which test writes which is in `verdicts.ts`. */
const annotation = tagged("type", {
    [RUN_ANNOTATION]: object({ type: exact(RUN_ANNOTATION), description: json(string(RUN_ID)) }),
    "stray messages": object({ type: exact("stray messages"), description: json(array(message)) }),
    "gestures": object({ type: exact("gestures"), description: json(array(gesture)) }),
    "outcome": object({
        type: exact("outcome"),
        description: json(
            object({
                ...observation,
                records: array(baitRecord),
                windows: integer,
                path: string(),
                accepted: array(string()),
                portMessages: array(string()),
            }),
        ),
    }),
    "heartbeats": object({
        type: exact("heartbeats"),
        description: json(
            object({
                startAt: integer,
                endAt: integer,
                beatsAt: either(array(integer), exact("stalled")),
                closed: boolean,
            }),
        ),
    }),
    "in-page": object({
        type: exact("in-page"),
        description: json(
            object({
                ...observation,
                frameUrl: string(),
                targetColor: string(),
                records: array(baitRecord),
                windows: integer,
            }),
        ),
    }),
    "engine": object({ type: exact("engine"), description: json(object({ detected: string(), at: integer })) }),
    [EVIDENCE_ANNOTATION]: object({ type: exact(EVIDENCE_ANNOTATION), description: json(EVIDENCE) }),
    // `test.skip()` records where it was called.
    "skip": object({ type: exact("skip"), description: string(/./), location }),
});

// ---------------------------------------------------------------------------------------------------------------
// Playwright's JSON report (`JSONReport` in playwright/types/testReporter.d.ts).

/** `TestError`, which may hold its cause. */
const testError: Schema = object(
    {},
    {
        message: string(),
        stack: string(),
        value: string(),
        snippet: string(),
        location,
        cause: { type: "lazy", schema: () => testError },
    },
);

const result = object(
    {
        workerIndex: integer,
        // One worker at a time.
        parallelIndex: exact(0),
        status: oneOf("passed", "failed", "timedOut", "skipped", "interrupted"),
        duration: number,
        errors: array(object({ message: string() }, { location })),
        stdout: array(either(object({ text: string() }), object({ buffer: string() }))),
        stderr: array(either(object({ text: string() }), object({ buffer: string() }))),
        retry: integer,
        startTime: time,
        annotations: array(annotation),
        attachments: array(object({ name: string(), contentType: string() }, { path: string(), body: string() })),
    },
    // Only on a result that did not pass.
    { error: testError, errorLocation: location },
);

export const TEST_OUTCOMES = ["expected", "skipped", "unexpected", "flaky"] as const;

const test = object({
    timeout: exact(TEST_TIMEOUT),
    annotations: array(annotation),
    expectedStatus: oneOf("passed", "failed", "timedOut", "skipped", "interrupted"),
    projectId: oneOf(...BROWSERS),
    projectName: oneOf(...BROWSERS),
    results: array(result),
    status: oneOf(...TEST_OUTCOMES),
});

const spec = object({
    title: string(),
    ok: boolean,
    // The words after an `@` in the title (`CSS @import` has one); coherence checks that they are.
    tags: array(string()),
    tests: array(test),
    id: string(),
    file: exact(SPEC_FILE),
    line: integer,
    column: integer,
});

/** The spec's file holds the `protected` and `controls` groups, and nothing outside them. */
const group = object({
    title: oneOf("protected", "controls"),
    file: exact(SPEC_FILE),
    column: integer,
    line: integer,
    specs: array(spec),
});
const fileSuite = object({
    title: exact(SPEC_FILE),
    file: exact(SPEC_FILE),
    column: exact(0),
    line: exact(0),
    specs: exact([]),
    suites: array(group),
});

/** The run's id, which every test must record too (see `verdicts.ts`), and its one worker. */
const metadata = object({ runId: string(RUN_ID), actualWorkers: exact(1) });

/** What each project runs, as `config.projects` has it. */
const project = (name: Browser): Schema =>
    object({
        outputDir: string(),
        repeatEach: exact(1),
        retries: exact(0),
        metadata,
        id: exact(name),
        name: exact(name),
        testDir: string(),
        testIgnore: exact([]),
        testMatch: exact([SPEC_FILE]),
        timeout: exact(TEST_TIMEOUT),
    });

/** What the project's device sets, exactly as the Playwright installed here describes it. */
const deviceUse = (name: Browser): Record<string, Schema> =>
    Object.fromEntries(Object.entries(devices[DEVICES[name]]).map(([key, value]) => [key, exact(value)]));
const BROWSER_USE: Record<Browser, Record<string, Schema>> = {
    chromium: { channel: exact("chromium") },
    firefox: { launchOptions: exact({ firefoxUserPrefs: FIREFOX_USER_PREFS }) },
    webkit: {},
};

/** The resolved project, as `config.filteredProjects` has it: what each browser actually ran with. */
const filteredProject = (name: Browser): Schema =>
    object({
        grep: exact({}),
        grepInvert: exact(null),
        outputDir: string(),
        repeatEach: exact(1),
        retries: exact(0),
        metadata,
        name: exact(name),
        testDir: string(),
        snapshotDir: string(),
        testIgnore: exact([]),
        testMatch: exact(SPEC_FILE),
        timeout: exact(TEST_TIMEOUT),
        use: object({
            baseURL: string(/^http:\/\/127\.0\.0\.1:\d+$/),
            ...deviceUse(name),
            ...BROWSER_USE[name],
        }),
        dependencies: exact([]),
        ignoreSnapshots: exact(false),
        __projectId: exact(name),
    });

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** The report of one run of the gate, by the Playwright of this `version`. */
export function reportSchema(version: string): Schema {
    return object({
        config: object({
            // `run-in-docker.sh`'s command line, with nothing added: no other retries, filter or project.
            argv: tuple(
                string(/(^|\/)node$/),
                string(/\/node_modules\/@playwright\/test\/cli\.js$/),
                exact("test"),
                exact("-c"),
                exact(CONFIG_FILE),
            ),
            configFile: string(new RegExp(`/${escape(CONFIG_FILE)}$`)),
            rootDir: string(),
            failOnFlakyTests: exact(true),
            forbidOnly: exact(false),
            fullyParallel: exact(false),
            globalSetup: string(/\/global-setup\.ts$/),
            globalTeardown: exact(null),
            globalTimeout: exact(0),
            // Playwright writes a regular expression as `{}`; only no filter at all is `{}` and `null`.
            grep: exact({}),
            grepInvert: exact(null),
            maxFailures: exact(0),
            metadata,
            // Playwright's defaults, which the gate's command line leaves as they are.
            preserveOutput: exact("always"),
            projects: tuple(...BROWSERS.map(project)),
            filteredProjects: tuple(...BROWSERS.map(filteredProject)),
            quiet: exact(false),
            reporter: tuple(
                tuple(exact("list"), exact(null)),
                tuple(exact("json"), object({ outputFile: string(/\/report\.json$/) })),
            ),
            reportSlowTests: exact({ max: 5, threshold: 300_000 }),
            shard: exact(null),
            tags: exact([]),
            updateSnapshots: exact("default"),
            updateSourceMethod: exact("patch"),
            version: exact(version),
            workers: exact(1),
            webServer: exact(null),
        }),
        suites: tuple(fileSuite),
        errors: array(testError),
        stats: object({
            startTime: time,
            duration: number,
            expected: integer,
            skipped: integer,
            unexpected: integer,
            flaky: integer,
        }),
    });
}

/**
 * Playwright fields the gate accepts with their type but neither pins nor binds to anything else: they describe
 * the run without bearing on the verdict. Every other field is pinned to one value, or bound by the verdict (see
 * `verdicts.ts`): a test's identity to its spec's `id`, its title and its place in the run, its run to the
 * report's, its times to the order and the window of the run (`stats`), its evidence to its own times, its
 * location to the other tests of the same `test()` call.
 */
export const PLAYWRIGHT_FIELDS_UNUSED = [
    "config.configFile, rootDir, globalSetup, argv[0..1], reporter's output file: paths, which only have a form",
    "config.projects[].outputDir, testDir; config.filteredProjects[].outputDir, testDir, snapshotDir, and use.baseURL " +
        "beyond its form: paths and the app's port",
    "results[].duration: more than zero, and bounded by the start of the next test and the end of the run, " +
        "otherwise free: it leaves out part of a test's setup, so the test's evidence is bound by the next start",
    "results[].stdout, stderr, attachments: what the test printed or attached, which the gate does not read",
] as const;
