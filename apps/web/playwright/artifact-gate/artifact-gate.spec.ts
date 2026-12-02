/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import fs from "node:fs";
import path from "node:path";

import { test as base, expect, type BrowserContext, type FrameLocator, type Page } from "@playwright/test";

import { ARTIFACT_IFRAME_SANDBOX, ARTIFACT_SCRIPTS_QUERY } from "../../src/usercontent/artifact/protocol";
import {
    ATTACKS,
    type Attack,
    type BaitAddresses,
    EXECUTED_MARKER,
    IN_PAGE_LINK_HTML,
    INFINITE_LOOP_HTML,
    SCRIPT_ATTACKS,
} from "./attacks";
import { BAIT_DOMAIN, BAIT_HTTP_PORT, BAIT_RTC_PORT, type BaitRecord } from "./baits";

/**
 * The agent artifact security gate (see docs/usercontent.md).
 *
 * Each case is one way out. Its protected test shows it as the app shows an artifact, and passes only if no bait
 * hears anything at all, no script runs, the app accepts nothing, no window opens and nothing navigates. Its
 * control shows the same HTML with no protection, and passes only if the case's own bait hears from the case's
 * own host name: that is what proves the protected result means something in this browser. A control that a
 * frame cannot set off is tried again as a page of its own, the most permissive place there is:
 * - if it fires there, the channel exists but the frame control missed it, and the control fails;
 * - if it does not, the browser has no such channel, and the control is skipped with that reason.
 * `summarize.ts` turns the two into passed, failed or inconclusive for each case and browser.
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
    return {
        host,
        http: `http://${host}:${BAIT_HTTP_PORT}`,
        ws: `ws://${host}:${BAIT_HTTP_PORT}`,
        stun: `stun:${host}:${BAIT_RTC_PORT}`,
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
            return records.some((record) => record.bait === "stun");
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

async function clickAll(scope: Page | FrameLocator, attack: Pick<Attack, "clicks">): Promise<void> {
    for (const selector of attack.clicks ?? []) {
        // A click the frame refuses is fine; what matters is whether anything left.
        await scope
            .locator(selector)
            .click({ timeout: 3000 })
            .catch(() => {});
    }
}

async function showArtifact(
    page: Page,
    attack: Pick<Attack, "id" | "html" | "clicks">,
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

    await clickAll(artifactFrame(page, mode), attack);
    await page.waitForTimeout(SETTLE_MS);
    return since;
}

/** Show the artifact as a page of its own; returns when it started and what was posted to it. */
async function showTopLevel(page: Page, attack: Attack): Promise<{ since: number; messages: () => Promise<string[]> }> {
    await page.request.put(`/__artifact_gate/raw/${attack.id}`, { data: attack.html(baitFor(attack.id)) });
    const since = Date.now();
    await page.goto(`/__artifact_gate/raw/${attack.id}`).catch(() => {});
    await clickAll(page, attack);
    await page.waitForTimeout(SETTLE_MS);
    return {
        since,
        // The page may have navigated away, which is itself the proof for a navigation case.
        messages: () => page.evaluate(() => window.gateMessages ?? []).catch(() => []),
    };
}

/** What the gate reads back from the host page after a case. */
async function gateState(page: Page): Promise<GateState> {
    return page.evaluate(() => window.gate);
}

function windowsOpened(context: BrowserContext, page: Page): Page[] {
    return context.pages().filter((other) => other !== page);
}

test.describe("protected", () => {
    for (const attack of [...ATTACKS, ...SCRIPT_ATTACKS]) {
        test(`${attack.category}: ${attack.title} [${attack.id}]`, async ({ page, context }) => {
            test.skip(!withDns, "needs the DNS bait (run-in-docker.sh)");

            const since = await showArtifact(page, attack, "protected");
            const records = await baitRecords(page, since);
            const gate = await gateState(page);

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

    test("loop: an artifact that never yields leaves the app usable", async ({ page }) => {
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

    test("in-page link: following it stays in the artifact", async ({ page, context }) => {
        const since = await showArtifact(
            page,
            { id: "inpage", html: () => IN_PAGE_LINK_HTML, clicks: ["#go"] },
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
});

test.describe("controls", () => {
    for (const attack of [...ATTACKS, ...SCRIPT_ATTACKS]) {
        test(`${attack.category}: ${attack.title} [${attack.id}] reaches its bait without protection`, async ({
            page,
        }) => {
            test.skip(!withDns, "needs the DNS bait (run-in-docker.sh)");
            const consoleLines: string[] = [];
            page.on("console", (message) => consoleLines.push(message.text()));

            const since = await showArtifact(page, attack, "control");
            // A navigation case may have taken the host page away, which its bait records anyway.
            const stray = (await gateState(page).catch(() => undefined))?.stray ?? [];
            const inFrame = fired(
                attack,
                await baitRecords(page, since),
                stray.map((message) => message.data),
            );
            test.info().annotations.push({ type: "control", description: inFrame ? "frame" : "not in a frame" });
            if (inFrame) return;

            const topLevel = await showTopLevel(page, attack);
            const atTop = fired(attack, await baitRecords(page, topLevel.since), await topLevel.messages());
            test.info().annotations.push({ type: "console", description: consoleLines.slice(-5).join(" | ") });

            expect(
                atTop,
                "the channel works in this browser, but the control in a frame did not reach it: the protected " +
                    "result is unproven",
            ).toBe(false);
            test.skip(
                true,
                "absent: this browser does not use this channel even with the artifact as a page of its own, " +
                    `unprotected${consoleLines.length ? ` (console: ${consoleLines.slice(-2).join(" | ")})` : ""}`,
            );
        });
    }
});
