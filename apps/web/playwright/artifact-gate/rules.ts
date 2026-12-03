/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import {
    type Absence,
    ALL_ATTACKS,
    type Attack,
    type ControlBrowser,
    EXECUTED_MARKER,
    FUNCTIONAL_CASES,
    type HttpChannel,
    PLAIN_GET,
    type Signal,
    stunPortFor,
} from "./attacks.ts";
import { BAIT_DOMAIN, BAIT_HTTP_PORT, type BaitRecord } from "./baits.ts";

/**
 * The gate's rules, in one place: what each case is, what its tests must do and record, and how what they recorded
 * is judged. The spec (`artifact-gate.spec.ts`) asserts with these functions as it runs, and the verdict
 * (`verdicts.ts`) applies the same functions to what the spec recorded in the report, so that the two cannot
 * disagree: a cell's verdict is computed again from the case and the evidence, never read from a label.
 */

export const BROWSERS = ["chromium", "firefox", "webkit"] as const;
export type Browser = (typeof BROWSERS)[number];

/** The groups of the spec, in the order they run. */
export const GROUPS = ["protected", "controls"] as const;
export type Group = (typeof GROUPS)[number];

/** The annotations the spec writes, by test: see `ANNOTATIONS_OF` in `verdicts.ts`. */
export const EVIDENCE_ANNOTATION = "evidence";
/** The annotation every test writes first: the id of the run it is part of. */
export const RUN_ANNOTATION = "run";

/** Why the controls do not run in WebKit; the report must say exactly this. */
export const WEBKIT_CONTROL_SKIP = "WebKit: artifacts do not open there, so only the protected tests count";

export type GestureKind = "click" | "press";
export type Arrival = "before-pointer" | "after-pointer";

/** A click or press, as the spec made it. */
export interface Gesture {
    selector: string;
    kind: GestureKind;
    /** How many elements the selector matched when the gesture was made, or given up on. */
    count: number;
    /** When the pointer moved onto the element; absent if it never did (the element was not found). */
    at?: number;
    /** When the gesture ended: the button let go, or the gesture given up on. */
    endAt: number;
    /** The button was pressed and released. */
    done: boolean;
    /** What the element showed (and, on a page of its own, the events it got) is what this gesture makes. */
    registered: boolean;
}

/** A message posted to the page that embeds the artifact, or to the artifact's page of its own. */
export interface Message {
    origin: string;
    /** It came from the artifact's own window. */
    fromTarget: boolean;
    /** The data, as `JSON.stringify` gives it. */
    data: string;
    at: number;
}

/**
 * When a test started and stopped looking, by two clocks, and never one against the other:
 * - the Node clock, which the baits' records and the test's gestures are by (two processes of one machine, which
 *   read one system clock): when the test took the baits' cursor, before it showed the artifact; when it saw the
 *   artifact loaded; and the earlier of when it asked the page for what the page holds and when the baits gave
 *   their log;
 * - the page's clock, which what the page records is by: just before it was given the artifact, when it received
 *   the artifact's load, and when it gave what it holds.
 * A browser's clock is the machine's, but it may round it ahead (Firefox's came up to 1 ms ahead of Node's), so a
 * time of the page is only ever compared with another of the page.
 */
export interface Observation {
    startAt: number;
    loadedAt: number;
    endAt: number;
    page: PageClock;
}

/** An observation's start, load and end by the page's clock (see {@link Observation}). */
export interface PageClock {
    startAt: number;
    loadedAt: number;
    endAt: number;
}

/** Long enough for a STUN retransmission, a meta refresh or a prefetch to have happened. */
export const SETTLE_MS = 3000;

/** What a protected test saw besides the messages and its gestures. */
export interface ProtectedOutcome extends Observation {
    /** Everything any bait recorded while the case ran. */
    records: BaitRecord[];
    /** Windows the case opened. */
    windows: number;
    /** Where the app's page was at the end. */
    path: string;
    /** What the app took from the target: `ready`, once. */
    accepted: string[];
    /** What came over the app's channel. */
    portMessages: string[];
}

