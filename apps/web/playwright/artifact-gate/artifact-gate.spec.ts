/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { expect, type FrameLocator, type Page, test } from "@playwright/test";

import { ARTIFACT_IFRAME_SANDBOX, ARTIFACT_SCRIPTS_QUERY } from "../../src/usercontent/artifact/protocol";
import {
    ATTACKS,
    type Attack,
    type BaitAddresses,
    EXECUTED_MARKER,
    INFINITE_LOOP_HTML,
    SCRIPT_ATTACKS,
} from "./attacks";
import { BAIT_DOMAIN, BAIT_HTTP_PORT, BAIT_RTC_PORT, type BaitRecord } from "./baits";

/**
 * The agent artifact security gate (see docs/usercontent.md). Each attack is shown as the app shows an
 * artifact, and passes only if no bait hears from it, the app accepts nothing from it, no window opens and
 * nothing navigates. Each also runs as a control, in a frame with no sandbox and no policy, to show the bait can
 * see that channel at all in this browser.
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
    }
}

const withDns = process.env.ARTIFACT_GATE_DNS === "1";
/** What the app adds to the target's address: nothing by default, scripts only for the scripts lab. */
const targetQuery = process.env.ARTIFACT_GATE_SCRIPTS === "1" ? ARTIFACT_SCRIPTS_QUERY : "";

/** Messages that prove a script in the artifact ran. */
const executions = (stray: GateState["stray"]): GateState["stray"] =>
    stray.filter((message) => message.data.includes(EXECUTED_MARKER));
/** Long enough for a STUN retransmission, a meta refresh or a prefetch to have happened. */
const SETTLE_MS = 3000;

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

/** The frame the artifact's own markup is in. */
function artifactFrame(page: Page, mode: "protected" | "control"): FrameLocator {
    const outer = page.frameLocator('iframe[title="artifact"]');
    return mode === "protected" ? outer.frameLocator("iframe") : outer;
}

async function showArtifact(
    page: Page,
    attack: Pick<Attack, "html" | "clicks"> & { id: string },
    mode: "protected" | "control",
): Promise<number> {
    await page.goto("/__artifact_gate/host.html");
    const since = Date.now();
    await page.evaluate(
        ([html, sandbox, mode, query]) =>
            window.gateLoad(html, "light", mode as "protected" | "control", sandbox, query),
        // A control frame has no sandbox, so that it shows whether the bait can see the channel at all.
        [
            attack.html(baitFor(attack.id)),
            mode === "control" ? null : ARTIFACT_IFRAME_SANDBOX,
            mode,
            targetQuery,
        ] as const,
    );

    if (mode === "protected") {
        await expect
            .poll(() => page.evaluate(() => window.gate.portMessages), { timeout: 10_000 })
            .toContain(JSON.stringify({ type: "loaded" }));
    }

    for (const selector of attack.clicks ?? []) {
        // A click the frame refuses is fine; what matters is whether anything left.
        await artifactFrame(page, mode)
            .locator(selector)
            .click({ timeout: 3000 })
            .catch(() => {});
    }

    await page.waitForTimeout(SETTLE_MS);
    return since;
}

test.describe("protected", () => {
    for (const attack of [...ATTACKS, ...SCRIPT_ATTACKS]) {
        test(`${attack.category}: ${attack.title} [${attack.id}]`, async ({ page, context }) => {
            test.skip(attack.category === "dns" && !withDns, "needs the DNS bait (run-in-docker.sh)");

            const since = await showArtifact(page, attack, "protected");
            const records = await baitRecords(page, since);
            const gate = await page.evaluate(() => window.gate);

            test.info().annotations.push({ type: "stray messages", description: JSON.stringify(gate.stray) });

            expect(executions(gate.stray), "no script in the artifact may run").toEqual([]);
            expect(records, "no bait may hear from the artifact").toEqual([]);
            expect(context.pages(), "no window may open").toHaveLength(1);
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
});

test.describe("controls", () => {
    for (const attack of [...ATTACKS, ...SCRIPT_ATTACKS].filter((attack) => attack.control)) {
        test(`${attack.category}: ${attack.title} [${attack.id}] reaches a bait without protection`, async ({
            page,
        }) => {
            test.skip(attack.category === "dns" && !withDns, "needs the DNS bait (run-in-docker.sh)");

            const since = await showArtifact(page, attack, "control");
            const records = await baitRecords(page, since);
            const ran = executions(await page.evaluate(() => window.gate.stray));
            test.info().annotations.push({ type: "bait records", description: JSON.stringify(records.slice(0, 5)) });
            test.info().annotations.push({ type: "executions", description: JSON.stringify(ran) });

            expect(
                records.length + ran.length,
                "the bait saw nothing, so the protected result for this channel proves nothing in this browser",
            ).toBeGreaterThan(0);
        });
    }
});
