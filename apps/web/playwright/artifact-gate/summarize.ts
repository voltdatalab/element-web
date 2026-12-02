/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import fs from "node:fs";
import path from "node:path";

import { ALL_ATTACKS, FUNCTIONAL_CASES } from "./attacks.ts";
import { BROWSERS, type ExpectedCase, judge, type Report, type Verdict } from "./verdicts.ts";

/**
 * Prints the gate's verdict for a JSON report, as a Markdown table, and writes it to `gate.md` next to the
 * report. The matrix comes from the cases themselves, never from the report; see `verdicts.ts`. Exits non-zero
 * unless the gate is green.
 */

const LABELS: Record<Verdict, string> = {
    passed: "aprovado",
    failed: "**FALHOU**",
    justified: "inconclusivo, justificado",
    unjustified: "**INCONCLUSIVO, SEM JUSTIFICATIVA**",
    missing: "**SEM RESULTADO**",
};

const expected: ExpectedCase[] = [
    ...ALL_ATTACKS.map((attack) => ({
        id: attack.id,
        // The spec clicks first, then presses.
        actions: [...(attack.clicks ?? []), ...(attack.presses ?? [])],
        absence: attack.absence,
    })),
    ...FUNCTIONAL_CASES.map(({ id }) => ({ id, functional: true })),
];

const reportPath = process.argv[2];
const judgement = judge(JSON.parse(fs.readFileSync(reportPath, "utf8")) as Report, expected);

const arrivals: string[] = [];
const ARRIVALS: Record<string, string> = {
    "arrival before-pointer": "antes do primeiro evento de ponteiro",
    "arrival after-pointer": "depois do primeiro evento de ponteiro",
};
const lines = [`| Caso | ${BROWSERS.join(" | ")} |`, `| --- | ${BROWSERS.map(() => "---").join(" | ")} |`];
const details: string[] = [];
for (const { id } of expected) {
    const row = judgement.cells.get(id)!;
    const title = (judgement.titles.get(id) ?? id).replace(/\|/g, "\\|");
    lines.push(`| ${title} | ${BROWSERS.map((browser) => LABELS[row.get(browser)!.verdict]).join(" | ")} |`);
    for (const browser of BROWSERS) {
        const cell = row.get(browser)!;
        if (cell.verdict === "passed" && ARRIVALS[cell.detail]) {
            arrivals.push(`- \`${id}\` em ${browser}: ${ARRIVALS[cell.detail]}`);
        }
        if (cell.verdict !== "passed") {
            details.push(
                `- \`${id}\` em ${browser} (${LABELS[cell.verdict]}): ${cell.detail.replace(/\s+/g, " ").slice(0, 500)}`,
            );
        }
    }
}

const { counts } = judgement;
const summary = [
    `**Portão: ${judgement.green ? "VERDE" : "NÃO VERDE"}.** Aprovados: ${counts.passed}; falharam: ${counts.failed}; ` +
        `inconclusivos justificados: ${counts.justified}; inconclusivos sem justificativa: ${counts.unjustified}; ` +
        `sem resultado: ${counts.missing}. No WebKit, onde artefatos não abrem, só os protegidos contam.`,
    "",
    ...(judgement.problems.length
        ? ["**Relatório recusado:**", "", ...judgement.problems.map((problem) => `- ${problem}`), ""]
        : []),
    ...lines,
    "",
    "Detalhes:",
    "",
    ...details,
    "",
    "Ordem de chegada do sinal do controle (no canal que ele exige) em relação ao primeiro evento de ponteiro, nos " +
        "casos com gesto. É ordem, não causa: uma consulta iniciada no carregamento pode chegar depois do ponteiro.",
    "",
    ...arrivals,
    "",
].join("\n");

fs.writeFileSync(path.join(path.dirname(reportPath), "gate.md"), summary);
console.log(summary);
process.exitCode = judgement.green ? 0 : 1;
