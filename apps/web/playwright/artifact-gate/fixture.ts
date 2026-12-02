/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import fs from "node:fs";
import zlib from "node:zlib";

/**
 * The JSON report of a real, green run of the gate (`run-in-docker.sh`), compressed, for the verdict's tests. It
 * has to match the cases in `attacks.ts`: when they change, run the gate and replace it with the new report.
 */
export function realReport(): Record<string, unknown> {
    const file = new URL("./fixtures/report.json.gz", import.meta.url);
    return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8")) as Record<string, unknown>;
}
