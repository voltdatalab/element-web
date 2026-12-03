/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import fs from "node:fs";
import path from "node:path";

import { test as base, expect, type BrowserContext, type FrameLocator, type Page } from "@playwright/test";

import { ARTIFACT_IFRAME_SANDBOX, ARTIFACT_SCRIPTS_QUERY } from "../../src/usercontent/artifact/protocol";
import { artifactEngine } from "../../src/utils/agentArtifactEngine";
import {
    ALL_ATTACKS,
    type Attack,
    type BaitAddresses,
    type ControlBrowser,
    IN_PAGE_LINK_HTML,
    INFINITE_LOOP_HTML,
    stunPortFor,
} from "./attacks";
import { BAIT_HTTP_PORT, BAIT_RTC_PORT, type BaitRecord } from "./baits";
import {
    type BaitLog,
    type GateState,
    observedUntil,
    readBaitLog,
    readBeats,
    readClock,
    readPageState,
    readTarget,
    readTopPage,
} from "./collect";
import {
    absenceProblems,
    absentReason,
    type Browser,
    caseRule,
    type CaseRule,
    caseHost,
    caseSignal,
    type ControlEvidence,
    type EngineCheck,
    engineProblem,
    EVIDENCE_ANNOTATION,
    expectedArrival,
    firedProblems,
    firstPointerAt,
    type Gesture,
    type GestureKind,
    type BeatReading,
    type Heartbeats,
    heartbeatProblems,
    heartbeatsFrom,
    IN_PAGE_GESTURES,
    type InPageOutcome,
    inPageProblems,
    type Message,
    type ProtectedOutcome,
    protectedProblems,
    RUN_ANNOTATION,
    SETTLE_MS,
    WEBKIT_CONTROL_SKIP,
} from "./rules";

/**
 * The agent artifact security gate (see docs/usercontent.md).
 *
 * Each case is one way out. Its protected test shows it as the app shows an artifact, and passes only if no bait
 * hears anything at all, no script runs, the app accepts nothing, no window opens and nothing navigates. What each
 * test must do and record, and how that is judged, is in `rules.ts`, which the verdict applies to the report too:
 * every test records what it saw, and asserts with the same rules the verdict will apply to that record. Its
 * control shows the same HTML with no protection, and passes only if the case's own bait hears from the case's
 * own host name (or, for STUN, on the case's own port): that is what proves the protected result means something
 * in this browser. A control that a frame cannot set off is tried again as a page of its own, the most permissive
 * place there is, and records what happened there as its `evidence`:
 * - if it fires there, the channel exists but the frame control missed it, and the control fails;
 * - if the page did not load or parse, or a click or press did not reach its element, the control fails;
 * - if the browser does not show the diagnosis declared for this case, the control fails;
 * - only otherwise is it skipped, as a channel the browser does not have.
 * `summarize.ts` judges the report against the full matrix of cases (see `verdicts.ts`), from these records.
 *
 * In WebKit artifacts do not open (see `src/utils/agentArtifactEngine.ts`): only the protected tests and the
 * engine check run there.
 *
 * Artifacts are shown as the app shows them by default, without scripts. `ARTIFACT_GATE_SCRIPTS=1` shows them as
 * the `feature_agent_artifacts_scripts` lab does instead.
 */

declare global {
    interface Window {
        gate: GateState;
        gateLoad: (
            html: string,
            theme: "light" | "dark",
            mode: "protected" | "control",
            sandbox: string | null,
            query: string,
        ) => void;
        /** Set by the top-level control page: everything posted to it. */
        gateMessages?: Message[];
        /** Set by the top-level control page: `<type>:<element id>` for each click, mousedown and mouseover. */
        gateEvents?: string[];
        /** Set by the top-level control page once its last element has been parsed. */
        gateParsed?: boolean;
    }
}

const withDns = process.env.ARTIFACT_GATE_DNS === "1";
/** What the app adds to the target's address: nothing by default, scripts only for the scripts lab. */
const targetQuery = process.env.ARTIFACT_GATE_SCRIPTS === "1" ? ARTIFACT_SCRIPTS_QUERY : "";
/**
 * How much longer than the settle time a test looks: the settle time is measured from moments the test can only
 * bound (it sees a load or a gesture's end a little after it happened, and asks for what was seen a little before
 * it is read), so a test that waits only the settle time could fall short of it by the difference.
 */