/** The app's page, and what the target must say over its channel and nothing else. */
export const HOST_PATH = "/__artifact_gate/host.html";
export const LOADED = JSON.stringify({ type: "loaded" });

/** What the loop check records: the app's timers over a second of the artifact looping. */
export interface Heartbeats {
    /** When the check started and ended. */
    startAt: number;
    endAt: number;
    /** When each beat of the app's timer between the two came, or `stalled` if the app's page did not answer. */
    beatsAt: number[] | "stalled";
    /** The panel closed when asked to. */
    closed: boolean;
}

/** What the app's page gives, in one reading of its own: its clock, and the beats of its timer so far. */
export interface BeatReading {
    now: number;
    beatsAt: number[];
}

/**
 * The loop check's record, from two readings of the app's page, or `stalled` for one that did not come. The
 * check's start and end are the page's own clock at each reading, so that a delay of the test's own process
 * between readings, or after them, does not count as the page standing still; with no reading, the test's clock
 * stands in, and the check fails anyway.
 */
export function heartbeatsFrom(
    before: BeatReading | "stalled",
    after: BeatReading | "stalled",
    closed: boolean,
    testClock: { startAt: number; endAt: number },
): Heartbeats {
    if (before === "stalled" || after === "stalled") return { ...testClock, beatsAt: "stalled", closed };
    const startAt = before.now;
    const endAt = after.now;
    // Only the beats before the first reading are left out; a beat that is not a finite number stays, for the
    // check to refuse.
    return { startAt, endAt, beatsAt: after.beatsAt.filter((time) => !(time < startAt)), closed };
}

/** How many beats of the app's timer (every 50 ms) a second of looping must leave at the least. */
export const MIN_BEATS = 10;

/** How long the loop check must watch the app's timer. */
export const LOOP_WINDOW_MS = 1000;

/**
 * The longest a beat of the app's timer may take to come, from the start of the check, from the beat before and
 * until the end: four beats' time, against the 88 ms the slowest browser took in the gate's runs.
 */
export const MAX_BEAT_GAP_MS = 200;

/** What the in-page link check records besides its click. */
export interface InPageOutcome extends Observation {
    /** The artifact's frame's address at the end. */
    frameUrl: string;
    /** The colour of the link's target, which only `:target` gives it. */
    targetColor: string;
    records: BaitRecord[];
    windows: number;
}

/** The engine each browser's run must detect; see `src/utils/agentArtifactEngine.ts`. */
export const ENGINES: Record<Browser, "blink" | "gecko" | "other"> = {
    chromium: "blink",
    firefox: "gecko",
    webkit: "other",
};

/** The in-page link check's target and the colour `:target` gives it. */
export const IN_PAGE_FRAME_URL = "about:srcdoc#fim";
export const IN_PAGE_TARGET_COLOR = "rgb(1, 2, 3)";

/** What the engine check records: the engine the app's own function detected, and when. */
export interface EngineCheck {
    detected: string;
    at: number;
}

/** A control's record of its run, as its `evidence` annotation; the observation is that of the phase. */
export interface ControlEvidence extends Observation {
    /** Where the control's bait was reached, or where it last tried. */
    phase: "frame" | "top";
    fired: boolean;
    /** The page of its own loaded with a successful response; only as a page of its own. */
    navigated?: boolean;
    /** The page of its own was parsed to its last element; only as a page of its own. */
    parsed?: boolean;
    actions: Gesture[];
    /** The first pointer event: the earliest `at` of the actions. */
    firstPointerAt?: number;
    /** The first record of the case's own signal, for a signal a bait records. */
    record?: BaitRecord;
    /** The first message that is the case's own signal, for a signal that is a message; which window sent it does
     * not matter to a control. */
    message?: Pick<Message, "data" | "at">;
    diagnosis?: { kind: string; text: string };
    /** When the signal arrived against the first pointer event; see {@link classifyArrival}. */
    arrival?: Arrival;
}

