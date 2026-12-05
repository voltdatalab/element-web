/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import path from "node:path";
import type { MutableModels } from "@earendil-works/pi-ai/models";

function opaque(...parts: (string | number)[]): string {
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function object(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function tokens(value: unknown): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The distinct models used per day in this coordinator's DM with its owner. */
export function coordinatorModels(db: DatabaseSync, agent: string): { day: string; provider: string; model: string }[] {
    return db
        .prepare(`
        SELECT DISTINCT day, provider, model FROM usage_calls
        WHERE conversation=? AND scope='dm' AND kind='model' ORDER BY day DESC, provider, model
    `)
        .all(opaque("dm", agent)) as { day: string; provider: string; model: string }[];
}

/** One Pi SQLite conversation, including its background compaction. No payload is retained. */
export class ConversationUsage {
    private readonly db: DatabaseSync;
    private readonly conversation: string;
    private readonly scope: "dm" | "room" | "child";
    private execution?: string;
    private ordinal = 0;
    private warned = false;
    private readonly requestedTools = new Map<string, { provider: string; model: string }>();

    public constructor(
        db: DatabaseSync,
        agent: string,
        grant?: { room_id: string; revision: number } | { child: string },
    ) {
        this.db = db;
        if (grant && "child" in grant) {
            this.scope = "child";
            this.conversation = opaque("child", agent, grant.child);
            return;
        }
        this.scope = grant ? "room" : "dm";
        this.conversation = grant ? opaque("room", agent, grant.room_id, grant.revision) : opaque("dm", agent);
    }

    /** Bound by the caller's successful durable execution claim, never by recovery or publication. */
    public begin(event: string): void {
        this.execution = opaque(this.conversation, event);
        this.ordinal = 0;
        this.requestedTools.clear();
    }

    private key(kind: "tool" | "model", identity: number): string {
        if (!this.execution) throw new Error("usage_without_execution");
        return opaque(this.execution, kind, identity);
    }

    private warnIncomplete(): void {
        if (!this.warned) console.error("Usage counts may be incomplete");
        this.warned = true;
    }

    /** Isolate only usage SQL. Never catch authorization, execution claims or provider callbacks here. */
    private write(operation: () => void): void {
        try {
            operation();
        } catch {
            this.warnIncomplete();
        }
    }

    private start(receipt: string, provider: string, model: string, kind: "tool" | "model"): void {
        this.write(() =>
            this.db
                .prepare(`INSERT INTO usage_calls(receipt,conversation,scope,day,provider,model,kind)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(receipt) DO NOTHING`)
                .run(
                    receipt,
                    this.conversation,
                    this.scope,
                    new Date().toISOString().slice(0, 10),
                    provider,
                    model,
                    kind,
                ),
        );
    }

    /** Called inside a validated tool's execute method, not when the model merely proposes one. */
    public tool(provider: string, model: string, task: number): void {
        this.start(this.key("tool", task), provider, model, "tool");
    }

    /** Match execution to the provider request, not the defaults passed when reopening a durable agent. */
    public invoked(task: number, callId: string): void {
        const key = opaque(callId);
        const source = this.requestedTools.get(key);
        if (!source) {
            this.warnIncomplete();
            return;
        }
        this.tool(source.provider, source.model, task);
    }

    /** Pi generation and compaction both dispatch streamSimple after credentials and header guards. */
    public observe(models: MutableModels, providerId: string): void {
        const provider = models.getProvider(providerId)!;
        models.setProvider({
            ...provider,
            streamSimple: (model, context, options) => {
                const receipt = this.key("model", ++this.ordinal);
                let dispatched = false;
                const dispatch = (): void => {
                    if (dispatched) return;
                    this.start(receipt, provider.id, model.id, "model");
                    dispatched = true;
                };
                const finish = (failed: boolean): void => {
                    if (!dispatched) return;
                    this.write(() =>
                        this.db
                            .prepare("UPDATE usage_calls SET outcome=? WHERE receipt=? AND outcome IS NULL")
                            .run(failed ? "error" : "done", receipt),
                    );
                };
                try {
                    const stream = provider.streamSimple(model, context, {
                        ...options,
                        onPayload: async (payload, m) => {
                            // A revoked room can still fail its final authorization after header resolution.
                            const transformed = await options?.onPayload?.(payload, m);
                            options?.signal?.throwIfAborted();
                            dispatch();
                            return transformed;
                        },
                        onResponse: async (response, m) => {
                            dispatch();
                            await options?.onResponse?.(response, m);
                        },
                        onProviderStreamEvent: async (data, m) => {
                            // Responses adapters initialize normalized Usage to zero even if no usage arrived.
                            dispatch();
                            const usage = object(object(object(data)?.response)?.usage);
                            if (usage)
                                this.write(() =>
                                    this.db
                                        .prepare(`UPDATE usage_calls SET input_tokens=coalesce(?,input_tokens),
                        output_tokens=coalesce(?,output_tokens) WHERE receipt=?`)
                                        .run(tokens(usage.input_tokens), tokens(usage.output_tokens), receipt),
                                );
                            await options?.onProviderStreamEvent?.(data, m);
                        },
                    });
                    // result() observes the same terminal message without consuming the Harness iterator.
                    void stream
                        .result()
                        .then(
                            (msg) => {
                                if (msg.stopReason === "toolUse")
                                    for (const part of msg.content) {
                                        if (part.type === "toolCall")
                                            this.requestedTools.set(opaque(part.id), {
                                                provider: provider.id,
                                                model: model.id,
                                            });
                                    }
                                finish(msg.stopReason === "error" || msg.stopReason === "aborted");
                            },
                            () => finish(true),
                        )
                        .catch(() => this.warnIncomplete());
                    return stream;
                } catch (error) {
                    finish(true);
                    throw error;
                }
            },
        });
    }
}

/** Read aggregate counts only; never migrate or open the Pi scheduler from diagnostics. */
export function usageCounts(folder: string): Record<string, SQLOutputValue>[] {
    const db = new DatabaseSync(path.join(folder, "agents.sqlite"), { readOnly: true });
    try {
        return db
            .prepare(`SELECT conversation,scope,day,provider,model,
            sum(kind='model') AS model_calls, sum(kind='tool') AS tool_calls,
            count(CASE WHEN outcome='error' THEN 1 END) AS model_errors,
            sum(kind='model' AND outcome IS NULL) AS model_unfinished,
            sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
            sum(kind='model' AND input_tokens IS NULL) AS input_unknown,
            sum(kind='model' AND output_tokens IS NULL) AS output_unknown,
            'unavailable' AS cost FROM usage_calls GROUP BY conversation,scope,day,provider,model
            ORDER BY day,scope,conversation,provider,model`)
            .all();
    } finally {
        db.close();
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
    try {
        const [command, folder, ...extra] = process.argv.slice(2);
        if (command !== "counts" || !folder || extra.length) throw new Error("invalid_arguments");
        console.log(JSON.stringify(usageCounts(folder)));
    } catch {
        console.error("Usage counts unavailable");
        process.exitCode = 1;
    }
}
