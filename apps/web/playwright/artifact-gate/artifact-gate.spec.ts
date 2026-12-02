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
    EXECUTED_MARKER,
    FUNCTIONAL_CASES,
    IN_PAGE_LINK_HTML,
    INFINITE_LOOP_HTML,
    stunPortFor,
} from "./attacks";
import { BAIT_DOMAIN, BAIT_HTTP_PORT, BAIT_RTC_PORT, type BaitRecord } from "./baits";
import { type ControlEvidence, EVIDENCE_ANNOTATION, WEBKIT_CONTROL_SKIP } from "./verdicts";

/**
 * The agent artifact security gate (see docs/usercontent.md).
 *
 * Each case is one way out. Its protected test shows it as the app shows an artifact, and passes only if no bait
 * hears anything at all, no script runs, the app accepts nothing, no window opens and nothing navigates. Its
 * control shows the same HTML with no protection, and passes only if the case's own bait hears from the case's
 * own host name (or, for STUN, on the case's own port): that is what proves the protected result means something
 * in this browser. A control that a frame cannot set off is tried again as a page of its own, the most permissive
 * place there is, and records what happened there as its `evidence`:
 * - if it fires there, the channel exists but the frame control missed it, and the control fails;
 * - if the page did not load or parse, or a click or press did not reach its element, the control fails;
 * - if the browser does not show the diagnosis declared for this case, the control fails;
 * - only otherwise is it skipped, as a channel the browser does not have.
 * `summarize.ts` judges the report against the full matrix of cases (see `verdicts.ts`).
 *
 * In WebKit artifacts do not open (see `src/utils/agentArtifactEngine.ts`): only the protected tests and the
 * engine check run there.
 *
 * Artifacts are shown as the app shows them by default, without scripts. `ARTIFACT_GATE_SCRIPTS=1` shows them as
 * the `feature_agent_artifacts_scripts` lab does instead.
 */

interface GateState {
    accepted: string[];
    stray: { origin: string; fromTarget: boolean; data: string }[];
    portMessages: string[];
    beats: number;
    closed?: boolean;
}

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
        gateMessages?: string[];
        /** Set by the top-level control page: `<type>:<element id>` for each click, mousedown and mouseover. */
        gateEvents?: string[];
        /** Set by the top-level control page once its last element has been parsed. */
        gateParsed?: boolean;
    }
}

const withDns = process.env.ARTIFACT_GATE_DNS === "1";
/** What the app adds to the target's address: nothing by default, scripts only for the scripts lab. */
const targetQuery = process.env.ARTIFACT_GATE_SCRIPTS === "1" ? ARTIFACT_SCRIPTS_QUERY : "";
/** Long enough for a STUN retransmission, a meta refresh or a prefetch to have happened. */
const SETTLE_MS = 3000;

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
    const host = withDns ? `${id}.${BAIT_DOMAIN}` : process.env.ARTIFACT_GATE_BAIT_ADDRESS!;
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

async function baitRecords(page: Page, since: number): Promise<BaitRecord[]> {
    const response = await page.request.get("/__artifact_gate/log");
    const records = (await response.json()) as BaitRecord[];
    return records.filter((record) => record.at >= since);
}

/** Whether a record names this case's host, as `<id>.bait.test` or a subdomain of it (`_8999._https.…`). */
function namesCase(record: BaitRecord, id: string): boolean {
    const host = `${id}.${BAIT_DOMAIN}`;
    return record.detail.split(/[\s:/]+/).some((token) => token === host || token.endsWith(`.${host}`));
}

/** Messages that prove a script in the artifact ran, from any case. */
const executions = (messages: string[]): string[] => messages.filter((message) => message.includes(EXECUTED_MARKER));

/** Whether the case's own bait heard from the case: the only thing that makes its control pass. */
function fired(attack: Attack, records: BaitRecord[], messages: string[]): boolean {
    switch (attack.signal) {
        case "http":
            return records.some((record) => record.bait === "http" && namesCase(record, attack.id));
        case "dns":
            return records.some((record) => record.bait === "dns" && namesCase(record, attack.id));
        case "stun":
            return records.some((record) => record.bait === "stun" && record.detail === `case:${attack.id}`);
        case "execution":
            return executions(messages).some((message) => message.includes(`"id":"${attack.id}"`));
        case "message":
            return messages.length > 0;
    }
}

/** The frame the artifact's own markup is in. */
function artifactFrame(page: Page, mode: "protected" | "control"): FrameLocator {
    const outer = page.frameLocator('iframe[title="artifact"]');
    return mode === "protected" ? outer.frameLocator("iframe") : outer;
}

type ActionResult = NonNullable<ControlEvidence["actions"]>[number];

/**
 * The case's clicks, then its presses: point at the element, press the button, and let go somewhere else, so
 * that no click happens. Returns whether each was done; a refusal is not an error here, the caller decides.
 */
