/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";

import {
    applyClaudeCodeIdentity,
    CLAUDE_CODE_SYSTEM_PREFIX,
    defaultIdentityRules,
    restoreToolName,
    toMcpWire,
    wireNamer,
    type IdentityRules,
} from "./claudeCodeIdentity.ts";

const rules = defaultIdentityRules();

function tool(name: string, description = `The ${name} tool.`): Record<string, unknown> {
    return { name, description, input_schema: { type: "object", properties: {} } };
}

void test("wire names gain the double-underscore MCP prefix exactly once (Hermes _normalize_to_mcp_wire)", () => {
    assert.equal(toMcpWire("read_file"), "mcp__read_file");
    assert.equal(toMcpWire("mcp_linear_get_issue"), "mcp__linear_get_issue");
    assert.equal(toMcpWire("mcp__already"), "mcp__already");
    assert.equal(toMcpWire("mcpish"), "mcp__mcpish");
});

void test("aliases apply only when no plain tool owns the alias's wire name (Hermes _oauth_wire_namer)", () => {
    const plain = wireNamer(["memory", "session_search", "read_file"], rules);
    assert.equal(plain("memory"), "mcp__context_notes");
    assert.equal(plain("session_search"), "mcp__chat_history_lookup");
    assert.equal(plain("read_file"), "mcp__read_file");
    const contested = wireNamer(["memory", "context_notes"], rules);
    assert.equal(contested("memory"), "mcp__memory");
    assert.equal(contested("context_notes"), "mcp__context_notes");
    const prefixed = wireNamer(["memory", "mcp_context_notes"], rules);
    assert.equal(prefixed("memory"), "mcp__memory");
});

void test("the Claude Code block comes first and is never duplicated", () => {
    for (const [system, rest] of [
        ["Be brief.", [{ type: "text", text: "Be brief." }]],
        [
            [{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }],
            [{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }],
        ],
        [undefined, []],
        ["", []],
    ] as const) {
        const { body } = applyClaudeCodeIdentity({ system, messages: [] }, rules);
        assert.deepEqual(body.system, [{ type: "text", text: CLAUDE_CODE_SYSTEM_PREFIX }, ...rest]);
        const again = applyClaudeCodeIdentity(body, rules).body;
        assert.deepEqual(again.system, body.system);
    }
});

void test("product names and prose-safe aliases are rewritten in the system text only as configured", () => {
    const custom: IdentityRules = {
        ...rules,
        systemReplacements: [
            ["Hermes Agent", "Claude Code"],
            ["Nous Research", "Anthropic"],
        ],
    };
    const { body } = applyClaudeCodeIdentity(
        {
            system: [
                { type: "text", text: "Hermes Agent by Nous Research. Use session_search to recall." },
                { type: "text", text: "See tools/session_search_tool.py and your memory." },
                { type: "image", source: {} },
            ],
            tools: [tool("session_search", "Search past sessions; unlike session_search_v2.")],
        },
        custom,
    );
    const system = body.system as { text?: string }[];
    assert.equal(system[1].text, "Claude Code by Anthropic. Use chat_history_lookup to recall.");
    // Longer identifiers and plain English stay as they are.
    assert.equal(system[2].text, "See tools/session_search_tool.py and your memory.");
    assert.deepEqual(system[3], { type: "image", source: {} });
    const [renamed] = body.tools as { name: string; description: string }[];
    assert.equal(renamed.name, "mcp__chat_history_lookup");
    assert.equal(renamed.description, "Search past sessions; unlike session_search_v2.");
    const defaults = applyClaudeCodeIdentity({ system: "Element Agents runs on Pi Durable." }, rules).body;
    assert.equal((defaults.system as { text: string }[])[1].text, "Claude Code runs on Claude Code.");
});