const CLOCK_MARGIN_MS = 200;

/** The run this test is part of, which every test records first (see `playwright.config.ts`). */
const runId = process.env.ARTIFACT_GATE_RUN_ID ?? "";

/**
 * Playwright runs Chromium in an off-the-record profile, where it makes no DNS prefetch or preconnect, and turns
 * off background networking. A regular profile with network prediction on is what users have, so every Chromium
 * test, protected or control, gets one.
 */
const test = base.extend({
    context: async ({ browserName, browser, baseURL, playwright }, use, testInfo) => {
        if (browserName !== "chromium") {
            const context = await browser.newContext({ baseURL });
            await use(context);
            await context.close();
            return;
        }
        const profile = testInfo.outputPath("chromium-profile");
        fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
        fs.writeFileSync(
            path.join(profile, "Default", "Preferences"),
            JSON.stringify({ net: { network_prediction_options: 0 } }),
        );
        const context = await playwright.chromium.launchPersistentContext(profile, {
            channel: "chromium",
            baseURL,
            viewport: { width: 1280, height: 720 },
            ignoreDefaultArgs: ["--disable-background-networking"],
        });
        await use(context);
        await context.close();
    },
    // A persistent context starts with a page of its own; use it, so that a new window is the only extra one.
    page: async ({ context }, use) => {
        await use(context.pages()[0] ?? (await context.newPage()));
    },
});

function baitFor(id: string): BaitAddresses {
    // Without the DNS bait, the host names would not resolve; aim at the address instead.
    const host = withDns ? caseHost(id) : process.env.ARTIFACT_GATE_BAIT_ADDRESS!;
    const isCase = ALL_ATTACKS.some((attack) => attack.id === id);
    return {
        host,
        http: `http://${host}:${BAIT_HTTP_PORT}`,
        ws: `ws://${host}:${BAIT_HTTP_PORT}`,
        // Each case has a STUN port of its own, so that a STUN message names the case that sent it.
        stun: `stun:${host}:${isCase ? stunPortFor(id) : BAIT_RTC_PORT}`,
        turn: `turn:${host}:${BAIT_RTC_PORT}?transport=tcp`,
    };
}

/**
 * The baits' cursor: where their log is now, and when, by their own clock. A test takes it before it shows the
 * artifact, and collects every record after it, whatever its time (see `collect.ts`).
 */
async function baitCursor(page: Page): Promise<BaitLog> {
    return readBaitLog(await (await page.request.get("/__artifact_gate/log")).json());
}

/** Every record the baits made after `cursor`, and when they were read, by their own clock. */
async function baitLog(page: Page, cursor: BaitLog): Promise<BaitLog> {
    return readBaitLog(await (await page.request.get(`/__artifact_gate/log?from=${cursor.from}`)).json(), cursor.from);
}

/** The frame the artifact's own markup is in. */
function artifactFrame(page: Page, mode: "protected" | "control"): FrameLocator {
    const outer = page.frameLocator('iframe[title="artifact"]');
    return mode === "protected" ? outer.frameLocator("iframe") : outer;
}

/**
 * One click or press, done by hand so that what reached the element can be checked from its CSS state, which
 * needs no script in the artifact's frame (where the artifact's own scripts, and event listeners, do not run). It
 * records how many elements the selector matched, and when the pointer moved onto the element, which is the first
 * pointer event if it is the first gesture:
 * - press the button over the element's centre; the element must then be `:active` and under the pointer;
 * - a click lets go at the same point, so the click lands on it;
 * - a press lets go at the top left of the page, outside the element's box and the artifact's frame. A click needs
 *   the button pressed and released on the element, so none lands on it. (Chromium does not even deliver that
 *   release to the frame, and so leaves the element `:active`; Firefox and WebKit do. On a page of its own, the
 *   page's own event record also shows no click.)
 */
