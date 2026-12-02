/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import fs from "node:fs";

/** Prints the gate's JSON report as one line per case, with the outcome in each browser. */

interface ReportTest {
    projectName: string;
    status: string;
    results: { status: string; error?: { message?: string } }[];
}
interface ReportSpec {
    title: string;
    tests: ReportTest[];
}
interface ReportSuite {
    title: string;
    specs: ReportSpec[];
    suites?: ReportSuite[];
}

const report = JSON.parse(fs.readFileSync(process.argv[2], "utf8")) as { suites: ReportSuite[] };
const browsers = ["chromium", "firefox", "webkit"];
const rows = new Map<string, Map<string, string>>();

const outcome = (test: ReportTest): string => {
    const result = test.results.at(-1);
    if (!result) return "-";
    if (result.status === "passed") return "ok";
    if (result.status === "skipped") return "skip";
    const firstLine = result.error?.message?.split("\n").find((line) => line.trim()) ?? "";
    // Playwright colours its messages; the escape sequences are control characters by definition.
    // oxlint-disable-next-line eslint/no-control-regex
    return `FAIL (${firstLine.replace(/\u001b\[[0-9;]*m/g, "").slice(0, 70)})`;
};

const visit = (suite: ReportSuite, prefix: string): void => {
    for (const spec of suite.specs) {
        const key = `${prefix}${spec.title}`;
        const row = rows.get(key) ?? new Map<string, string>();
        for (const test of spec.tests) row.set(test.projectName, outcome(test));
        rows.set(key, row);
    }
    for (const child of suite.suites ?? []) visit(child, `${prefix}${child.title} › `);
};
for (const suite of report.suites) for (const child of suite.suites ?? []) visit(child, `${child.title} › `);

for (const [title, row] of rows) {
    console.log(`${title}\n    ${browsers.map((browser) => `${browser}: ${row.get(browser) ?? "-"}`).join(" | ")}`);
}
