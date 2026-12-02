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
        // artifact off the app's process, so it would not show what users get. The spec also gives it a regular
        // profile with network prediction on, as users have it (see `artifact-gate.spec.ts`).
        { name: "chromium", use: { ...devices["Desktop Chrome"], channel: "chromium" } },
        {
            name: "firefox",
            use: {
                ...devices["Desktop Firefox"],
                launchOptions: {
                    firefoxUserPrefs: {
                        // Desktop Firefox isolates sites in processes of their own; Playwright's build does not
                        // by default.
                        "fission.autostart": true,
                        // Firefox's own default (157); Playwright turns speculative connections (preconnect) off.
                        "network.http.speculative-parallel-limit": 20,
                        // Off by default in Firefox. On here, so that `<a ping>` is a channel the gate can see:
                        // the protected run then has to hold with pings on, which is stricter.
                        "browser.send_pings": true,
                    },
                },
            },
        },
        { name: "webkit", use: { ...devices["Desktop Safari"] } },
    ],
});