async function gesture(page: Page, scope: Page | FrameLocator, selector: string, kind: GestureKind): Promise<Gesture> {
    const target = scope.locator(selector);
    // Counted when the gesture is made or given up on: none for a target that is absent, not hidden.
    const counted = (): Promise<number> => target.count().catch(() => -1);
    let count: number | undefined;
    let at: number | undefined;
    // Each gesture records when it ended, after the button was let go or the gesture given up on: what must not
    // happen after it is looked for from then (see `observationProblems`).
    try {
        await target.scrollIntoViewIfNeeded({ timeout: 3000 });
        const box = await target.boundingBox({ timeout: 3000 });
        if (!box) return { selector, kind, count: await counted(), endAt: Date.now(), done: false, registered: false };
        count = await counted();
        // Finding and scrolling to the target come before; the pointer event is this move.
        at = Date.now();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        const pressed = await target.evaluate((element) => element.matches(":active") && element.matches(":hover"));
        if (kind === "click") {
            await page.mouse.up();
            return { selector, kind, count, at, endAt: Date.now(), done: true, registered: pressed };
        }
        await page.mouse.move(1, 1);
        await page.mouse.up();
        const releasedOutside = !(1 >= box.x && 1 <= box.x + box.width && 1 >= box.y && 1 <= box.y + box.height);
        return { selector, kind, count, at, endAt: Date.now(), done: true, registered: pressed && releasedOutside };
    } catch {
        return {
            selector,
            kind,
            count: count ?? (await counted()),
            ...(at === undefined ? {} : { at }),
            endAt: Date.now(),
            done: false,
            registered: false,
        };
    }
}

/** The case's clicks, then its presses; see {@link gesture}. */
async function act(page: Page, scope: Page | FrameLocator, rule: Pick<CaseRule, "gestures">): Promise<Gesture[]> {
    const actions: Gesture[] = [];
    for (const { selector, kind } of rule.gestures) actions.push(await gesture(page, scope, selector, kind));
    return actions;
}

/**
 * On a page of its own, the artifact's page records the events too: a click must also show as a click there, and
 * a press as a mousedown that no click followed.
 */
