/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Run with `node --test apps/web/playwright/artifact-gate/mutations.test.ts`; run-in-docker.sh does before the
// gate. ARTIFACT_GATE_MUTATE_ALL=1 mutates every test of the report, not one of each kind (slower).

import assert from "node:assert/strict";
import { test } from "node:test";

import { gateCases, installedPlaywrightVersion } from "./expected.ts";
import { realReport } from "./fixture.ts";
import { generateMutations } from "./mutations.ts";
import { judge } from "./verdicts.ts";

const cases = gateCases();
const options = { playwrightVersion: installedPlaywrightVersion() };
const report = realReport();

/**
 * The only mutations that may leave the report green: deleting a field that Playwright's format has as
 * optional, each with the reason it does not bear on the verdict. None, so far: the optional fields of the
 * format (a suite's `suites`, an annotation's `location`, a result's `error`, `errorLocation`, `steps` and
 * `shardIndex`) are either required where the gate's run writes them, or absent from a green report.
 */
const OPTIONAL_DELETIONS: readonly { name: RegExp; reason: string }[] = [];

void test("the real report is green", () => {
    const judgement = judge(report, cases, options);

    assert.deepEqual(judgement.problems, []);
    assert.equal(judgement.green, true);
});

void test("no mutation of the real report is green", (t) => {
    const mutations = generateMutations(report, cases, { all: process.env.ARTIFACT_GATE_MUTATE_ALL === "1" });
    const allowed: string[] = [];
    const green: string[] = [];
    for (const mutation of mutations) {
        if (!judge(mutation.apply(), cases, options).green) continue;
        const optional = OPTIONAL_DELETIONS.find(({ name }) => mutation.kind === "delete" && name.test(mutation.name));
        (optional ? allowed : green).push(mutation.name);
    }

    t.diagnostic(`${mutations.length} mutations, ${allowed.length} allowed to stay green`);
    assert.deepEqual(green, []);
});

void test("the mutations cover every kind, and leave the report as it was", () => {
    const before = JSON.stringify(report);
    const mutations = generateMutations(report, cases);
    for (const mutation of mutations) mutation.apply();

    const kinds = new Set(mutations.map((mutation) => mutation.kind));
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
    ]) {
        assert.ok(kinds.has(kind), kind);
    }
    // Inside the evidence, down to its diagnosis and actions.
    for (const name of [
        /description\(json\)\.diagnosis\.kind: delete$/,
        /description\(json\)\.actions: unknown key$|description\(json\)\.actions: append null$/,
        /description\(json\)\.arrival: delete$/,
        /^config\.version: delete$/,
        /^config\.projects: append null$/,
    ]) {
        assert.ok(
            mutations.some((mutation) => name.test(mutation.name)),
            String(name),
        );
    }
    assert.equal(JSON.stringify(report), before);
});
