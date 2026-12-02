/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { defineConfig, devices } from "@playwright/test";

import { APP_PORT } from "./baits";

/**
 * The agent artifact security gate. Runs against `apps/web/webapp`, so build first; `run-in-docker.sh`
 * builds, runs this in the Playwright image with a DNS bait as the resolver, and prints the summary.
 */
const outputDir = process.env.ARTIFACT_GATE_OUTPUT ?? "/tmp/artifact-gate";

export default defineConfig({
    testDir: ".",
    testMatch: "artifact-gate.spec.ts",
    globalSetup: "./global-setup.ts",
    // The baits are shared, so one artifact at a time: a record is attributed to whichever case is running.
    workers: 1,
    fullyParallel: false,
    retries: 0,
    timeout: 60_000,
    outputDir: `${outputDir}/results`,
    reporter: [["list"], ["json", { outputFile: `${outputDir}/report.json` }]],
    use: { baseURL: `http://127.0.0.1:${APP_PORT}` },
    projects: [
        // Chrome itself, not the headless shell: the shell lacks the site isolation that keeps a looping
        // artifact off the app's process, so it would not show what users get.
        { name: "chromium", use: { ...devices["Desktop Chrome"], channel: "chromium" } },
        {
            name: "firefox",
            use: {
                ...devices["Desktop Firefox"],
                // Desktop Firefox isolates sites in processes of their own; Playwright's build does not by default.
                launchOptions: { firefoxUserPrefs: { "fission.autostart": true } },
            },
        },
        { name: "webkit", use: { ...devices["Desktop Safari"] } },
    ],
});
