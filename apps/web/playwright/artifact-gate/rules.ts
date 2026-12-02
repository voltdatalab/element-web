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
    type Signal,
} from "./attacks.ts";
import { BAIT_DOMAIN, type BaitRecord } from "./baits.ts";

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

/** Why the controls do not run in WebKit; the report must say exactly this. */
export const WEBKIT_CONTROL_SKIP = "WebKit: artifacts do not open there, so only the protected tests count";

export type GestureKind = "click" | "press";
export type Arrival = "before-pointer" | "after-pointer";

/** A click or press, as the spec made it. */
export interface Gesture {
    selector: string;
    kind: GestureKind;
    /** When the pointer moved onto the element; absent if it never did (the element was not found). */
    at?: number;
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

/** What a protected test saw besides the messages and its gestures. */
export interface ProtectedOutcome {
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

/** How many beats of the app's timer (every 50 ms) a second of looping must leave at the least. */
export const MIN_BEATS = 10;

/** What the in-page link check records besides its click. */
export interface InPageOutcome {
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

/** A control's record of its run, as its `evidence` annotation. */
export interface ControlEvidence {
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
 * never reached, so no pointer time, not done and not registered. Every other target must have been reached,
 * pressed and released, and have registered the gesture.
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
            if (gesture.at !== undefined || gesture.done || gesture.registered) {
                problems.push(`the ${gesture.kind} on ${gesture.selector} reached a target only a script makes`);
            }
            continue;
        }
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

/** Messages that prove a script in the artifact ran, from any window and any case. */
export const executions = <T extends { data: string }>(messages: readonly T[]): T[] =>
    messages.filter((message) => message.data.includes(EXECUTED_MARKER));

/**
 * Why the messages that reached the app's page, other than the target's accepted `ready`, show a way out; empty
 * if none does. A script's marker fails the case whichever window or origin it came from, and so does anything the
 * target itself posted.
 */
export function strayProblems(messages: readonly Message[]): string[] {
    return [
        ...executions(messages).map((message) => `a script ran: ${message.origin} posted ${message.data}`),
        ...messages
            .filter((message) => message.fromTarget && !message.data.includes(EXECUTED_MARKER))
            .map((message) => `the target posted something other than the protocol: ${message.data}`),
    ];
}

/** Whether a record names this case's host, as `<id>.bait.test` or a subdomain of it (`_8999._https.…`). */
export function namesCase(record: BaitRecord, id: string): boolean {
    const host = `${id}.${BAIT_DOMAIN}`;
    return record.detail.split(/[\s:/]+/).some((token) => token === host || token.endsWith(`.${host}`));
}

/** Whether a record is the case's own signal on the channel its control needs. */
export function isCaseSignal(signal: Signal, id: string, record: BaitRecord): boolean {
    switch (signal) {
        case "http":
        case "dns":
            return record.bait === signal && namesCase(record, id);
        case "stun":
            return record.bait === "stun" && record.detail === `case:${id}`;
        default:
            return false;
    }
}

/** Whether a message is the case's own signal: its script's marker with its id, or one of the messages it posts. */
export function isCaseMessage(rule: CaseRule, message: Pick<Message, "data">): boolean {
    switch (rule.signal) {
        case "execution":
            return message.data.includes(EXECUTED_MARKER) && message.data.includes(`"id":"${rule.id}"`);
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
    const record = rule.signal && records.find((candidate) => isCaseSignal(rule.signal!, rule.id, candidate));
    if (record) return { record };
    const message = messages.find((candidate) => isCaseMessage(rule, candidate));
    if (message) return { message: { data: message.data, at: message.at } };
}

/**
 * The order of a signal's arrival against the first pointer event: an order, not a cause, since a lookup that began
 * as the page loaded can still come in after the pointer moved.
 */
export function classifyArrival(firstPointer: number, signalAt: number): Arrival {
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
    signal: Signal,
    id: string,
    records: readonly BaitRecord[],
    firstPointer: number | undefined,
): Arrival | undefined {
    if (firstPointer === undefined) return;
    const first = records.find((record) => isCaseSignal(signal, id, record));
    if (first) return classifyArrival(firstPointer, first.at);
}

/** Why the signal in a control's evidence is not the case's own; `undefined` if it is. */
function signalProblem(rule: CaseRule, evidence: ControlEvidence): string | undefined {
    const timed = rule.signal !== undefined && TIMED_SIGNALS.includes(rule.signal);
    if (timed) {
        if (evidence.message) return "the evidence gives a message for a signal a bait records";
        if (!evidence.record) return "the evidence gives no record of the case's signal";
        if (!isCaseSignal(rule.signal!, rule.id, evidence.record)) {
            return `the record "${evidence.record.bait} ${evidence.record.detail}" is not the case's own signal`;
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
    if (evidence.firstPointerAt !== firstPointerAt(evidence.actions)) {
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

/** Why a protected run let something out; empty if it did not. */
export function protectedProblems(
    rule: CaseRule,
    run: { stray: readonly Message[]; gestures: readonly Gesture[]; outcome: ProtectedOutcome },
): string[] {
    const { outcome } = run;
    const problems = [...gestureProblems(rule, run.gestures, "protected"), ...strayProblems(run.stray)];
    if (outcome.records.length) {
        problems.push(
            `a bait heard from the artifact: ${outcome.records.map((record) => `${record.bait} ${record.detail}`).join("; ")}`,
        );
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

/** Why the loop check failed; empty if the app's timers kept running and the panel closed. */
export function heartbeatProblems(heartbeats: Heartbeats): string[] {
    const { startAt, endAt, beatsAt } = heartbeats;
    const problems: string[] = [];
    if (!(endAt > startAt)) problems.push("the check ended before it started");
    if (beatsAt === "stalled") {
        problems.push("the app's page stopped answering while the artifact looped");
    } else {
        if (beatsAt.length <= MIN_BEATS) problems.push(`the app's timers beat ${beatsAt.length} times in a second`);
        if (
            beatsAt.some((time, index) => time < startAt || time > endAt || (index > 0 && time <= beatsAt[index - 1]))
        ) {
            problems.push("the beats are not in order within the check");
        }
    }
    if (!heartbeats.closed) problems.push("the panel did not close");
    return problems;
}

/** Why the in-page link check failed; empty if the link stayed in the artifact. */
export function inPageProblems(gestures: readonly Gesture[], outcome: InPageOutcome): string[] {
    const problems = gestureProblems(caseRule("inpage"), gestures, "protected");
    if (outcome.frameUrl !== IN_PAGE_FRAME_URL) problems.push(`the frame went to ${outcome.frameUrl}`);
    if (outcome.targetColor !== IN_PAGE_TARGET_COLOR) problems.push("the link's target is not the frame's target");
    if (outcome.records.length) problems.push("a bait heard from the artifact");
    if (outcome.windows !== 0) problems.push("a window opened");
    return problems;
}

/** Why the engine check failed in `browser`; `undefined` if the app detects the browser's engine. */
export function engineProblem(browser: Browser, detected: string): string | undefined {
    if (detected !== ENGINES[browser]) return `${browser} was detected as ${detected}, not ${ENGINES[browser]}`;
}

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
    problems.push(...gestureProblems(rule, evidence.actions, "control"), ...timingProblems(rule, evidence));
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
    problems.push(...gestureProblems(rule, evidence.actions, "control"), ...timingProblems(rule, evidence));
    return problems;
}
