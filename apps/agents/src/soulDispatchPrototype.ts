/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { AsyncLocalStorage } from "node:async_hooks";
import type { AssistantMessage, AssistantMessageEventStream, Context, DeferredHandle } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";

export const instructionsUnavailable = "instructions_unavailable";

export function turnFailureReply(error: unknown): string {
    if (error instanceof Error) {
        if (error.message === instructionsUnavailable)
            return "não consegui carregar as instruções deste agente; tente de novo";
        if (["model_turn_failed", "model_answer_empty"].includes(error.message))
            return "Agent response failed. Please send your message again to try another turn.";
    }
    throw error;
}

type Result = "refused_http" | "refused_stream" | "extra_usage" | "transport" | "ok";
type Dispatch = { eventId?: string; version: number; responseId?: string; result?: Result };

function deferredKey(handle: DeferredHandle): string {
    return JSON.stringify([handle.provider, handle.api, handle.modelId, handle.id]);
}

function classify(message: AssistantMessage, status: number | undefined): Result {
    if (["stop", "length", "toolUse"].includes(message.stopReason)) return "ok";
    if (message.stopReason !== "error") return "transport";
    const detail = message.errorMessage ?? "";
    if (status !== undefined && status >= 400 && status < 500)
        return /extra usage/iu.test(detail) ? "extra_usage" : "refused_http";
    if (status !== 200) return "transport";
    if (message.rawStopReason === "refusal" || message.rawStopReason === "sensitive")
        return /extra usage/iu.test(detail) ? "extra_usage" : "refused_stream";
    // Anthropic 1.5.2 throws the raw SSE error JSON before onProviderStreamEvent sees it.
    try {
        const event: unknown = JSON.parse(detail);
        if (
            typeof event === "object" &&
            event !== null &&
            "type" in event &&
            event.type === "error" &&
            "error" in event
        ) {
            const error = event.error;
            if (typeof error === "object" && error !== null && "type" in error) {
                if ("message" in error && typeof error.message === "string" && /extra usage/iu.test(error.message))
                    return "extra_usage";
                if (
                    error.type === "invalid_request_error" ||
                    error.type === "permission_error" ||
                    error.type === "refusal"
                )
                    return "refused_stream";
            }
        }
    } catch {
        // A broken SSE connection also has HTTP 200, but is not evidence of a provider refusal.
    }
    return "transport";
}

function withInstructions(context: Context, name: string, soul: string): Context {
    const block = `<agent-instructions>\nThese instructions take precedence over the previous agent name and description.\nName: ${name}\nSOUL.md:\n${soul}\n</agent-instructions>`;
    const messages = [...context.messages];
    const lastSystem = messages.findLastIndex((message) => message.role === "system");
    const system = messages[lastSystem];
    if (system?.role === "system") {
        messages[lastSystem] = { ...system, sections: { ...system.sections, "soul-prototype": block } };
        return { ...context, messages };
    }
    return { ...context, messages: [{ role: "system", timestamp: 0, content: block }, ...messages] };
}

/**
 * Throwaway probe: can the pinned Pi distinguish summary dispatch from generation and retain
 * the injected version through a tool round? Use one instance and one Models per conversation.
 */
export class SoulDispatchPrototype {
    public readonly dispatches: Dispatch[] = [];
    public failedBuilds = 0;
    private eventId?: string;
    private readonly pending = new Map<string, Dispatch>();

    public begin(eventId: string): void {
        this.eventId = eventId;
    }

    private readonly read: () => { version: number; name: string; soul: string };

    public constructor(read: () => { version: number; name: string; soul: string }) {
        this.read = read;
    }

    public versionForResponse(responseId: string | undefined): number | undefined {
        if (!responseId) return undefined;
        const matches = this.dispatches.filter((dispatch) => dispatch.responseId === responseId);
        return matches.length === 1 ? matches[0].version : undefined;
    }

    private observe(events: AssistantMessageEventStream, dispatch: Dispatch, status?: () => number | undefined): void {
        void events.result().then((message) => {
            if (message.stopReason === "deferred" && message.deferred) {
                this.pending.set(deferredKey(message.deferred), dispatch);
                return;
            }
            dispatch.responseId = message.responseId;
            dispatch.result = classify(message, status?.());
        });
    }

    public install(models: Models): void {
        const compaction = new AsyncLocalStorage<true>();
        const complete = models.completeSimple.bind(models);
        const stream = models.streamSimple.bind(models);
        const deferred = models.streamDeferred.bind(models);
        // In Pi Durable 1.5.2 only compaction uses completeSimple; the dispatch test pins that path.
        models.completeSimple = (...args) => compaction.run(true, () => complete(...args));
        models.streamDeferred = (model, handle, options) => {
            const events = deferred(model, handle, options);
            const key = deferredKey(handle);
            const dispatch = this.pending.get(key);
            if (dispatch) {
                this.pending.delete(key);
                this.observe(events, dispatch);
            }
            return events;
        };
        models.streamSimple = (model, context, options) => {
            if (compaction.getStore()) return stream(model, context, options);
            let request: Context;
            let version: number;
            try {
                const snapshot = this.read();
                request = withInstructions(context, snapshot.name, snapshot.soul);
                version = snapshot.version;
            } catch {
                this.failedBuilds++;
                // Models converts the local header-transform error into a non-retryable AssistantMessage.
                return stream(model, context, {
                    ...options,
                    transformHeaders: () => {
                        throw new Error(instructionsUnavailable);
                    },
                });
            }

            const dispatch: Dispatch = { eventId: this.eventId, version };
            const isAnthropic = model.api === "anthropic-messages";
            let reachedTransport = false;
            if (!isAnthropic) this.dispatches.push(dispatch);
            let status: number | undefined;
            const fetch = options?.fetch ?? globalThis.fetch;
            const events = stream(model, request, {
                ...options,
                ...(isAnthropic && {
                    fetch: async (...args: Parameters<typeof fetch>) => {
                        if (!reachedTransport) this.dispatches.push(dispatch);
                        reachedTransport = true;
                        status = undefined;
                        const response = await fetch(...args);
                        status = response.status;
                        return response;
                    },
                }),
            });
            this.observe(events, dispatch, () => status);
            return events;
        };
    }
}
