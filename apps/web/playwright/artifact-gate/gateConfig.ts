/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/**
 * The settings of the gate's Playwright run that its verdict depends on. The configuration uses them, and the
 * verdict refuses a report whose configuration does not show exactly them; see `reportSchema.ts`.
 */

/** Each test's timeout, in milliseconds. */
export const TEST_TIMEOUT = 60_000;

/** The configuration file, from the repository root, as `run-in-docker.sh` passes it. */
export const CONFIG_FILE = "apps/web/playwright/artifact-gate/playwright.config.ts";

/** The spec file, the only one the gate runs. */
export const SPEC_FILE = "artifact-gate.spec.ts";

/** The device each project emulates, from Playwright's own descriptors. */
export const DEVICES = { chromium: "Desktop Chrome", firefox: "Desktop Firefox", webkit: "Desktop Safari" } as const;

/** Firefox as its users have it, where Playwright's build differs in a way the gate depends on. */
export const FIREFOX_USER_PREFS = {
    // Desktop Firefox isolates sites in processes of their own; Playwright's build does not by default.
    "fission.autostart": true,
    // Firefox's own default (157); Playwright turns speculative connections (preconnect) off.
    "network.http.speculative-parallel-limit": 20,
    // Off by default in Firefox. On here, so that `<a ping>` is a channel the gate can see: the protected run then
    // has to hold with pings on, which is stricter.
    "browser.send_pings": true,
} as const;
