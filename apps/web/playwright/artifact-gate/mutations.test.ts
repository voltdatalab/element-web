/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Run with `node --test apps/web/playwright/artifact-gate/mutations.test.ts`; run-in-docker.sh does before the
// gate. ARTIFACT_GATE_MUTATE_ALL=1 mutates every test of the reports, not one of each kind (slower).

import assert from "node:assert/strict";
import { test } from "node:test";

import { gateCases, installedPlaywrightVersion } from "./expected.ts";
import { FIXTURES, realReports } from "./fixture.ts";
import { generateMutations, type Mutation } from "./mutations.ts";
import { FREE_FIELDS, generateSemanticMutations } from "./semanticMutations.ts";
import { judge } from "./verdicts.ts";

const cases = gateCases();
const options = { playwrightVersion: installedPlaywrightVersion() };
const reports = realReports();
const all = process.env.ARTIFACT_GATE_MUTATE_ALL === "1";

/**
 * The only mutations that may leave a report green: deleting a field that Playwright's format has as optional,
 * each with the reason it does not bear on the verdict. None: the optional fields of the format (a suite's
 * `suites`, an annotation's `location`, a result's `error`, `errorLocation`, `steps` and `shardIndex`) are either
 * required where the gate's run writes them, or absent from a green report. The semantic mutations have no such
 * list; the fields they leave alone are in `FREE_FIELDS`, and are not mutated at all.
 */
const OPTIONAL_DELETIONS: readonly { name: RegExp; reason: string }[] = [];

/** How many mutations of each kind, and those that left the report green. */
function tally(mutations: readonly Mutation[]): { kinds: Record<string, number>; green: string[] } {
    const kinds: Record<string, number> = {};
    const green: string[] = [];
    for (const mutation of mutations) {
        kinds[mutation.kind] = (kinds[mutation.kind] ?? 0) + 1;
        if (!judge(mutation.apply(), cases, options).green) continue;
        const optional = OPTIONAL_DELETIONS.find(({ name }) => mutation.kind === "delete" && name.test(mutation.name));
        if (!optional) green.push(`${mutation.kind}: ${mutation.name}`);
    }
    return { kinds, green };
}

for (const [index, report] of reports.entries()) {
    const name = FIXTURES[index];

    void test(`${name}: no structural mutation is green`, (t) => {
        const { kinds, green } = tally(generateMutations(report, cases, { all }));
        t.diagnostic(`structural mutations by kind: ${JSON.stringify(kinds)}; green: ${green.length}`);
        assert.deepEqual(green, []);
    });

    void test(`${name}: no semantic mutation is green`, (t) => {
        // The other fixture is of another run, to splice from.
        const other = reports[(index + 1) % reports.length];
        const { kinds, green } = tally(generateSemanticMutations(report, cases, { ...options, all, other }));
        t.diagnostic(`semantic mutations by kind: ${JSON.stringify(kinds)}; green: ${green.length}`);
        assert.deepEqual(green, []);
    });
}

void test("the mutations cover every kind, and leave the report as it was", () => {
    const [report, other] = reports;
    const before = [JSON.stringify(report), JSON.stringify(other)];
    const structural = generateMutations(report, cases);
    const semantic = generateSemanticMutations(report, cases, { ...options, other });
    for (const mutation of [...structural, ...semantic]) mutation.apply();

    const kinds = new Set([...structural, ...semantic].map((mutation) => mutation.kind));
    for (const kind of [
        "delete",
        "retype",
        "null",
        "unknown key",
        "append null",
        "repeat first",
        "delete entry",
        "json retype",
        "json null",
        "not json",
        "incoherent status",
        "swap",
        "exchange",
        "enum",
        "error on pass",
        "gesture",
        "absent target",
        "marker",
        "time",
        "http record",
        "dns name",
        "count",
        "splice",
        "duration",
        "beats",
        "observation",
        "run id",
        "invalid",
        "load",
        "clock",
        "gesture order",
        "collected",
    ]) {
        assert.ok(kinds.has(kind), kind);
    }
    for (const pattern of [
        // Inside the evidence, down to its diagnosis, actions and record.
        /description\(json\)\.diagnosis\.kind: delete$/,
        /description\(json\)\.actions: append null$/,
        /description\(json\)\.actions\[0\]: unknown key$/,
        /description\(json\)\.arrival: delete$/,
        /description\(json\)\.record\.at: time /,
        /^config\.version: delete$/,
        /^config\.projects: append null$/,
        // The reviewer's: a title exchanged with the next case's, a test's projects with another browser's.
        /\.title: exchange with protected\|/,
        /\.projectName: exchange with protected\|fetch\|firefox$/,
        /\.kind: enum "press"$/,
        // Review 7's: a request to another case's host, a hidden target, another run's project, beats bunched.
        /\.record: http record another case's host, this one's in the path$/,
        /annotations\[2\]\.description\(json\)\[0\]\.count: count 1$/,
        /^\(report\): splice the webkit project$/,
        /\.results\[0\]\.duration: duration less than none$/,
        /\.description\(json\): beats bunched$/,
        // Review 8's: a WebSocket that is a plain request, a gesture too close to the end, a date that is none.
        /\.record: http record (no|an) upgrade$/,
        /: observation too short after the last gesture$/,
        /^stats\.startTime: invalid "2026-13-02T21:00:00\.000Z"$/,
        // Review 9's: a record by the baits' clock before their cursor, a record with no time, a gesture's times
        // swapped, a load too late to have looked long enough after it.
        /: clock the baits' ahead of the test's$/,
        /\.record\.at: collected missing$/,
        /: gesture order 0: pointer and end swapped$/,
        /: load too late to look long enough$/,
        /: load by the page's clock, too late to look long enough$/,
    ]) {
        assert.ok(
            [...structural, ...semantic].some((mutation) => pattern.test(mutation.name)),
            String(pattern),
        );
    }
    assert.deepEqual([JSON.stringify(report), JSON.stringify(other)], before);
});

void test("the fields left free are few, and each says why", () => {
    assert.ok(FREE_FIELDS.length <= 4);
    // Outside the attempts, only what a record of the case's own host asked for, never the host or name itself.
    assert.ok(
        FREE_FIELDS.filter((field) => !field.sameCase).every((field) =>
            /results|record\\\.\(path\|type\)\$/.test(String(field.role)),
        ),
    );
    for (const field of FREE_FIELDS) assert.ok(field.reason.length > 20, String(field.role));
});
