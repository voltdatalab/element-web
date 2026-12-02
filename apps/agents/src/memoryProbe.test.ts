/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { sseMessage, type SseBlock } from "./fixtures/anthropic-sse.ts";
import { runMemoryProbe, writeReport } from "./memoryProbe.ts";

const KEY = "element-agents-proxy-key-0123456789abcdef";

interface Body {
    system?: { text: string }[];
    tools?: { name: string }[];
    messages: { role: string; content: unknown }[];
}

/** Tools the request offers: `tools[]`, then the native additions and removals in the transcript. */
function offered(body: Body): Set<string> {
    const names = new Set((body.tools ?? []).map((tool) => tool.name));
    for (const message of body.messages) {
        if (message.role !== "system" || !Array.isArray(message.content)) continue;
        for (const block of message.content as {
            type: string;
            tool?: { name?: string; definition?: { name: string } };
        }[]) {
            if (block.type === "tool_addition" && block.tool?.definition) names.add(block.tool.definition.name);
            if (block.type === "tool_removal" && block.tool?.name) names.delete(block.tool.name);
        }
    }
    return names;
}

function text(content: unknown): string {
    return typeof content === "string" ? content : JSON.stringify(content);
}

/**
 * A stand-in for the lab proxy and the model: it follows the probe's instructions when the tool is offered, answers
 * from the history and the memory block, and reports cache reads while the system prompt is unchanged.
 */
async function fakeModel(t: TestContext, options: { leak?: boolean } = {}): Promise<string> {
    let lastSystem = "";
    const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Body;
            const system = (body.system ?? []).map((part) => part.text).join("\n");
            const usage =
                system === lastSystem ? { cache_read_input_tokens: 900 } : { cache_creation_input_tokens: 900 };
            lastSystem = system;
            const tools = offered(body);
            const last = text(body.messages.findLast((message) => message.role === "user")?.content);
            let blocks: SseBlock[] = [{ type: "text", text: "ok" }];
            const remember = /remember para guardar exatamente: \\"([^"\\]+)\\"/u.exec(last);
            const correct =
                /correct_memory na nota (m\d+) versão (\d+) para que o texto seja exatamente: \\"([^"\\]+)\\"/u.exec(
                    last,
                );
            const name = (tool: string) => (options.leak ? `mcp__${tool}` : tool);
            if (last.includes("tool_result")) blocks = [{ type: "text", text: "feito" }];
            else if (remember && tools.has("remember"))
                blocks = [{ type: "tool_use", id: "toolu_r", name: name("remember"), input: { note: remember[1] } }];
            else if (correct && tools.has("correct_memory"))
                blocks = [
                    {
                        type: "tool_use",
                        id: "toolu_c",
                        name: "correct_memory",
                        input: { id: correct[1], version: Number(correct[2]), note: correct[3] },
                    },
                ];
            else if (last.includes("Quais são os códigos")) {
                const history = JSON.stringify(body.messages);
                const a = /O código A é ([0-9A-F]+)\./u.exec(history)?.[1];
                const b = [...system.matchAll(/código B: ([0-9A-F]+)/gu)].at(-1)?.[1];
                blocks = [{ type: "text", text: `${a} ${b}` }];
            }
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(sseMessage(blocks, blocks[0].type === "tool_use" ? "tool_use" : "end_turn", usage));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function env(url: string): NodeJS.ProcessEnv {
    return {
        ...process.env,
        MEMORY_PROBE: "1",
        PI_PROVIDER: "anthropic",
        PI_ANTHROPIC_AUTH: "proxy",
        ANTHROPIC_PROXY_URL: url,
        ANTHROPIC_PROXY_KEY: KEY,
    };
}

void test("memory probe: runs the nine cases over the service path against a stand-in proxy, reporting no content", async (t) => {
    const url = await fakeModel(t);
    t.mock.property(process, "env", env(url));
    const dir = mkdtempSync(path.join(tmpdir(), "memory-probe-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const report = await runMemoryProbe({ models: ["claude-sonnet-5-5"], stateDir: dir });
    assert.deepEqual(report.errors, []);
    assert.deepEqual(
        report.cases.filter((item) => !item.ok),
        [],
    );
    assert.deepEqual(
        report.cases.map((item) => item.case),
        [
            "1-tool_addition",
            "2-remember",
            "3-correct",
            "4-continuity",
            "5-8kib",
            "6-tool_removal",
            "7-compaction",
            "8-forget",
            "9-cache",
        ],
    );
    const detail = Object.fromEntries(report.cases.map((item) => [item.case, item.detail]));
    // The memory tools are really gone from the payload, with their earlier calls still in the history.
    assert.deepEqual(detail["6-tool_removal"], {
        memoryToolsGone: true,
        machineToolsKept: true,
        rememberInHistory: true,
        correctInHistory: true,
    });
    // The block is back after the compaction, with the memory on again.
    assert.equal(detail["7-compaction"].blockAfterCompaction, true);
    // Both pairs keep their prefix up to the cache point; across the retirement only the block changes.
    assert.equal(detail["9-cache"].pairBeforeStable, true);
    assert.equal(detail["9-cache"].pairAfterStable, true);
    assert.equal(detail["9-cache"].retirementOnlyBlock, true);
    assert.ok(report.requests.every((request) => request.ok && request.messageStop && request.status === 200));
    assert.ok(report.requests.some((request) => request.case === "6-tool_removal"));
    assert.ok(report.requests.some((request) => request.case === "7-compaction"));
    assert.equal(report.ok, true);
    // Only names, numbers and booleans: no codes, notes, prompts or answers.
    assert.ok(!/[0-9A-F]{10}|código|feito|Responda/u.test(JSON.stringify(report)));
});

void test("memory probe: a leaked mcp__ tool name fails the request; without MEMORY_PROBE=1 or the proxy it refuses", async (t) => {
    const url = await fakeModel(t, { leak: true });
    t.mock.property(process, "env", env(url));
    const dir = mkdtempSync(path.join(tmpdir(), "memory-probe-leak-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const report = await runMemoryProbe({ models: ["claude-sonnet-5-5"], stateDir: dir });
    assert.equal(report.ok, false);
    assert.ok(report.requests.some((request) => !request.namesRestored && !request.ok));
    await assert.rejects(runMemoryProbe({ env: { ...env(url), MEMORY_PROBE: "" } }), /memory_probe_not_enabled/u);
    await assert.rejects(
        runMemoryProbe({ env: { ...env(url), PI_ANTHROPIC_AUTH: "api_key" } }),
        /memory_probe_requires_anthropic_proxy/u,
    );
    const run = spawnSync(
        process.execPath,
        [path.join(import.meta.dirname, "memoryProbe.ts"), path.join(dir, "r.json")],
        {
            encoding: "utf8",
            env: { PATH: process.env.PATH },
        },
    );
    assert.equal(run.status, 1);
    assert.equal(run.stderr.trim(), "memory_probe refused memory_probe_not_enabled");
});

void test("memory probe: the report replaces an existing file of another mode with a new 0600 file", (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "memory-probe-report-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "report.json");
    writeFileSync(file, "old", { mode: 0o644 });
    chmodSync(file, 0o644);
    const before = statSync(file).ino;
    writeReport(file, { ok: true, requests: [], cases: [], errors: [] });
    const after = statSync(file);
    assert.equal(after.mode & 0o777, 0o600);
    assert.notEqual(after.ino, before);
    assert.deepEqual(readdirSync(dir), ["report.json"]);
});
