/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import fs from "node:fs";
import zlib from "node:zlib";

/**
 * The JSON reports of real, green runs of the gate (`run-in-docker.sh`), compressed, for the verdict's tests. They
 * have to match the cases in `attacks.ts` and the records the spec writes: when either changes, run the gate twice
 * and replace them with the new reports.
 */
export const FIXTURES = ["report.json.gz", "report-2.json.gz"] as const;

export function realReports(): Record<string, unknown>[] {
    return FIXTURES.map((name) => {
        const file = new URL(`./fixtures/${name}`, import.meta.url);
        return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8")) as Record<string, unknown>;
    });
}
