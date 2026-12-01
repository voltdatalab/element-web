/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { restoreToolName, type IdentityRules } from "./claudeCodeIdentity.ts";

/** Token counts reported by Anthropic for one response. Only numbers, never content. */
export interface Usage {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
}

const usageFields = [
    "input_tokens",
    "output_tokens",
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
] as const;

function isObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Copy only the numeric usage fields onto `into`. */
export function collectUsage(into: Usage, usage: unknown): void {
    if (!isObject(usage)) return;
    for (const field of usageFields) if (typeof usage[field] === "number") into[field] = usage[field];
}

/**
 * Restore the client's names in one content block, in place: a `tool_use` name or the `tool_references` of a tool
 * search result. Returns whether anything changed. Server tool blocks (`server_tool_use`) keep their names.
 */
function restoreBlock(block: unknown, restore: ReadonlyMap<string, string>, rules: IdentityRules): boolean {
    if (!isObject(block)) return false;
    let changed = false;
    const fix = (holder: Record<string, unknown>, key: string): void => {
        const value = holder[key];
        if (typeof value !== "string") return;
        const name = restoreToolName(value, restore, rules);
        if (name !== value) {
            holder[key] = name;
            changed = true;
        }
    };
    if (block.type === "tool_use") fix(block, "name");
    if (block.type === "tool_search_tool_result" && isObject(block.content)) {
        const references = block.content.tool_references;
        for (const reference of Array.isArray(references) ? references : [])
            if (isObject(reference) && reference.type === "tool_reference") fix(reference, "tool_name");
    }
    return changed;
}

/** Restore the client's tool names in a non-streaming Messages response (a parsed JSON object, changed in place). */
export function restoreMessage(
    message: unknown,
    restore: ReadonlyMap<string, string>,
    rules: IdentityRules,
    usage?: Usage,
): void {
    if (!isObject(message)) return;
    if (usage) collectUsage(usage, message.usage);
    if (!Array.isArray(message.content)) return;
    for (const block of message.content) restoreBlock(block, restore, rules);
}

/**
 * Rewrite one SSE line. Only `data:` lines of a block start whose names change are rewritten; everything else,
 * including malformed data, passes byte for byte.
 */
function restoreLine(line: string, restore: ReadonlyMap<string, string>, rules: IdentityRules, usage: Usage): string {
    if (!line.startsWith("data:")) return line;
    const interesting =
        line.includes("content_block_start") || line.includes("message_start") || line.includes("message_delta");
    if (!interesting) return line;
    const carriage = line.endsWith("\r") ? "\r" : "";
    const payload = line.slice("data:".length, line.length - carriage.length);
    let event: unknown;
    try {
        event = JSON.parse(payload);
    } catch {
        return line;
    }
    if (!isObject(event)) return line;
    if (event.type === "message_start" && isObject(event.message)) collectUsage(usage, event.message.usage);
    if (event.type === "message_delta") collectUsage(usage, event.usage);
    if (event.type !== "content_block_start" || !restoreBlock(event.content_block, restore, rules)) return line;
    return `data: ${JSON.stringify(event)}${carriage}`;
}

/**
 * A byte stream transform that restores tool names in an Anthropic SSE response. Lines are rewritten only once
 * complete, so a chunk boundary anywhere (inside a line, a JSON string or a multi-byte character) changes nothing.
 * `usage` collects the token counts as they stream.
 */
export function restoreEventStream(
    restore: ReadonlyMap<string, string>,
    rules: IdentityRules,
    usage: Usage,
): TransformStream<Uint8Array, Uint8Array> {
    const decoder = new TextDecoder("utf-8");
    const encoder = new TextEncoder();
    let pending = "";
    const emit = (text: string, controller: TransformStreamDefaultController<Uint8Array>): void => {
        pending += text;
        const end = pending.lastIndexOf("\n");
        if (end < 0) return;
        const complete = pending.slice(0, end);
        pending = pending.slice(end + 1);
        const lines = complete.split("\n").map((line) => restoreLine(line, restore, rules, usage));
        controller.enqueue(encoder.encode(lines.join("\n") + "\n"));
    };
    return new TransformStream({
        transform(chunk, controller) {
            emit(decoder.decode(chunk, { stream: true }), controller);
        },
        flush(controller) {
            emit(decoder.decode(), controller);
            if (pending) controller.enqueue(encoder.encode(restoreLine(pending, restore, rules, usage)));
            pending = "";
        },
    });
}
