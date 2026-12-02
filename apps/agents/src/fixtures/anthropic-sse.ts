/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Test fixture: a streamed Anthropic Messages response, as the proxy relays it.

export type SseBlock =
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "tool_use"; readonly id: string; readonly name: string; readonly input: unknown };

export function sse(events: Record<string, unknown>[]): string {
    return events.map((data) => `event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

/** One complete streamed message, ending in `message_stop`, with the given usage on `message_start`. */
export function sseMessage(
    content: readonly SseBlock[],
    stop: "end_turn" | "tool_use",
    usage: { cache_read_input_tokens?: number; cache_creation_input_tokens?: number } = {},
): string {
    const blocks = content.flatMap((block, index): Record<string, unknown>[] =>
        block.type === "tool_use"
            ? [
                  {
                      type: "content_block_start",
                      index,
                      content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
                  },
                  {
                      type: "content_block_delta",
                      index,
                      delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
                  },
                  { type: "content_block_stop", index },
              ]
            : [
                  { type: "content_block_start", index, content_block: { type: "text", text: "" } },
                  { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
                  { type: "content_block_stop", index },
              ],
    );
    return sse([
        {
            type: "message_start",
            message: {
                id: "msg_fixture",
                type: "message",
                role: "assistant",
                model: "fixture",
                content: [],
                stop_reason: null,
                usage: { input_tokens: 11, output_tokens: 0, ...usage },
            },
        },
        ...blocks,
        { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 3 } },
        { type: "message_stop" },
    ]);
}
