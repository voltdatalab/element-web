/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";

import { applyClaudeCodeIdentity, defaultIdentityRules } from "./claudeCodeIdentity.ts";
import { restoreEventStream, restoreMessage, type Usage } from "./responseRestore.ts";

const rules = defaultIdentityRules();
const { restore } = applyClaudeCodeIdentity(
    {
        tools: ["read_file", "memory", "mcp_linear_get_issue"].map((name) => ({
            name,
            input_schema: { type: "object" },
        })),
    },
    rules,
);

function event(type: string, data: unknown, eol = "\n"): string {
    return `event: ${type}${eol}data: ${JSON.stringify(data)}${eol}${eol}`;
}

function toolStart(index: number, name: string): unknown {
    return {
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: `toolu_${index}`, name, input: {} },
    };
}

/** A realistic response: text with multi-byte characters, three tool calls, usage. */
function upstreamStream(eol = "\n"): string {
    return [
        event(
            "message_start",
            {
                type: "message_start",
                message: { id: "msg_1", content: [], usage: { input_tokens: 12, cache_read_input_tokens: 4 } },
            },
            eol,
        ),
        event(
            "content_block_start",
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            eol,
        ),
        event(
            "content_block_delta",
            {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: "Olá, ação 🚀 mcp__read_file" },
            },
            eol,
        ),
        event("content_block_start", toolStart(1, "mcp__read_file"), eol),
        event(
            "content_block_delta",
            {
                type: "content_block_delta",
                index: 1,
                delta: { type: "input_json_delta", partial_json: '{"path":"mcp__read_file"}' },
            },
            eol,
        ),
        event("content_block_start", toolStart(2, "mcp__context_notes"), eol),
        event("content_block_start", toolStart(3, "mcp__linear_get_issue"), eol),
        event(
            "message_delta",
            { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
            eol,
        ),
        "event: ping\ndata: not json mcp__read_file content_block_start\n\n",
        event("message_stop", { type: "message_stop" }, eol),
    ].join("");
}

function expected(eol = "\n"): string {
    return upstreamStream(eol)
        .replace(JSON.stringify(toolStart(1, "mcp__read_file")), JSON.stringify(toolStart(1, "read_file")))
        .replace(JSON.stringify(toolStart(2, "mcp__context_notes")), JSON.stringify(toolStart(2, "memory")))
        .replace(
            JSON.stringify(toolStart(3, "mcp__linear_get_issue")),
            JSON.stringify(toolStart(3, "mcp_linear_get_issue")),
        );
}

async function run(chunks: Uint8Array[]): Promise<{ text: string; usage: Usage }> {
    const usage: Usage = {};
    const source = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
        },
    });
    const text = await new Response(source.pipeThrough(restoreEventStream(restore, rules, usage))).text();
    return { text, usage };
}

function split(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
    const chunks: Uint8Array[] = [];
    let start = 0;
    for (const cut of [...cuts, bytes.length]) {
        chunks.push(bytes.slice(start, cut));
        start = cut;
    }
    return chunks;
}

void test("tool names are restored in the event stream at every chunk boundary, including inside UTF-8 characters", async () => {
    for (const eol of ["\n", "\r\n"]) {
        const bytes = new TextEncoder().encode(upstreamStream(eol));
        const want = expected(eol);
        assert.notEqual(want, upstreamStream(eol));
        for (let cut = 0; cut <= bytes.length; cut++) {
            const { text } = await run(split(bytes, [cut]));
            assert.equal(text, want, `cut at ${cut}`);
        }
        // One byte per chunk.
        const { text, usage } = await run([...bytes].map((byte) => Uint8Array.of(byte)));
        assert.equal(text, want);
        assert.deepEqual(usage, { input_tokens: 12, cache_read_input_tokens: 4, output_tokens: 7 });
    }
});

void test("random chunking yields the same restored stream", async () => {
    const bytes = new TextEncoder().encode(upstreamStream());
    let seed = 7;
    const random = (): number => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let round = 0; round < 200; round++) {
        const cuts = [
            ...new Set(
                Array.from({ length: 1 + Math.floor(random() * 20) }, () => Math.floor(random() * bytes.length)),
            ),
        ].sort((a, b) => a - b);
        assert.equal((await run(split(bytes, cuts))).text, expected());
    }
});

void test("a last line without a newline is still restored, and lines without tool starts pass byte for byte", async () => {
    const tail = `data: ${JSON.stringify(toolStart(9, "mcp__read_file"))}`;
    const { text } = await run([new TextEncoder().encode(`: keep-alive\n${tail}`)]);
    assert.equal(text, `: keep-alive\ndata: ${JSON.stringify(toolStart(9, "read_file"))}`);
    const untouched =
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"mcp__read_file"}}\n';
    assert.equal((await run([new TextEncoder().encode(untouched)])).text, untouched);
});

void test("non-streaming responses restore tool_use names and report usage", () => {
    const message = {
        content: [
            { type: "text", text: "mcp__read_file" },
            { type: "tool_use", id: "a", name: "mcp__read_file", input: {} },
            { type: "tool_use", id: "b", name: "mcp__context_notes", input: {} },
            { type: "server_tool_use", id: "c", name: "web_search", input: {} },
        ],
        usage: { input_tokens: 3, output_tokens: 4, note: "ignored" },
    };
    const usage: Usage = {};
    restoreMessage(message, restore, rules, usage);
    assert.deepEqual(
        message.content.map((block) => (block.type === "text" ? block.text : block.name)),
        ["mcp__read_file", "read_file", "memory", "web_search"],
    );
    assert.deepEqual(usage, { input_tokens: 3, output_tokens: 4 });
});

void test("tool search results are restored in JSON and in the event stream", async () => {
    const result = (names: string[]): Record<string, unknown> => ({
        type: "tool_search_tool_result",
        tool_use_id: "srvtoolu_1",
        content: {
            type: "tool_search_tool_search_result",
            tool_references: names.map((tool_name) => ({ type: "tool_reference", tool_name })),
        },
    });
    const wire = ["mcp__read_file", "mcp__context_notes", "mcp__linear_get_issue"];
    const client = ["read_file", "memory", "mcp_linear_get_issue"];
    const message = { content: [result(wire)] };
    restoreMessage(message, restore, rules);
    assert.deepEqual(message.content, [result(client)]);
    const start = (names: string[]): string =>
        event("content_block_start", { type: "content_block_start", index: 0, content_block: result(names) });
    const bytes = new TextEncoder().encode(start(wire));
    for (let cut = 0; cut <= bytes.length; cut += 5) assert.equal((await run(split(bytes, [cut]))).text, start(client));
});
