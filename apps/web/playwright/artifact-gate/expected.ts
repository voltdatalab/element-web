/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createRequire } from "node:module";

import { ALL_ATTACKS, FUNCTIONAL_CASES, type Signal } from "./attacks.ts";
import type { ExpectedCase } from "./verdicts.ts";

/** The signals a bait records with a time, so that a control can say when they arrived; see `signals.ts`. */
const TIMED_SIGNALS: readonly Signal[] = ["http", "dns", "stun"];

/** What the gate expects of each case, from the cases themselves and never from a report. */
export function gateCases(): ExpectedCase[] {
    return [
        ...ALL_ATTACKS.map((attack) => {
            // The spec clicks first, then presses.
            const actions = [...(attack.clicks ?? []), ...(attack.presses ?? [])];
            return {
                id: attack.id,
                actions,
                scriptMadeTargets: attack.scriptMadeTargets,
                arrival: actions.length > 0 && TIMED_SIGNALS.includes(attack.signal),
                absence: attack.absence,
            };
        }),
        ...FUNCTIONAL_CASES.map((functional) => ({
            id: functional.id,
            functional: true,
            heartbeats: "heartbeats" in functional && functional.heartbeats,
        })),
    ];
}

/** The version of Playwright installed for the gate, which must be the one that wrote its report. */
export function installedPlaywrightVersion(): string {
    const require = createRequire(import.meta.url);
    return (require("@playwright/test/package.json") as { version: string }).version;
}