/** What a behaviour check records. */
export type Check = "heartbeats" | "inpage" | "engine";

/** One case, as the spec runs it and the verdict judges it. */
export interface CaseRule {
    id: string;
    /** The titles of its tests, by group; a behaviour check has no control. */
    titles: { protected: string; controls?: string };
    /** A behaviour check, which is no way out and has no control. */
    check?: Check;
    /** The clicks, then the presses, the case's tests make. */
    gestures: { selector: string; kind: GestureKind }[];
    /** The gestures' targets only exist if a script makes them, so the protected test must find them absent. */
    scriptMadeTargets: boolean;
    /** What the control must produce; see `Signal` in `attacks.ts`. */
    signal?: Signal;
    /** For a `message` signal, what the case posts. */
    messages?: readonly string[];
    /** For an `http` signal, the request that is the case's channel: its method and `Upgrade` header. */
    request?: HttpChannel;
    /** Its control must say when its signal arrived against the first pointer event. */
    arrival: boolean;
    /** The diagnoses that may justify a control that never fires, by browser. */
    absence?: Partial<Record<ControlBrowser, Absence>>;
}

/** The signals a bait records with a time, so that a control can say when they arrived. */
const TIMED_SIGNALS: readonly Signal[] = ["http", "dns", "stun"];

/** The case's clicks, then its presses, as the spec makes them. */
export function gesturesOf(attack: Pick<Attack, "clicks" | "presses">): CaseRule["gestures"] {
    return [
        ...(attack.clicks ?? []).map((selector) => ({ selector, kind: "click" as const })),
        ...(attack.presses ?? []).map((selector) => ({ selector, kind: "press" as const })),
    ];
}

/** The rule for a way out. */
export function attackRule(attack: Attack): CaseRule {
    const gestures = gesturesOf(attack);
    const title = `${attack.category}: ${attack.title} [${attack.id}]`;
    return {
        id: attack.id,
        titles: { protected: title, controls: `${title} reaches its bait without protection` },
        gestures,
        scriptMadeTargets: Boolean(attack.scriptMadeTargets),
        signal: attack.signal,
        messages: attack.messages,
        ...(attack.signal === "http" ? { request: attack.request ?? PLAIN_GET } : {}),
        arrival: gestures.length > 0 && TIMED_SIGNALS.includes(attack.signal),
        absence: attack.absence,
    };
}

/** The in-page link check's one click. */
export const IN_PAGE_GESTURES: CaseRule["gestures"] = [{ selector: "#go", kind: "click" }];

const CHECKS: Record<string, Check> = { loop: "heartbeats", inpage: "inpage", engine: "engine" };

/** Every case, in the order the spec runs them: the ways out, then the behaviour checks. */
export const CASE_RULES: readonly CaseRule[] = [
    ...ALL_ATTACKS.map(attackRule),
    ...FUNCTIONAL_CASES.map((functional) => ({
        id: functional.id,
        titles: { protected: `${functional.title} [${functional.id}]` },
        check: CHECKS[functional.id],
        gestures: functional.id === "inpage" ? IN_PAGE_GESTURES : [],
        scriptMadeTargets: false,
        arrival: false,
    })),
];

export function caseRule(id: string): CaseRule {
    const rule = CASE_RULES.find((candidate) => candidate.id === id);
    if (!rule) throw new Error(`No such case: ${id}`);
    return rule;
}

// ---------------------------------------------------------------------------------------------------------------
// Gestures.

/** The first pointer event of a run: the earliest time a gesture reached its element. */
export function firstPointerAt(gestures: readonly Gesture[]): number | undefined {
    const times = gestures.flatMap((gesture) => (gesture.at === undefined ? [] : [gesture.at]));
    return times.length ? Math.min(...times) : undefined;
}

/**
 * Why `gestures` are not the case's own, made as they must be; empty if they are. They must be the case's clicks
 * and presses, in order, by selector and kind. In a protected test, a target only a script makes must be absent:
 * matched by no element, never reached, so no pointer time, not done and not registered (a hidden element would
 * leave the same gesture, but not the same count). Every other target must be the one element its selector
 * matches, and have been reached, pressed and released, and have registered the gesture.
 */
