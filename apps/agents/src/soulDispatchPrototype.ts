/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { AsyncLocalStorage } from "node:async_hooks";
import {
    createAssistantMessageEventStream,
    type Api,
    type AssistantMessage,
    type AssistantMessageEventStream,
    type Context,
    type DeferredHandle,
    type Model,
} from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";

export const instructionsUnavailable = "instructions_unavailable";
export const instructionsUnavailableDiagnostic = "element_agents.instructions_unavailable";

function localAssemblyFailure(model: Model<Api>, eventId: string | undefined): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    const timestamp = Date.now();
    stream.push({
        type: "error",
        reason: "error",
        error: {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            timestamp,
            content: [],
            usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "error",
            errorMessage: instructionsUnavailable,
            diagnostics: [
                { type: instructionsUnavailableDiagnostic, timestamp, ...(eventId && { details: { eventId } }) },
            ],
        },
    });
    stream.end();
    return stream;
}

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

type AnthropicSignal = { status?: number; extraUsage?: boolean; messageStopped: boolean };

function errorPayload(event: unknown): { type: string; message: string } | undefined {
    if (
        typeof event !== "object" ||
        event === null ||
        !("type" in event) ||
        event.type !== "error" ||
        !("error" in event)
    )
        return undefined;
    const { error } = event;
    if (
        typeof error !== "object" ||
        error === null ||
        !("type" in error) ||
        typeof error.type !== "string" ||
        !("message" in error) ||
        typeof error.message !== "string"
    )
        return undefined;
    return { type: error.type, message: error.message };
}

async function httpExtraUsage(response: Response): Promise<boolean> {
    try {
        const error = errorPayload(await response.clone().json());
        return error !== undefined && /extra usage/iu.test(error.message);
    } catch {
        return false;
    }
}

function classify(message: AssistantMessage, signal?: AnthropicSignal): Result {
    if (["stop", "length", "toolUse"].includes(message.stopReason)) return "ok";
    if (message.stopReason !== "error") return "transport";
    const status = signal?.status;
    if (status !== undefined && status >= 400 && status < 500)
        return signal?.extraUsage ? "extra_usage" : "refused_http";
    if (status !== 200) return "transport";
    if (signal?.messageStopped && (message.rawStopReason === "refusal" || message.rawStopReason === "sensitive"))
        return "refused_stream";
    // The Anthropic adapter throws the SSE error JSON before the event callback sees it.
    try {
        const type = errorPayload(JSON.parse(message.errorMessage ?? ""))?.type;
        if (type === "invalid_request_error" || type === "permission_error" || type === "refusal")
            return "refused_stream";
    } catch {
        // HTTP 200 also covers an interrupted stream.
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

    private observe(events: AssistantMessageEventStream, dispatch: Dispatch, signal?: AnthropicSignal): void {
        void events.result().then((message) => {
            if (message.stopReason === "deferred" && message.deferred) {
                this.pending.set(deferredKey(message.deferred), dispatch);
                return;
            }
            dispatch.responseId = message.responseId;
            dispatch.result = classify(message, signal);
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
                return localAssemblyFailure(model, this.eventId);
            }

            const dispatch: Dispatch = { eventId: this.eventId, version };
            const isAnthropic = model.api === "anthropic-messages";
            let reachedTransport = false;
            if (!isAnthropic) this.dispatches.push(dispatch);
            const signal: AnthropicSignal = { messageStopped: false };
            const fetch = options?.fetch ?? globalThis.fetch;
            const events = stream(model, request, {
                ...options,
                ...(isAnthropic && {
                    fetch: async (...args: Parameters<typeof fetch>) => {
                        if (!reachedTransport) this.dispatches.push(dispatch);
                        reachedTransport = true;
                        signal.status = undefined;
                        signal.extraUsage = undefined;
                        const response = await fetch(...args);
                        signal.status = response.status;
                        if (response.status >= 400 && response.status < 500)
                            signal.extraUsage = await httpExtraUsage(response);
                        return response;
                    },
                    onProviderStreamEvent: async (event, requestModel) => {
                        if (
                            typeof event === "object" &&
                            event !== null &&
                            "type" in event &&
                            event.type === "message_stop"
                        )
                            signal.messageStopped = true;
                        await options?.onProviderStreamEvent?.(event, requestModel);
                    },
                }),
            });
            this.observe(events, dispatch, signal);
            return events;
        };
    }
}
