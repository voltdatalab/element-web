/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createRequire } from "node:module";

import { CASE_RULES, type CaseRule } from "./rules.ts";

/** What the gate expects of each case, from the cases themselves and never from a report; see `rules.ts`. */
export function gateCases(): readonly CaseRule[] {
    return CASE_RULES;
}

/** The version of Playwright installed for the gate, which must be the one that wrote its report. */
export function installedPlaywrightVersion(): string {
    const require = createRequire(import.meta.url);
    return (require("@playwright/test/package.json") as { version: string }).version;
}