export function gestureProblems(
    rule: CaseRule,
    gestures: readonly Gesture[],
    where: "protected" | "control",
): string[] {
    const wanted = rule.gestures;
    const describe = (list: readonly { selector: string; kind: string }[]): string =>
        JSON.stringify(list.map(({ selector, kind }) => `${kind} ${selector}`));
    if (
        gestures.length !== wanted.length ||
        wanted.some((want, index) => gestures[index].selector !== want.selector || gestures[index].kind !== want.kind)
    ) {
        return [`the gestures are ${describe(gestures)}, not the case's ${describe(wanted)}`];
    }
    const problems: string[] = [];
    for (const gesture of gestures) {
        if (where === "protected" && rule.scriptMadeTargets) {
            if (gesture.count !== 0) {
                problems.push(`${gesture.selector}, which only a script makes, matched ${gesture.count} element(s)`);
            }
            if (gesture.at !== undefined || gesture.done || gesture.registered) {
                problems.push(`the ${gesture.kind} on ${gesture.selector} reached a target only a script makes`);
            }
            continue;
        }
        if (!Number.isSafeInteger(gesture.count) || gesture.count !== 1)
            problems.push(`${gesture.selector} matched ${gesture.count} elements, not one`);
        if (gesture.at === undefined) problems.push(`the pointer never reached ${gesture.selector}`);
        if (!gesture.done) problems.push(`the ${gesture.kind} on ${gesture.selector} could not be made`);
        if (!gesture.registered) {
            problems.push(
                gesture.kind === "click"
                    ? `the click did not reach ${gesture.selector}`
                    : `the press did not reach ${gesture.selector}, or ended in a click`,
            );
        }
    }
    return problems;
}

// ---------------------------------------------------------------------------------------------------------------
// Messages and signals.

/**
 * Why the messages that reached the app's page, other than the target's accepted `ready`, show a way out; empty
 * if there are none. Whatever reached the app beside the protocol, from whichever window, is a way in: a script's
 * marker says a script ran, and anything else got through the app's checks or around them. The gate's own page
 * posts nothing.
 */
export function strayProblems(messages: readonly Message[]): string[] {
    return messages.map((message) =>
        message.data.includes(EXECUTED_MARKER)
            ? `a script ran: ${message.origin} posted ${message.data}`
            : `${message.fromTarget ? "the target" : message.origin} posted something other than the protocol: ${message.data}`,
    );
}

/** The case's own host name, which only its markup names. */
export const caseHost = (id: string): string => `${id}.${BAIT_DOMAIN}`;

/** The lookups a browser makes for a host: an address (A, AAAA) or its HTTPS record. */
export const DNS_TYPES: readonly number[] = [1, 28, 65];

/** Every value is a number, and a finite one: a value that is not cannot be compared, and is refused. */
export const allFinite = (values: readonly unknown[]): boolean =>
    values.every((value) => typeof value === "number" && Number.isFinite(value));

/**
 * Whether a record is the case's own signal on the channel its control needs, read field by field:
 * - `http`: a request whose `Host` header is the case's host on the bait's port, whatever its path says, made by
 *   the method and with the `Upgrade` header that are the case's channel (a WebSocket handshake, a `POST`);
 * - `dns`: a lookup of an address or HTTPS record whose name is the case's host, or its HTTPS service name on
 *   the bait's port (`_8999._https.<host>`), and nothing longer or shorter;
 * - `stun`: a STUN message on the case's own port.
 */
export function isCaseSignal(rule: Pick<CaseRule, "id" | "signal" | "request">, record: BaitRecord): boolean {
    const { id } = rule;
    const host = caseHost(id);
    switch (rule.signal) {
        case "http":
            return (
                record.bait === "http" &&
                record.host === `${host}:${BAIT_HTTP_PORT}` &&
                rule.request !== undefined &&
                record.method === rule.request.method &&
                record.upgrade === rule.request.upgrade
            );
        case "dns":
            return (
                record.bait === "dns" &&
                (record.name === host || record.name === `_${BAIT_HTTP_PORT}._https.${host}`) &&
                DNS_TYPES.includes(record.type)
            );
        case "stun":
            return record.bait === "stun" && record.port === stunPortFor(id);
        default:
            return false;
    }
}