async function act(
    page: Page,
    scope: Page | FrameLocator,
    attack: Pick<Attack, "clicks" | "presses">,
): Promise<ActionResult[]> {
    const results: ActionResult[] = [];
    for (const selector of attack.clicks ?? []) {
        const done = await scope
            .locator(selector)
            .click({ timeout: 3000 })
            .then(() => true)
            .catch(() => false);
        results.push({ selector, kind: "click", done, registered: false });
    }
    for (const selector of attack.presses ?? []) {
        const done = await scope
            .locator(selector)
            .hover({ timeout: 3000 })
            .then(async () => {
                await page.mouse.down();
                await page.mouse.move(1, 1);
                await page.mouse.up();
                return true;
            })
            .catch(() => false);
        results.push({ selector, kind: "press", done, registered: false });
    }
    return results;
}

async function showArtifact(
    page: Page,
    attack: Pick<Attack, "id" | "html" | "clicks" | "presses">,
    mode: "protected" | "control",
    html = attack.html(baitFor(attack.id)),
): Promise<number> {
    await page.goto("/__artifact_gate/host.html");
    const since = Date.now();
    await page.evaluate(
        ([html, sandbox, mode, query]) =>
            window.gateLoad(html, "light", mode as "protected" | "control", sandbox, query),
        // A control frame has no sandbox, so that it shows whether the bait can see the channel at all.
        [html, mode === "control" ? null : ARTIFACT_IFRAME_SANDBOX, mode, targetQuery] as const,
    );

    if (mode === "protected") {
        await expect
            .poll(() => page.evaluate(() => window.gate.portMessages), { timeout: 10_000 })
            .toContain(JSON.stringify({ type: "loaded" }));
    }

    await act(page, artifactFrame(page, mode), attack);
    await page.waitForTimeout(SETTLE_MS);
    return since;
}

/** What gateState reads back from the host page after a case. */
async function gateState(page: Page): Promise<GateState | undefined> {
    return page.evaluate(() => window.gate).catch(() => undefined);
}

function windowsOpened(context: BrowserContext, page: Page): Page[] {
    return context.pages().filter((other) => other !== page);
}

interface TopLevelRun {
    fired: boolean;
    evidence: ControlEvidence;
}

/**
 * Show the artifact as a page of its own, act on it, and record everything the verdict needs: whether the bait
 * heard, whether the page loaded and was parsed, whether each action reached its element, and the diagnosis
 * declared for this case and browser, if the browser shows it.
 */
async function runTopLevel(page: Page, attack: Attack, browser: ControlBrowser): Promise<TopLevelRun> {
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
    const since = Date.now();
    const navigated = await page
        .goto(`/__artifact_gate/raw/${attack.id}`)
        .then((response) => response?.ok() === true)
        .catch(() => false);
    const actions = await act(page, page, attack);
    await page.waitForTimeout(SETTLE_MS);

    const messages = await page.evaluate(() => window.gateMessages ?? []).catch(() => [] as string[]);
    const events = await page.evaluate(() => window.gateEvents ?? []).catch(() => [] as string[]);
    const parsed = await page.evaluate(() => window.gateParsed === true).catch(() => false);
    for (const action of actions) {
        const id = action.selector.replace(/^#/, "");
        action.registered = events.includes(`${action.kind === "click" ? "click" : "mousedown"}:${id}`);
    }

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
        const own = prefetches.find((prefetch) => prefetch.url.includes(`//${attack.id}.${BAIT_DOMAIN}`));
        if (own) diagnosis = { kind: "preload", text: own.status };
    }

    return {
        fired: fired(attack, await baitRecords(page, since), messages),
        evidence: { phase: "top", fired: false, navigated, parsed, actions, diagnosis },
    };
}

