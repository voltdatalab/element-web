/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import fs from "node:fs";
import path from "node:path";

/**
 * Turns the gate's JSON report into one verdict per case and browser, as a Markdown table on stdout and in
 * `gate.md` next to the report:
 * - passed: the protected test passed and the case's control reached its bait;
 * - failed: the protected test failed;
 * - inconclusive, justified: the protected test passed, and the browser has no such channel at all (the control
 *   was skipped after not firing even as a page of its own);
 * - inconclusive: the protected test passed, but the control did not reach its bait for another reason.
 * The gate is green only with no failure and no unjustified inconclusive.
 */

interface ReportResult {
    status: string;
    error?: { message?: string };
}
interface ReportTest {
    projectName: string;
    annotations?: { type: string; description?: string }[];
    results: ReportResult[];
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

type Verdict = "passed" | "failed" | "inconclusive-justified" | "inconclusive" | "missing";

const LABELS: Record<Verdict, string> = {
    "passed": "aprovado",
    "failed": "**FALHOU**",
    "inconclusive-justified": "inconclusivo (canal ausente)",
    "inconclusive": "**INCONCLUSIVO**",
    "missing": "—",
};

const BROWSERS = ["chromium", "firefox", "webkit"];
// Playwright colours its messages; the escape sequences are control characters by definition.
// oxlint-disable-next-line eslint/no-control-regex
const stripColour = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");
const firstLine = (text = ""): string =>
    stripColour(text)
        .split("\n")
        .find((line) => line.trim())
        ?.trim() ?? "";

interface Row {
    title: string;
    protectedTests: Map<string, ReportTest>;
    controls: Map<string, ReportTest>;
}

const reportPath = process.argv[2];
const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as { suites: ReportSuite[] };
const rows = new Map<string, Row>();

const visit = (suite: ReportSuite, group: string): void => {
    for (const spec of suite.specs) {
        const id = /\[([a-z0-9]+)\]/.exec(spec.title)?.[1] ?? spec.title;
        const row = rows.get(id) ?? { title: "", protectedTests: new Map(), controls: new Map() };
        for (const test of spec.tests) {
            if (group === "controls") row.controls.set(test.projectName, test);
            else {
                row.title = spec.title;
                row.protectedTests.set(test.projectName, test);
            }
        }
        rows.set(id, row);
    }
    for (const child of suite.suites ?? []) visit(child, child.title || group);
};
for (const suite of report.suites) visit(suite, "");

const status = (test?: ReportTest): string => test?.results.at(-1)?.status ?? "missing";

function verdict(row: Row, browser: string): { verdict: Verdict; reason: string } {
    const protectedTest = row.protectedTests.get(browser);
    if (!protectedTest || status(protectedTest) === "skipped") return { verdict: "missing", reason: "" };
    if (status(protectedTest) !== "passed") {
        return { verdict: "failed", reason: firstLine(protectedTest.results.at(-1)?.error?.message) };
    }

    // The loop and in-page link cases check behaviour, not a channel, and have no control.
    if (row.controls.size === 0) return { verdict: "passed", reason: "" };

    const control = row.controls.get(browser);
    switch (status(control)) {
        case "passed":
            return { verdict: "passed", reason: "" };
        case "skipped": {
            const skip = control?.annotations?.find((annotation) => annotation.type === "skip")?.description;
            return { verdict: "inconclusive-justified", reason: skip ?? "" };
        }
        default:
            return { verdict: "inconclusive", reason: firstLine(control?.results.at(-1)?.error?.message) };
    }
}

const counts: Record<Verdict, number> = {
    "passed": 0,
    "failed": 0,
    "inconclusive-justified": 0,
    "inconclusive": 0,
    "missing": 0,
};
const lines = ["| Caso | " + BROWSERS.join(" | ") + " |", "| --- | " + BROWSERS.map(() => "---").join(" | ") + " |"];
const reasons: string[] = [];

for (const [id, row] of rows) {
    const cells = BROWSERS.map((browser) => {
        const result = verdict(row, browser);
        counts[result.verdict]++;
        if (result.reason && result.verdict !== "passed") {
            const reason = result.reason.replace(/\s+/g, " ").slice(0, 400);
            reasons.push(`- \`${id}\` em ${browser} (${LABELS[result.verdict]}): ${reason}`);
        }
        return LABELS[result.verdict];
    });
    lines.push(`| ${row.title.replace(/\|/g, "\\|")} | ${cells.join(" | ")} |`);
}

const green = counts.failed === 0 && counts.inconclusive === 0 && counts.missing === 0;
const summary = [
    `**Portão: ${green ? "VERDE" : "NÃO VERDE"}.** Aprovados: ${counts.passed}; falharam: ${counts.failed}; ` +
        `inconclusivos com justificativa: ${counts["inconclusive-justified"]}; inconclusivos sem justificativa: ` +
        `${counts.inconclusive}; sem resultado: ${counts.missing}.`,
    "",
    ...lines,
    "",
    "Motivos:",
    "",
    ...reasons,
    "",
].join("\n");

fs.writeFileSync(path.join(path.dirname(reportPath), "gate.md"), summary);
console.log(summary);
process.exitCode = green ? 0 : 1;