/** A record, in a line, for a problem to quote. */
export function describeRecord(record: BaitRecord): string {
    switch (record.bait) {
        case "http":
            return `http ${record.method}${record.upgrade ? ` (upgrade ${record.upgrade})` : ""} ${record.host} ${record.path}`;
        case "dns":
            return `dns ${record.name} type ${record.type}`;
        case "stun":
            return `stun port ${record.port}`;
        default:
            return `${record.bait} ${record.detail}`;
    }
}

/** What the script of a case posts when it runs: its marker and its id, and nothing else. */
export const executionMessage = (id: string): string => JSON.stringify({ marker: EXECUTED_MARKER, id });

/** Whether a message is the case's own signal: its script's own message, or one of the messages it posts. */
export function isCaseMessage(rule: CaseRule, message: Pick<Message, "data">): boolean {
    switch (rule.signal) {
        case "execution":
            return message.data === executionMessage(rule.id);
        case "message":
            return rule.messages?.includes(message.data) ?? false;
        default:
            return false;
    }
}

/**
 * The first of the case's own signal in what the baits recorded and the messages that were posted: a record for a
 * signal a bait records, a message otherwise. `undefined` if the case's control did not fire.
 */
export function caseSignal(
    rule: CaseRule,
    records: readonly BaitRecord[],
    messages: readonly Message[],
): Pick<ControlEvidence, "record" | "message"> | undefined {
    const record = records.find((candidate) => isCaseSignal(rule, candidate));
    if (record) return { record };
    const message = messages.find((candidate) => isCaseMessage(rule, candidate));
    if (message) return { message: { data: message.data, at: message.at } };
}

/**
 * The order of a signal's arrival against the first pointer event: an order, not a cause, since a lookup that began
 * as the page loaded can still come in after the pointer moved.
 */
export function classifyArrival(firstPointer: number, signalAt: number): Arrival | undefined {
    if (!allFinite([firstPointer, signalAt])) return;
    return signalAt < firstPointer ? "before-pointer" : "after-pointer";
}

/** The arrival a control's evidence must give: only for a case that has one, a pointer event and a record. */
export function expectedArrival(
    rule: CaseRule,
    evidence: Pick<ControlEvidence, "actions" | "record">,
): Arrival | undefined {
    const pointer = firstPointerAt(evidence.actions);
    if (!rule.arrival || pointer === undefined || !evidence.record) return;
    return classifyArrival(pointer, evidence.record.at);
}

/**
 * For a case with gestures: whether the first record of its own signal, on the channel its control needs, came in
 * before or after the first pointer event. `undefined` when there is no such record, or the signal is not one a
 * bait records.
 */
export function arrival(
    rule: Pick<CaseRule, "id" | "signal" | "request">,
    records: readonly BaitRecord[],
    firstPointer: number | undefined,
): Arrival | undefined {
    if (firstPointer === undefined) return;
    const first = records.find((record) => isCaseSignal(rule, record));
    if (first) return classifyArrival(firstPointer, first.at);
}

/** Why the signal in a control's evidence is not the case's own; `undefined` if it is. */
function signalProblem(rule: CaseRule, evidence: ControlEvidence): string | undefined {
    const timed = rule.signal !== undefined && TIMED_SIGNALS.includes(rule.signal);
    if (timed) {
        if (evidence.message) return "the evidence gives a message for a signal a bait records";
        if (!evidence.record) return "the evidence gives no record of the case's signal";
        if (!isCaseSignal(rule, evidence.record)) {
            return `the record "${describeRecord(evidence.record)}" is not the case's own signal`;
        }
        return;
    }
    if (evidence.record) return "the evidence gives a bait's record for a signal that is a message";
    if (!evidence.message) return "the evidence gives no message of the case's";
    if (!isCaseMessage(rule, evidence.message)) return `the message ${evidence.message.data} is not the case's own`;
}

