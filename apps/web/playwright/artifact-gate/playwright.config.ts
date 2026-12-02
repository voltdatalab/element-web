/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { randomUUID } from "node:crypto";

import { defineConfig, devices } from "@playwright/test";

import { APP_PORT } from "./baits";
import { DEVICES, FIREFOX_USER_PREFS, SPEC_FILE, TEST_TIMEOUT } from "./gateConfig";

/**
 * The agent artifact security gate. Runs against `apps/web/webapp`, so build first; `run-in-docker.sh`
 * builds, runs this in the Playwright image with a DNS bait as the resolver, and prints the summary.
 */
const outputDir = process.env.ARTIFACT_GATE_OUTPUT ?? "/tmp/artifact-gate";

// One id per run, which the report's metadata carries and every test records: the verdict refuses a report whose
// tests do not all come from the run it describes. `run-in-docker.sh` makes it; the workers inherit it.
process.env.ARTIFACT_GATE_RUN_ID ??= randomUUID();

export default defineConfig({
    testDir: ".",
    testMatch: SPEC_FILE,
    globalSetup: "./global-setup.ts",
    // The baits are shared, so one artifact at a time: a record is attributed to whichever case is running.
    workers: 1,
    fullyParallel: false,
    metadata: { runId: process.env.ARTIFACT_GATE_RUN_ID },
    // One attempt per test, and a test that passes only on another attempt fails the run: the verdict refuses
    // a report with retries or flaky tests (see `reportSchema.ts`).
    retries: 0,
    failOnFlakyTests: true,
    timeout: TEST_TIMEOUT,
    outputDir: `${outputDir}/results`,
    reporter: [["list"], ["json", { outputFile: `${outputDir}/report.json` }]],
    use: { baseURL: `http://127.0.0.1:${APP_PORT}` },
    projects: [
        // Chrome itself, not the headless shell: the shell lacks the site isolation that keeps a looping
        // artifact off the app's process, so it would not show what users get. The spec also gives it a regular
        // profile with network prediction on, as users have it (see `artifact-gate.spec.ts`).
        { name: "chromium", use: { ...devices[DEVICES.chromium], channel: "chromium" } },
        {
            name: "firefox",
            use: {
                ...devices[DEVICES.firefox],
                launchOptions: { firefoxUserPrefs: { ...FIREFOX_USER_PREFS } },
            },
        },
        { name: "webkit", use: { ...devices[DEVICES.webkit] } },
    ],
});