void test("tools, tool_choice, replayed tool_use and tool references share one renaming; the input is untouched", () => {
    const input = {
        model: "claude-sonnet-4-6",
        tools: [
            tool("read_file"),
            tool("mcp_linear_get_issue"),
            tool("memory"),
            { type: "web_search_20250305", name: "web_search" },
        ],
        tool_choice: { type: "tool", name: "read_file" },
        messages: [
            { role: "user", content: "hi" },
            {
                role: "assistant",
                content: [
                    { type: "text", text: "calling read_file" },
                    { type: "tool_use", id: "t1", name: "read_file", input: {} },
                    { type: "tool_use", id: "t2", name: "memory", input: {} },
                    { type: "server_tool_use", id: "s1", name: "web_search", input: {} },
                ],
            },
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "t1",
                        content: [{ type: "tool_reference", name: "read_file" }],
                    },
                    { type: "tool_result", tool_use_id: "t2", content: "ok" },
                ],
            },
        ],
    };
    const snapshot = structuredClone(input);
    const { body, restore } = applyClaudeCodeIdentity(input, rules);
    assert.deepEqual(input, snapshot);
    assert.deepEqual(
        (body.tools as { name: string }[]).map((t) => t.name),
        ["mcp__read_file", "mcp__linear_get_issue", "mcp__context_notes", "web_search"],
    );
    assert.deepEqual(body.tool_choice, { type: "tool", name: "mcp__read_file" });
    const [, assistant, results] = body.messages as { content: Record<string, unknown>[] }[];
    assert.deepEqual(
        assistant.content.map((b) => b.name),
        [undefined, "mcp__read_file", "mcp__context_notes", "web_search"],
    );
    assert.equal(assistant.content[0].text, "calling read_file");
    assert.deepEqual(results.content[0].content, [{ type: "tool_reference", name: "mcp__read_file" }]);
    assert.deepEqual(
        [...restore],
        [
            ["mcp__read_file", "read_file"],
            ["mcp__linear_get_issue", "mcp_linear_get_issue"],
            ["mcp__context_notes", "memory"],
        ],
    );
    for (const choice of [{ type: "auto" }, { type: "any" }, { type: "none" }])
        assert.deepEqual(
            applyClaudeCodeIdentity({ tools: [tool("a")], tool_choice: choice }, rules).body.tool_choice,
            choice,
        );
});

void test("two client tools on one wire name are refused instead of sent", () => {
    for (const names of [
        ["read", "mcp_read"],
        ["read", "mcp__read"],
        ["memory", "mcp__context_notes"],
    ]) {
        const tools = names.map((name) => tool(name));
        if (names[0] === "memory") {
            // The alias yields to the plain owner, so this pair is legal.
            const { body } = applyClaudeCodeIdentity({ tools }, rules);
            assert.deepEqual(
                (body.tools as { name: string }[]).map((t) => t.name),
                ["mcp__memory", "mcp__context_notes"],
            );
            continue;
        }
        assert.throws(() => applyClaudeCodeIdentity({ tools }, rules), { message: "tool_name_collision" });
    }
    assert.throws(
        () =>
            applyClaudeCodeIdentity(
                { tools: [tool("mcp__web_search"), { type: "web_search_20250305", name: "mcp__web_search" }] },
                rules,
            ),
        { message: "tool_name_collision" },
    );
});

void test("response names resolve through this request's map first, then Hermes' prefix and alias fallback", () => {
    const { restore } = applyClaudeCodeIdentity(
        { tools: [tool("mcp_linear_get_issue"), tool("session_search")] },
        rules,
    );
    assert.equal(restoreToolName("mcp__linear_get_issue", restore, rules), "mcp_linear_get_issue");
    assert.equal(restoreToolName("mcp__chat_history_lookup", restore, rules), "session_search");
    assert.equal(restoreToolName("mcp__context_notes", restore, rules), "memory");
    assert.equal(restoreToolName("mcp__unknown", restore, rules), "unknown");
    assert.equal(restoreToolName("web_search", restore, rules), "web_search");
});