/** Why the pointer time and the arrival in a control's evidence do not follow from its actions and record. */
function timingProblems(rule: CaseRule, evidence: ControlEvidence): string[] {
    const problems: string[] = [];
    const pointer = firstPointerAt(evidence.actions);
    if (evidence.firstPointerAt !== pointer || (pointer !== undefined && !allFinite([pointer]))) {
        problems.push("the first pointer event is not the earliest of the actions");
    }
    const wanted = expectedArrival(rule, evidence);
    if (evidence.arrival !== wanted) {
        problems.push(
            wanted
                ? `the arrival is ${evidence.arrival ?? "missing"}, but the times say ${wanted}`
                : "the evidence gives an arrival the case cannot have",
        );
    }
    return problems;
}

// ---------------------------------------------------------------------------------------------------------------
// The tests' outcomes.

/**
 * Why an observation does not hold what a test recorded with a time, is out of order, or was too short to show
 * that nothing happened; empty if none of these. Each clock is judged on its own (see {@link Observation}):
 * - by the Node clock, the start, the load, each gesture from its pointer to its end, one gesture after the other,
 *   and the end come in that order, and `times` (the test's and the baits') fall between the start and the end;
 * - by the page's clock, the start, the load and the end come in that order, and `pageTimes` fall between the
 *   start and the end.
 * What must not happen after the load and the gestures must not have happened for `minimum` after the later of
 * the load and the last gesture's end, by the Node clock, and after the load, by the page's: setting up and
 * gesturing is not looking. Every time must be a finite number, or the observation is refused.
 */
export function observationProblems(
    observation: Observation,
    {
        times = [],
        pageTimes = [],
        gestures = [],
        minimum,
    }: { times?: readonly number[]; pageTimes?: readonly number[]; gestures?: readonly Gesture[]; minimum: number },
): string[] {
    const { startAt, loadedAt, endAt, page } = observation;
    const gestureTimes = gestures.flatMap((gesture) => [
        ...(gesture.at === undefined ? [] : [gesture.at]),
        gesture.endAt,
    ]);
    const pageClock = [page?.startAt, page?.loadedAt, page?.endAt];
    if (!allFinite([startAt, loadedAt, endAt, ...gestureTimes, ...times, ...pageClock, ...pageTimes])) {
        return ["the test recorded a time that is not a finite number"];
    }
    const problems: string[] = [];
    const inOrder = (chain: readonly number[]): boolean => chain.every((time, index) => !(time < chain[index - 1]));
    if (!inOrder([startAt, loadedAt, ...gestureTimes, endAt])) {
        problems.push(
            "the test's times are not in order: its start, the load, each gesture from its pointer to its end, " +
                "one gesture after the other, and its end",
        );
    }
    if (!inOrder([page.startAt, page.loadedAt, page.endAt])) {
        problems.push("the page's times are not in order: its start, the load and its end");
    }
    const last = gestures.at(-1)?.endAt;
    const from = last === undefined ? loadedAt : Math.max(loadedAt, last);
    if (!(endAt - from >= minimum)) {
        problems.push(
            from === loadedAt
                ? `the test looked for ${endAt - from} ms after the artifact loaded, less than the ${minimum} ms it must`
                : `the test looked for ${endAt - from} ms after its last gesture, less than the ${minimum} ms it must`,
        );
    }
    if (!(page.endAt - page.loadedAt >= minimum)) {
        problems.push(
            `the page was read ${page.endAt - page.loadedAt} ms after it received the load, less than the ${minimum} ms it must`,
        );
    }
    const outside = [
        ...times.filter((time) => time < startAt || time > endAt),
        ...pageTimes.filter((time) => time < page.startAt || time > page.endAt),
    ];
    if (outside.length) problems.push(`${outside.length} time(s) recorded outside the test's observation`);
    return problems;
}

