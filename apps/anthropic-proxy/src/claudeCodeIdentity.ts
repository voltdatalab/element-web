/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.

Ported from Hermes Agent (https://github.com/NousResearch/hermes-agent, tag v0.23.5): `agent/anthropic_adapter.py`
(`_apply_claude_code_identity`, `_oauth_wire_namer`, `_normalize_to_mcp_wire`, `_OAUTH_TOOL_NAME_ALIASES`,
`_OAUTH_SYSTEM_REPLACEMENTS`, `_apply_oauth_prose_aliases`) and `agent/transports/anthropic.py`
(`_unprefix_oauth_tool_name`). Those portions are used under the MIT License:

    MIT License

    Copyright (c) 2025 Nous Research

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.
*/

/** First system block of every subscription request, as Claude Code sends it. */
export const CLAUDE_CODE_SYSTEM_PREFIX = "You are Claude Code, Anthropic's official CLI for Claude.";

const MCP_PREFIX = "mcp__";

/** What the proxy rewrites on the subscription wire. */
export interface IdentityRules {
    /** Literal replacements applied, in order, to every system text block. */
    systemReplacements: [string, string][];
    /** Tool name to wire alias, for names the billing classifier fingerprints. */
    toolAliases: Record<string, string>;
    /** Aliased names that are also rewritten as whole words in prose (system and tool descriptions). */
    proseAliases: string[];
}

/**
 * Defaults. Hermes found `session_search` and `memory` to trip Anthropic's billing classifier; they are kept so a
 * future tool with either name is covered. The Element Agents prompt names neither the service nor Pi today, so the
 * product replacements are a guard for owner-written descriptions, not a rewrite of the current prompt. `memory` is
 * ordinary English, so only `session_search` is rewritten in prose (as in Hermes).
 */
export function defaultIdentityRules(): IdentityRules {
    return {
        systemReplacements: [
            ["Element Agents", "Claude Code"],
            ["Pi Durable", "Claude Code"],
        ],
        toolAliases: { session_search: "chat_history_lookup", memory: "context_notes" },
        proseAliases: ["session_search"],
    };
}

/** Request rejected before it leaves the proxy, with a fixed reason. */
export class IdentityError extends Error {
    public constructor(code: string) {
        super(code);
    }
}

/**
 * Wire form of a tool name, without aliasing: `mcp__<name>`. The classifier treats a single-underscore `mcp_` name as
 * a third-party fingerprint, so `mcp_x` becomes `mcp__x`; a name already in wire form is kept.
 */
export function toMcpWire(name: string): string {
    if (name.startsWith(MCP_PREFIX)) return name;
    return MCP_PREFIX + (name.startsWith("mcp_") ? name.slice("mcp_".length) : name);
}

/**
 * `name -> wire name` for one request's tool set. An alias is used only when no non-aliased tool already owns its
 * wire name: two identical tool names in one request are a hard 400.
 */
export function wireNamer(toolNames: readonly string[], rules: IdentityRules): (name: string) => string {
    const claimed = new Set(toolNames.filter((name) => !Object.hasOwn(rules.toolAliases, name)).map(toMcpWire));
    return (name) => {
        const alias = Object.hasOwn(rules.toolAliases, name) ? rules.toolAliases[name] : undefined;
        if (alias && !claimed.has(MCP_PREFIX + alias)) return toMcpWire(alias);
        return toMcpWire(name);
    };
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Rewrite prose-safe aliased names as whole words; `_` counts as a word character, as in Python's `\b`. */
function proseAliases(text: string, rules: IdentityRules): string {
    for (const name of [...rules.proseAliases].sort()) {
        const alias = rules.toolAliases[name];
        if (alias)
            text = text.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`, "gu"), alias);
    }
    return text;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

/** A client-defined tool (renamed); server tools such as `web_search_20250305` keep the name Anthropic gave them. */
function isCustomTool(tool: Json): boolean {
    return typeof tool.name === "string" && (tool.type === undefined || tool.type === "custom");
}

/** The transformed body and the map that restores this request's tool names in the response. */
export interface IdentityResult {
    body: Json;
    /** Wire name to the client's original name, for every renamed tool of this request. */
    restore: Map<string, string>;
}

/** Tool definitions Pi adds mid-conversation (`tool_addition` blocks of its inline-tools beta). */
function addedDefinitions(messages: unknown): Json[] {
    const definitions: Json[] = [];
    for (const message of Array.isArray(messages) ? messages : []) {
        if (!isObject(message) || !Array.isArray(message.content)) continue;
        for (const block of message.content)
            if (isObject(block) && block.type === "tool_addition" && isObject(block.tool))
                if (isObject(block.tool.definition)) definitions.push(block.tool.definition);
    }
    return definitions;
}

/** Rename a `tool_reference` (`tool_name` in the Messages API, `name` in Pi's inline-tools blocks). */
function renameReference(reference: unknown, rename: (name: unknown) => unknown): void {
    if (!isObject(reference) || reference.type !== "tool_reference") return;
    if (typeof reference.tool_name === "string") reference.tool_name = rename(reference.tool_name);
    if (typeof reference.name === "string") reference.name = rename(reference.name);
}

/**
 * Apply the Claude Code identity to a Messages request body (a parsed JSON object, not modified): the Claude Code
 * system block first, product-name replacements in the system text, and the same renaming of client tools in
 * `tools[]`, tools Pi adds mid-conversation, `tool_choice`, replayed `tool_use` blocks and every `tool_reference`.
 * Server tools (with a `type`, such as `web_search_20250305`) keep their names everywhere.
 */
export function applyClaudeCodeIdentity(input: Json, rules: IdentityRules): IdentityResult {
    const body = structuredClone(input);
    const tools = Array.isArray(body.tools) ? body.tools.filter(isObject) : [];
    const custom = [...tools, ...addedDefinitions(body.messages)].filter(isCustomTool);
    const serverNames = new Set(
        tools.filter((tool) => !isCustomTool(tool) && typeof tool.name === "string").map((tool) => tool.name as string),
    );
    const toWire = wireNamer(
        custom.map((tool) => tool.name as string),
        rules,
    );
    const restore = new Map<string, string>();
    for (const tool of custom) {
        const original = tool.name as string;
        const wire = toWire(original);
        // Two client tools landing on one wire name (`read` and `mcp_read`) would be a 400 upstream and could not be
        // told apart in the response.
        if (restore.has(wire) && restore.get(wire) !== original) throw new IdentityError("tool_name_collision");
        // A wire name may also be a server tool's own name; never leave two tools with one name.
        if (serverNames.has(wire)) throw new IdentityError("tool_name_collision");
        restore.set(wire, original);
        tool.name = wire;
        if (typeof tool.description === "string") tool.description = proseAliases(tool.description, rules);
    }

    const rename = (name: unknown): unknown =>
        typeof name === "string" && !serverNames.has(name) ? toWire(name) : name;

    if (isObject(body.tool_choice) && body.tool_choice.type === "tool")
        body.tool_choice.name = rename(body.tool_choice.name);

    const system: unknown[] =
        typeof body.system === "string" && body.system
            ? [{ type: "text", text: body.system }]
            : Array.isArray(body.system)
              ? body.system
              : [];
    const first = system[0];
    if (!(isObject(first) && first.type === "text" && first.text === CLAUDE_CODE_SYSTEM_PREFIX))
        system.unshift({ type: "text", text: CLAUDE_CODE_SYSTEM_PREFIX });
    for (const block of system) {
        if (!isObject(block) || block.type !== "text" || typeof block.text !== "string") continue;
        let text = block.text;
        for (const [from, to] of rules.systemReplacements) text = text.split(from).join(to);
        block.text = proseAliases(text, rules);
    }
    body.system = system;

    for (const message of Array.isArray(body.messages) ? body.messages : []) {
        if (!isObject(message) || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
            if (!isObject(block)) continue;
            // tool_result pairs with its tool_use by id, never by name.
            if (block.type === "tool_use") block.name = rename(block.name);
            if (block.type === "tool_result" && Array.isArray(block.content))
                for (const part of block.content) renameReference(part, rename);
            if (block.type === "tool_search_tool_result" && isObject(block.content))
                for (const reference of Array.isArray(block.content.tool_references)
                    ? block.content.tool_references
                    : [])
                    renameReference(reference, rename);
            if (block.type === "tool_removal") renameReference(block.tool, rename);
        }
    }
    return { body, restore };
}

/**
 * The client's name for a tool the model called. This request's own map wins; otherwise strip the wire prefix and
 * undo a configured alias (Hermes' fallback, without its tool registry).
 */
export function restoreToolName(name: string, restore: ReadonlyMap<string, string>, rules: IdentityRules): string {
    const known = restore.get(name);
    if (known !== undefined) return known;
    if (!name.startsWith(MCP_PREFIX)) return name;
    const bare = name.slice(MCP_PREFIX.length);
    for (const [original, alias] of Object.entries(rules.toolAliases)) if (alias === bare) return original;
    return bare;
}