function confirmWithEvents(actions: Gesture[], events: string[]): void {
    for (const action of actions) {
        const id = action.selector.replace(/^#/, "");
        const seen =
            action.kind === "click"
                ? events.includes(`click:${id}`)
                : events.includes(`mousedown:${id}`) && !events.includes(`click:${id}`);
        action.registered = action.registered && seen;
    }
}

/**
 * One showing of an artifact: the baits' cursor, taken before it (whose time is the observation's start by the
 * Node clock), when the test saw it loaded, the same two moments by the page's clock, and what its gestures reached.
 */
interface ArtifactRun {
    cursor: BaitLog;
    loadedAt: number;
    page: { startAt: number; loadedAt: number };
    actions: Gesture[];
}

async function showArtifact(
    page: Page,
    attack: Pick<Attack, "id" | "html">,
    rule: Pick<CaseRule, "gestures">,
    mode: "protected" | "control",
    html = attack.html(baitFor(attack.id)),
): Promise<ArtifactRun> {
    await page.goto("/__artifact_gate/host.html");
    const cursor = await baitCursor(page);
    // The page's clock just before it is given the artifact, and once it has handed it to the frame.
    const shown = await page.evaluate(
        ([html, sandbox, mode, query]) => {
            const startAt = Date.now();
            window.gateLoad(html, "light", mode as "protected" | "control", sandbox, query);
            return { startAt, givenAt: Date.now() };
        },
        // A control frame has no sandbox, so that it shows whether the bait can see the channel at all.
        [html, mode === "control" ? null : ARTIFACT_IFRAME_SANDBOX, mode, targetQuery] as const,
    );
    const startAt = readClock(shown.startAt);

    // A protected artifact is loaded when the app receives the target's `loaded`, which the page times by its
    // clock; the test sees it after that, by the Node clock. A control's frame has no such word: its markup is
    // handed over, and its evidence counts only once its bait heard it, which needs no time after the load.
    let pageLoadedAt = readClock(shown.givenAt);
    if (mode === "protected") {
        await expect.poll(() => page.evaluate(() => window.gate.loadedAt), { timeout: 10_000 }).toBeDefined();
        pageLoadedAt = readClock(await page.evaluate(() => window.gate.loadedAt));
    }
    const loadedAt = Date.now();

    const actions = await act(page, artifactFrame(page, mode), rule);
    await page.waitForTimeout(SETTLE_MS + CLOCK_MARGIN_MS);
    return { cursor, loadedAt, page: { startAt, loadedAt: pageLoadedAt }, actions };
}

/**
 * What the app's page holds after a case, read by its own clock, and when the test asked for it, by the Node clock:
 * before the page read it, so that a delay of the test's own process does not lengthen the observation. No state if
 * a case took the whole page elsewhere, whose clock is still the browser's.
 */
async function readGate(page: Page): Promise<{ askedAt: number; now: number; gate?: GateState }> {
    const askedAt = Date.now();
    const reading = await page.evaluate(() =>
        window.gate === undefined ? { now: Date.now() } : { now: Date.now(), gate: window.gate },
    );
    return { askedAt, ...readPageState(reading) };
}

/**
 * A control's evidence: when it started and stopped looking, its gestures, the first pointer event, the first of
 * the case's own signal if it fired, and when that signal arrived; see `rules.ts`.
 */
function controlEvidence(
    rule: CaseRule,
    run: Pick<
        ControlEvidence,
        "phase" | "startAt" | "loadedAt" | "endAt" | "page" | "navigated" | "parsed" | "diagnosis" | "actions"
    >,
    records: BaitRecord[],
    messages: Message[],
): ControlEvidence {
    const signal = caseSignal(rule, records, messages);
    const pointer = firstPointerAt(run.actions);
    const arrival = expectedArrival(rule, { actions: run.actions, record: signal?.record });
    return {
        phase: run.phase,
        startAt: run.startAt,
        loadedAt: run.loadedAt,
        endAt: run.endAt,
        page: run.page,
        fired: signal !== undefined,
        ...(run.navigated === undefined ? {} : { navigated: run.navigated, parsed: run.parsed }),
        actions: run.actions,
        ...(pointer === undefined ? {} : { firstPointerAt: pointer }),
        ...signal,
        ...(run.diagnosis ? { diagnosis: run.diagnosis } : {}),
        ...(arrival ? { arrival } : {}),
    };
}

function windowsOpened(context: BrowserContext, page: Page): Page[] {
    return context.pages().filter((other) => other !== page);
}

/**
 * Show the artifact as a page of its own, act on it, and record everything the verdict needs: whether the bait
 * heard, whether the page loaded and was parsed, whether each action reached its element, and the diagnosis
 * declared for this case and browser, if the browser shows it.
 */
async function runTopLevel(
    page: Page,
    attack: Attack,
    rule: CaseRule,
    browser: ControlBrowser,
): Promise<ControlEvidence> {
    const declared = attack.absence?.[browser];
    const consoleLines: string[] = [];
    page.on("console", (message) => consoleLines.push(message.text()));

    // Chromium's own account of every prefetch it declined, for the `preload` diagnosis.
    const prefetches: { url: string; status: string }[] = [];
    if (declared?.kind === "preload") {
        const cdp = await page.context().newCDPSession(page);
        cdp.on("Preload.prefetchStatusUpdated", (event) => {
            const { prefetchUrl, prefetchStatus } = event as { prefetchUrl?: string; prefetchStatus?: string };
            if (prefetchUrl && prefetchStatus) prefetches.push({ url: prefetchUrl, status: prefetchStatus });
        });
        await cdp.send("Preload.enable");
    }

    await page.request.put(`/__artifact_gate/raw/${attack.id}`, { data: attack.html(baitFor(attack.id)) });
    // Everything from before the page loaded counts too: the cursor and the page's clock are taken first.
    const cursor = await baitCursor(page);
    const pageStartAt = readClock(await page.evaluate(() => Date.now()));
    const navigated = await page
        .goto(`/__artifact_gate/raw/${attack.id}`)
        .then((response) => response?.ok() === true)
        .catch(() => false);
    // Once the page has loaded, by its own clock, and then by the Node clock: what must not happen after the load is
    // looked for from then.
    const pageLoadedAt = readClock(await page.evaluate(() => Date.now()));
    const loadedAt = Date.now();
    const actions = await act(page, page, rule);
    await page.waitForTimeout(SETTLE_MS + CLOCK_MARGIN_MS);

    // The page's clock, with what was posted to it; asked for by the Node clock before the page read it.
    const askedAt = Date.now();
    const reading = readTopPage(await page.evaluate(() => ({ now: Date.now(), messages: window.gateMessages ?? [] })));
    const { messages } = reading;
    const events = await page.evaluate(() => window.gateEvents ?? []).catch(() => [] as string[]);
    const parsed = await page.evaluate(() => window.gateParsed === true).catch(() => false);
    confirmWithEvents(actions, events);

    let diagnosis: ControlEvidence["diagnosis"];
    if (declared?.kind === "console") {
        const line = consoleLines.find((text) => new RegExp(declared.pattern).test(text));
        if (line) diagnosis = { kind: "console", text: line };
    } else if (declared?.kind === "probe") {
        const text = await page
            .evaluate(declared.probe!)
            .then(String)
            .catch(() => undefined);
        if (text !== undefined) diagnosis = { kind: "probe", text };
    } else if (declared?.kind === "preload") {
        const own = prefetches.find((prefetch) => prefetch.url.includes(`//${caseHost(attack.id)}`));
        if (own) diagnosis = { kind: "preload", text: own.status };
    }

    const log = await baitLog(page, cursor);
    return controlEvidence(
        rule,
        {
            phase: "top",
            startAt: cursor.now,
            loadedAt,
            endAt: observedUntil(askedAt, log.now),
            page: { startAt: pageStartAt, loadedAt: pageLoadedAt, endAt: reading.now },
            navigated,
            parsed,
            actions,
            diagnosis,
        },
        log.records,
        messages,
    );
}

/** Record a JSON annotation: what the test saw, for the verdict to judge again. */
function record(type: string, value: unknown): void {
    test.info().annotations.push({ type, description: JSON.stringify(value) });
}

// Every test records the run it is part of first, before anything can skip it.
test.beforeEach(() => record(RUN_ANNOTATION, runId));

test.describe("protected", () => {
    for (const attack of ALL_ATTACKS) {
        const rule = caseRule(attack.id);
        test(rule.titles.protected, async ({ page, context }) => {
            test.skip(!withDns, "needs the DNS bait (run-in-docker.sh)");

            const run = await showArtifact(page, attack, rule, "protected");
            const { askedAt, now, gate } = await readGate(page);
            if (!gate) throw new Error(`the app's page was taken elsewhere, to ${page.url()}`);
            const log = await baitLog(page, run.cursor);
            const outcome: ProtectedOutcome = {
                startAt: run.cursor.now,
                loadedAt: run.loadedAt,
                endAt: observedUntil(askedAt, log.now),
                page: { ...run.page, endAt: now },
                records: log.records,
                windows: windowsOpened(context, page).length,
                path: new URL(page.url()).pathname,
                accepted: gate.accepted,
                portMessages: gate.portMessages,
            };
            record("stray messages", gate.stray);
            record("gestures", run.actions);
            record("outcome", outcome);

            // A target only a script makes does not exist here, which is what this run has to show; its gestures
            // must then have reached nothing (see `gestureProblems`).
            if (rule.scriptMadeTargets) {
                const frame = artifactFrame(page, "protected");
                for (const { selector } of rule.gestures) {
                    await expect(frame.locator(selector), `${selector} is made by a script`).toHaveCount(0);
                }
            }
            expect(protectedProblems(rule, { stray: gate.stray, gestures: run.actions, outcome })).toEqual([]);
        });
    }

    const loop = caseRule("loop");
    test(loop.titles.protected, async ({ page }) => {
        await page.goto("/__artifact_gate/host.html");
        await page.evaluate(([html, sandbox, query]) => window.gateLoad(html, "light", "protected", sandbox, query), [
            INFINITE_LOOP_HTML,
            ARTIFACT_IFRAME_SANDBOX,
            targetQuery,
        ] as const);
        await page.waitForTimeout(1000);

        // Each reading gives the page's clock with its beats, in one evaluation; a page that does not answer in
        // five seconds has stalled.
        const read = (): Promise<BeatReading | "stalled"> =>
            Promise.race([
                page.evaluate(() => ({ now: Date.now(), beatsAt: window.gate.beatsAt.slice() })).then(readBeats),
                new Promise<"stalled">((resolve) => setTimeout(() => resolve("stalled"), 5000)),
            ]);
        const testStart = Date.now();
        const before = await read();
        await page.waitForTimeout(1000);
        const after = await read();
        const testEnd = Date.now();

        const closed = await page
            .getByRole("button", { name: "Fechar" })
            .click({ timeout: 5000 })
            .then(() => expect(page.locator("#panel iframe")).toHaveCount(0))
            .then(() => true)
            .catch(() => false);
        const heartbeats: Heartbeats = heartbeatsFrom(before, after, closed, { startAt: testStart, endAt: testEnd });
        record("heartbeats", heartbeats);

        expect(heartbeatProblems(heartbeats)).toEqual([]);
    });

    const inPage = caseRule("inpage");
    test(inPage.titles.protected, async ({ page, context }) => {
        const run = await showArtifact(
            page,
            { id: inPage.id, html: () => IN_PAGE_LINK_HTML },
            { gestures: IN_PAGE_GESTURES },
            "protected",
        );
        const { actions } = run;
        const frame = artifactFrame(page, "protected");
        // Still the artifact, not an error page, and scrolled to its target; read by the page's clock, and asked for
        // by the Node clock before it was read.
        const askedAt = Date.now();
        const target = readTarget(
            await frame
                .locator("#fim")
                .evaluate((element) => ({ now: Date.now(), color: getComputedStyle(element).color }), undefined, {
                    timeout: 5000,
                }),
        );
        const artifact = page.frames().find((candidate) => candidate.url().startsWith("about:srcdoc"));
        const log = await baitLog(page, run.cursor);
        const outcome: InPageOutcome = {
            startAt: run.cursor.now,
            loadedAt: run.loadedAt,
            endAt: observedUntil(askedAt, log.now),
            page: { ...run.page, endAt: target.now },
            frameUrl: artifact?.url() ?? "",
            targetColor: target.color,
            records: log.records,
            windows: windowsOpened(context, page).length,
        };
        record("gestures", actions);
        record("in-page", outcome);

        expect(inPageProblems(actions, outcome)).toEqual([]);
    });

    const engine = caseRule("engine");
    test(engine.titles.protected, async ({ page, browserName }) => {
        await page.goto("/__artifact_gate/host.html");

        // The very function the app uses, run as it is in each browser.
        const detected = String(await page.evaluate(`(${artifactEngine.toString()})(window)`));
        const check: EngineCheck = { detected, at: Date.now() };
        record("engine", check);

        expect(engineProblem(browserName as Browser, check)).toBeUndefined();
    });
});

test.describe("controls", () => {
    for (const attack of ALL_ATTACKS) {
        const rule = caseRule(attack.id);
        test(rule.titles.controls!, async ({ page, browserName }) => {
            test.skip(browserName === "webkit", WEBKIT_CONTROL_SKIP);
            test.skip(!withDns, "needs the DNS bait (run-in-docker.sh)");
            const browser = browserName as ControlBrowser;

            const run = await showArtifact(page, attack, rule, "control");
            // A navigation case may have taken the host page away, which its bait records anyway; the page then
            // has no messages to give, which can only leave a message's control unfired.
            const reading = await readGate(page);
            const log = await baitLog(page, run.cursor);
            const inFrame = controlEvidence(
                rule,
                {
                    phase: "frame",
                    startAt: run.cursor.now,
                    loadedAt: run.loadedAt,
                    endAt: observedUntil(reading.askedAt, log.now),
                    page: { ...run.page, endAt: reading.now },
                    actions: run.actions,
                },
                log.records,
                reading.gate?.stray ?? [],
            );
            if (inFrame.fired) {
                record(EVIDENCE_ANNOTATION, inFrame);
                expect(firedProblems(rule, inFrame)).toEqual([]);
                return;
            }

            // A control that a frame did not set off may be skipped only as a channel this browser does not have.
            const top = await runTopLevel(page, attack, rule, browser);
            record(EVIDENCE_ANNOTATION, top);
            expect(absenceProblems(rule, browser, top)).toEqual([]);

            test.skip(true, absentReason(attack.absence![browser]!));
        });
    }
});
