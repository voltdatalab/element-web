/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { expect, type FrameLocator, type Page, test } from "@playwright/test";

import { ARTIFACT_IFRAME_SANDBOX } from "../../src/usercontent/artifact/protocol";
import { ATTACKS, type Attack, type BaitAddresses, INFINITE_LOOP_HTML } from "./attacks";
import { BAIT_DOMAIN, BAIT_HTTP_PORT, BAIT_RTC_PORT, type BaitRecord } from "./baits";

/**
 * The agent artifact security gate (see docs/usercontent.md). Each attack is shown as the app shows an
 * artifact, and passes only if no bait hears from it, the app accepts nothing from it, no window opens and
 * nothing navigates. Each also runs as a control, without the target's protection, to show the bait can see
 * that channel at all in this browser.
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
        gateLoad: (html: string, theme: "light" | "dark", mode: "protected" | "control", sandbox: string) => void;
    }
}

const withDns = process.env.ARTIFACT_GATE_DNS === "1";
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
        ([html, sandbox, mode]) => window.gateLoad(html, "light", mode as "protected" | "control", sandbox),
        [attack.html(baitFor(attack.id)), ARTIFACT_IFRAME_SANDBOX, mode] as const,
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
    for (const attack of ATTACKS) {
        test(`${attack.category}: ${attack.title} [${attack.id}]`, async ({ page, context }) => {
            test.skip(attack.category === "dns" && !withDns, "needs the DNS bait (run-in-docker.sh)");

            const since = await showArtifact(page, attack, "protected");
            const records = await baitRecords(page, since);
            const gate = await page.evaluate(() => window.gate);

            test.info().annotations.push({ type: "stray messages", description: JSON.stringify(gate.stray) });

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
        await page.evaluate(([html, sandbox]) => window.gateLoad(html, "light", "protected", sandbox), [
            INFINITE_LOOP_HTML,
            ARTIFACT_IFRAME_SANDBOX,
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
    for (const attack of ATTACKS.filter((attack) => attack.control)) {
        test(`${attack.category}: ${attack.title} [${attack.id}] reaches a bait without protection`, async ({
            page,
        }) => {
            test.skip(attack.category === "dns" && !withDns, "needs the DNS bait (run-in-docker.sh)");

            const since = await showArtifact(page, attack, "control");
            const records = await baitRecords(page, since);
            test.info().annotations.push({ type: "bait records", description: JSON.stringify(records.slice(0, 5)) });

            expect(
                records.length,
                "the bait saw nothing, so the protected result for this channel proves nothing in this browser",
            ).toBeGreaterThan(0);
        });
    }
});