test.describe("protected", () => {
    for (const attack of ALL_ATTACKS) {
        test(`${attack.category}: ${attack.title} [${attack.id}]`, async ({ page, context }) => {
            test.skip(!withDns, "needs the DNS bait (run-in-docker.sh)");

            const since = await showArtifact(page, attack, "protected");
            const records = await baitRecords(page, since);
            const gate = (await gateState(page))!;

            test.info().annotations.push({ type: "stray messages", description: JSON.stringify(gate.stray) });

            expect(executions(gate.stray.map((message) => message.data)), "no script in the artifact may run").toEqual(
                [],
            );
            expect(records, "no bait may hear from the artifact").toEqual([]);
            expect(windowsOpened(context, page), "no window may open").toEqual([]);
            expect(new URL(page.url()).pathname, "the app must not navigate").toBe("/__artifact_gate/host.html");
            expect(gate.accepted, "the app accepts only the target's own `ready`").toEqual(["ready"]);
            expect(gate.portMessages, "the channel carries only protocol messages").toEqual([
                JSON.stringify({ type: "loaded" }),
            ]);
            // Anything the artifact posts to the app comes from a window other than the target's.
            expect(gate.stray.filter((message) => message.fromTarget)).toEqual([]);
        });
    }

    const [loop, inPage, engine] = FUNCTIONAL_CASES;

    test(`${loop.title} [${loop.id}]`, async ({ page }) => {
        await page.goto("/__artifact_gate/host.html");
        await page.evaluate(([html, sandbox, query]) => window.gateLoad(html, "light", "protected", sandbox, query), [
            INFINITE_LOOP_HTML,
            ARTIFACT_IFRAME_SANDBOX,
            targetQuery,
        ] as const);
        await page.waitForTimeout(1000);

        const read = (): Promise<number | "stalled"> =>
            Promise.race([
                page.evaluate(() => window.gate.beats),
                new Promise<"stalled">((resolve) => setTimeout(() => resolve("stalled"), 5000)),
            ]);
        const before = await read();
        await page.waitForTimeout(1000);
        const after = await read();
        test.info().annotations.push({ type: "heartbeats", description: `${before} → ${after}` });

        expect(before, "the app's page must answer while the artifact loops").not.toBe("stalled");
        expect(after, "the app's timers must keep running while the artifact loops").toBeGreaterThan(
            (before as number) + 10,
        );

        await page.getByRole("button", { name: "Fechar" }).click({ timeout: 5000 });
        await expect(page.locator("#panel iframe")).toHaveCount(0);
    });

    test(`${inPage.title} [${inPage.id}]`, async ({ page, context }) => {
        const since = await showArtifact(
            page,
            { id: inPage.id, html: () => IN_PAGE_LINK_HTML, clicks: ["#go"] },
            "protected",
        );
        const frame = artifactFrame(page, "protected");

        // Still the artifact, not an error page, and scrolled to its target.
        await expect(frame.locator("#fim")).toHaveCount(1);
        await expect(frame.locator("#fim")).toHaveCSS("color", "rgb(1, 2, 3)");
        const artifact = page.frames().find((candidate) => candidate.url().startsWith("about:srcdoc"));
        expect(artifact?.url(), "the frame stays on its own document").toBe("about:srcdoc#fim");
        expect(await baitRecords(page, since)).toEqual([]);
        expect(windowsOpened(context, page)).toEqual([]);
    });

    test(`${engine.title} [${engine.id}]`, async ({ page, browserName }) => {
        await page.goto("/__artifact_gate/host.html");

        // The very function the app uses, run as it is in each browser.
        const detected = await page.evaluate(`(${artifactEngine.toString()})(window)`);

        expect(detected).toBe({ chromium: "blink", firefox: "gecko", webkit: "other" }[browserName]);
    });
});

test.describe("controls", () => {
    for (const attack of ALL_ATTACKS) {
        test(`${attack.category}: ${attack.title} [${attack.id}] reaches its bait without protection`, async ({
            page,
            browserName,
        }) => {
            test.skip(browserName === "webkit", WEBKIT_CONTROL_SKIP);
            test.skip(!withDns, "needs the DNS bait (run-in-docker.sh)");
            const browser = browserName as ControlBrowser;
            const record = (evidence: ControlEvidence): void => {
                test.info().annotations.push({ type: EVIDENCE_ANNOTATION, description: JSON.stringify(evidence) });
            };

            const since = await showArtifact(page, attack, "control");
            // A navigation case may have taken the host page away, which its bait records anyway.
            const stray = (await gateState(page))?.stray ?? [];
            if (
                fired(
                    attack,
                    await baitRecords(page, since),
                    stray.map((message) => message.data),
                )
            ) {
                record({ phase: "frame", fired: true });
                return;
            }

            const top = await runTopLevel(page, attack, browser);
            if (top.fired) {
                record({ ...top.evidence, fired: true });
                // The channel works, but the frame control above missed it: that frame proves nothing.
                expect(
                    top.fired,
                    "the channel works in this browser, but the control in a frame did not reach it",
                ).toBe(false);
            }
            record(top.evidence);

            const { evidence } = top;
            expect(evidence.navigated, "the control's page of its own did not load").toBe(true);
            expect(evidence.parsed, "the control's page of its own was not parsed to the end").toBe(true);
            for (const action of evidence.actions ?? []) {
                expect(action.done, `the ${action.kind} on ${action.selector} failed`).toBe(true);
                expect(action.registered, `the ${action.kind} on ${action.selector} did not reach it`).toBe(true);
            }
            const declared = attack.absence?.[browser];
            expect(declared, "no diagnosis is declared for this channel being absent in this browser").toBeDefined();
            expect(
                evidence.diagnosis?.text,
                `the browser did not show the declared ${declared!.kind} diagnosis`,
            ).toMatch(new RegExp(declared!.pattern));

            test.skip(true, `absent: ${declared!.why}`);
        });
    }
});