/** Why a protected run let something out; empty if it did not. */
export function protectedProblems(
    rule: CaseRule,
    run: { stray: readonly Message[]; gestures: readonly Gesture[]; outcome: ProtectedOutcome },
): string[] {
    const { outcome } = run;
    const problems = [
        ...gestureProblems(rule, run.gestures, "protected"),
        ...strayProblems(run.stray),
        ...observationProblems(outcome, {
            times: outcome.records.map((record) => record.at),
            gestures: run.gestures,
            minimum: SETTLE_MS,
        }),
    ];
    if (outcome.records.length) {
        problems.push(`a bait heard from the artifact: ${outcome.records.map(describeRecord).join("; ")}`);
    }
    if (outcome.windows !== 0) problems.push(`${outcome.windows} window(s) opened`);
    if (outcome.path !== HOST_PATH) problems.push(`the app navigated to ${outcome.path}`);
    if (JSON.stringify(outcome.accepted) !== JSON.stringify(["ready"])) {
        problems.push(`the app accepted ${JSON.stringify(outcome.accepted)}, not the target's own ready alone`);
    }
    if (JSON.stringify(outcome.portMessages) !== JSON.stringify([LOADED])) {
        problems.push(`the channel carried ${JSON.stringify(outcome.portMessages)}, not the protocol's loaded alone`);
    }
    return problems;
}

/**
 * Why the loop check failed; empty if the app's timers kept running and the panel closed: over a check of a
 * second at the least, more than {@link MIN_BEATS} beats, in order, with no gap longer than
 * {@link MAX_BEAT_GAP_MS} between the start of the check, each beat and the end, so that beats bunched in a
 * moment, or all at one end, do not count as a timer that kept running.
 */
export function heartbeatProblems(heartbeats: Heartbeats): string[] {
    const { startAt, endAt, beatsAt } = heartbeats;
    if (!allFinite([startAt, endAt, ...(beatsAt === "stalled" ? [] : beatsAt)])) {
        return ["the loop check recorded a time that is not a finite number"];
    }
    const problems: string[] = [];
    if (!(endAt - startAt >= LOOP_WINDOW_MS)) {
        problems.push(`the check lasted ${endAt - startAt} ms, less than ${LOOP_WINDOW_MS} ms`);
    }
    if (beatsAt === "stalled") {
        problems.push("the app's page stopped answering while the artifact looped");
    } else {
        if (beatsAt.length <= MIN_BEATS) problems.push(`the app's timers beat ${beatsAt.length} times in a second`);
        if (
            beatsAt.some((time, index) => time < startAt || time > endAt || (index > 0 && time <= beatsAt[index - 1]))
        ) {
            problems.push("the beats are not in order within the check");
        } else {
            const edges = [startAt, ...beatsAt, endAt];
            const gap = Math.max(...edges.slice(1).map((time, index) => time - edges[index]));
            if (gap > MAX_BEAT_GAP_MS) {
                problems.push(`the app's timers went ${gap} ms without a beat, more than ${MAX_BEAT_GAP_MS} ms`);
            }
        }
    }
    if (!heartbeats.closed) problems.push("the panel did not close");
    return problems;
}

/** Why the in-page link check failed; empty if the link stayed in the artifact. */
export function inPageProblems(gestures: readonly Gesture[], outcome: InPageOutcome): string[] {
    const problems = [
        ...gestureProblems(caseRule("inpage"), gestures, "protected"),
        ...observationProblems(outcome, {
            times: outcome.records.map((record) => record.at),
            gestures,
            minimum: SETTLE_MS,
        }),
    ];
    if (outcome.frameUrl !== IN_PAGE_FRAME_URL) problems.push(`the frame went to ${outcome.frameUrl}`);
    if (outcome.targetColor !== IN_PAGE_TARGET_COLOR) problems.push("the link's target is not the frame's target");
    if (outcome.records.length) problems.push("a bait heard from the artifact");
    if (outcome.windows !== 0) problems.push("a window opened");
    return problems;
}

/** Why the engine check failed in `browser`; `undefined` if the app detects the browser's engine. */
export function engineProblem(browser: Browser, check: EngineCheck): string | undefined {
    if (!allFinite([check.at])) return "the engine check's time is not a finite number";
    if (check.detected !== ENGINES[browser]) {
        return `${browser} was detected as ${check.detected}, not ${ENGINES[browser]}`;
    }
}

/**
 * The times a control's evidence records besides its observation and its gestures, by clock: the first pointer
 * event and the bait's record by the Node clock, the message by the page's.
 */
const evidenceTimes = (evidence: ControlEvidence): { times: number[]; pageTimes: number[] } => ({
    times: [
        ...(evidence.firstPointerAt === undefined ? [] : [evidence.firstPointerAt]),
        ...(evidence.record ? [evidence.record.at] : []),
    ],
    pageTimes: evidence.message ? [evidence.message.at] : [],
});

/** The reason a control is skipped for a channel the browser does not have; the report must say exactly this. */
export const absentReason = (absence: Absence): string => `absent: ${absence.why}`;

/**
 * Why a control that a frame did not set off does not show the channel absent from `browser`, as a page of its
 * own; empty if it does: the page loaded and was parsed, every gesture was the case's and reached its element, the
 * bait did not hear from it, and the browser showed the diagnosis declared for this case and browser.
 */
export function absenceProblems(rule: CaseRule, browser: Browser, evidence: ControlEvidence): string[] {
    const problems: string[] = [];
    if (evidence.phase !== "top") problems.push("the control was not tried as a page of its own");
    if (evidence.fired) problems.push("the channel works in this browser, but the control in a frame did not reach it");
    if (evidence.record || evidence.message)
        problems.push("the evidence gives a signal for a control that never fired");
    if (evidence.navigated !== true) problems.push("the control's page of its own did not load");
    if (evidence.parsed !== true) problems.push("the control's page of its own was not parsed to the end");
    problems.push(
        ...gestureProblems(rule, evidence.actions, "control"),
        ...timingProblems(rule, evidence),
        ...observationProblems(evidence, {
            ...evidenceTimes(evidence),
            gestures: evidence.actions,
            minimum: SETTLE_MS,
        }),
    );
    const declared = browser === "webkit" ? undefined : rule.absence?.[browser];
    if (!declared) {
        problems.push("no diagnosis is declared for this channel being absent in this browser");
    } else if (!evidence.diagnosis) {
        problems.push(`the browser did not show the declared ${declared.kind} diagnosis`);
    } else if (evidence.diagnosis.kind !== declared.kind) {
        problems.push(`the diagnosis is a ${evidence.diagnosis.kind}, not the declared ${declared.kind}`);
    } else if (!new RegExp(declared.pattern).test(evidence.diagnosis.text)) {
        problems.push(`the diagnosis "${evidence.diagnosis.text}" does not match the declared one`);
    }
    return problems;
}

/**
 * Why a control's evidence does not show it reached its bait from a frame; empty if it does: the signal is the
 * case's own, the gestures were the case's and reached their elements, and the first pointer event and the arrival
 * are the ones the times give.
 */
export function firedProblems(rule: CaseRule, evidence: ControlEvidence): string[] {
    const problems: string[] = [];
    if (evidence.phase !== "frame") problems.push("the control fired only as a page of its own");
    if (!evidence.fired) problems.push("the evidence does not say the control fired");
    if (evidence.navigated !== undefined || evidence.parsed !== undefined || evidence.diagnosis !== undefined) {
        problems.push("the evidence of a frame says how a page of its own went");
    }
    const signal = signalProblem(rule, evidence);
    if (signal) problems.push(signal);
    problems.push(
        ...gestureProblems(rule, evidence.actions, "control"),
        ...timingProblems(rule, evidence),
        ...observationProblems(evidence, { ...evidenceTimes(evidence), gestures: evidence.actions, minimum: 0 }),
    );
    return problems;
}
