/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models, type ModelsDeferredFetchOptions } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { AssistantEntry, createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createMachineTools } from "./machineTools.ts";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";
import type { MachineArtifact } from "./MachineArtifact.ts";
import { CodexAccessCredentials } from "./CodexAccessCredentials.ts";

/** Resolve only the installation's explicitly selected provider and private credentials. */
export function createInstallationModels(env: NodeJS.ProcessEnv = process.env): {
    models: ReturnType<typeof createModels>;
    provider: string;
} {
    const provider = env.PI_PROVIDER ?? "openai";
    if (provider === "anthropic") {
        const key = env.ANTHROPIC_API_KEY;
        // Pi 1.5.2 treats the OAuth marker anywhere in a key as a subscription credential.
        if (typeof key !== "string" || !/^sk-ant-api[0-9]+-[A-Za-z0-9_-]+$/.test(key) || key.includes("sk-ant-oat")) {
            throw new Error("ANTHROPIC_API_KEY must be an Anthropic API key");
        }
        const models = createModels({
            authContext: {
                env: (name) => Promise.resolve(name === "ANTHROPIC_API_KEY" ? key : undefined),
                fileExists: () => Promise.resolve(false),
            },
        });
        models.setProvider(anthropicProvider());
        return { models, provider };
    }
    if (provider !== "openai" && provider !== "openai-codex") throw new Error("model_provider_not_supported");
    if (provider === "openai" ? !env.OPENAI_API_KEY : !env.PI_CODEX_ACCESS_FILE)
        throw new Error("model_not_configured");
    const models = createModels({
        credentials: provider === "openai-codex" ? new CodexAccessCredentials(env.PI_CODEX_ACCESS_FILE!) : undefined,
        authContext: { env: (name) => Promise.resolve(env[name]), fileExists: () => Promise.resolve(false) },
    });
    models.setProvider(provider === "openai-codex" ? openaiCodexProvider() : openaiProvider());
    return { models, provider };
}

/** Enforce access at provider dispatch, including compaction and deferred recovery.
 * Pi extension hook failures are reported and ignored, so hooks cannot enforce authorization.
 */
export function guardRoomModels(models: Models, authorize: () => Promise<void>): void {
    const options = (original: ModelsDeferredFetchOptions = {}): ModelsDeferredFetchOptions => ({
        ...original,
        transformHeaders: async (headers) => {
            const transformed = (await original.transformHeaders?.(headers)) ?? headers;
            await authorize();
            original.signal?.throwIfAborted();
            return transformed;
        },
        onPayload: async (payload, model) => {
            const transformed = await original.onPayload?.(payload, model);
            await authorize();
            original.signal?.throwIfAborted();
            return transformed;
        },
    });
    const stream = models.streamSimple.bind(models);
    models.streamSimple = (model, context, original) => stream(model, context, options(original));
    const deferred = models.streamDeferred.bind(models);
    models.streamDeferred = (model, handle, original) => deferred(model, handle, options(original));
}

/** Durable Pi conversation with the installation's explicitly configured model. */
export class PiConversation {
    /** Inspect only the saved model, never open a Harness (which initializes its task scheduler).
     * Pi Durable 1.5.2 checkpoints each pi.agent change as a base revision of the root document.
     * An unreadable file, missing model, delta or unknown document version is not a new root.
     */
    public static validateRoot(
        file: string,
        provider: string,
        model: string | undefined,
        options: { fresh?: boolean; privateDm?: boolean } = {},
    ): { sessionId?: string } | undefined {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (!stat) return;
        if (options.fresh || !stat.isFile()) throw new Error("model_mismatch_existing_conversation");
        const db = new DatabaseSync(file, { readOnly: true });
        try {
            const row = db
                .prepare(`SELECT r.kind, r.version, json_extract(r.content,'$.model.provider') AS provider,
                json_extract(r.content,'$.model.modelId') AS model FROM conversations c
                JOIN documents d ON d.owner_id=c.id AND d.scope_kind='conversation' AND d.family=0
                JOIN document_revisions r ON r.document_id=d.id
                WHERE c.id=1 AND c.owner_conversation_id IS NULL AND c.owner_task_id IS NULL
                AND d.kind='"pi.agent"' AND d.retired_at IS NULL ORDER BY r.seq DESC LIMIT 1`)
                .get();
            // Harness.open may have committed only the initial schema. Do not confuse that state with a damaged or incompatible root.
            if (
                !row &&
                options.privateDm &&
                db
                    .prepare(`SELECT 1 FROM durable_metadata WHERE singleton=1 AND next_id='2' AND next_seq=1
                AND EXISTS(SELECT 1 FROM durable_schema WHERE singleton=1 AND version=2)
                AND NOT EXISTS(SELECT 1 FROM record_ids) AND NOT EXISTS(SELECT 1 FROM conversations)
                AND NOT EXISTS(SELECT 1 FROM entries) AND NOT EXISTS(SELECT 1 FROM documents)
                AND NOT EXISTS(SELECT 1 FROM document_revisions) AND NOT EXISTS(SELECT 1 FROM tasks)
                AND NOT EXISTS(SELECT 1 FROM submissions)
                AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE type IN ('table','view','trigger') AND name NOT IN
                    ('durable_metadata','durable_schema','record_ids','conversations','entries','documents','document_revisions','tasks','submissions'))`)
                    .get()
            )
                return undefined;
            if (
                row?.kind !== "base" ||
                row.version !== 1 ||
                row.provider !== provider ||
                typeof row.model !== "string" ||
                (model !== undefined && row.model !== model)
            ) {
                throw new Error("model_mismatch_existing_conversation");
            }
            if (!options.privateDm) return {};
            const identity = db
                .prepare(`SELECT r.kind,r.version,json_extract(r.content,'$.sessionId') AS sessionId
                FROM documents d JOIN document_revisions r ON r.document_id=d.id WHERE d.owner_id=1 AND d.scope_kind='conversation'
                AND d.family=0 AND d.kind='"pi.provider"' AND d.retired_at IS NULL ORDER BY r.seq DESC LIMIT 1`)
                .get();
            return {
                sessionId:
                    identity?.kind === "base" && identity.version === 1 && typeof identity.sessionId === "string"
                        ? identity.sessionId
                        : undefined,
            };
        } finally {
            db.close();
        }
    }

    public static readonly installationModels = createInstallationModels;
    private readonly harness: Harness;
    private readonly authorize?: () => Promise<void>;

    public constructor(harness: Harness, authorize?: () => Promise<void>) {
        this.harness = harness;
        this.authorize = authorize;
    }

    public static async open(
        path: string,
        name: string,
        description: string,
        modelId: string,
        workspace?: { machine: FirecrackerMachine; record: (callId: string, file: MachineArtifact) => void },
        authorize?: () => Promise<void>,
        expectedProvider?: string,
        beforeResume?: () => void,
    ): Promise<PiConversation> {
        await authorize?.();
        const { models, provider } = PiConversation.installationModels();
        if (expectedProvider !== undefined && expectedProvider !== provider)
            throw new Error("provider_context_mismatch");
        if (!models.getModel(provider, modelId)) throw new Error("model_not_supported");
        if (!(await models.getAuth(provider))) throw new Error("model_not_configured");
        const registry = createRegistry();
        if (workspace) registry.install(createMachineTools(workspace.machine, workspace.record));
        if (authorize) guardRoomModels(models, authorize);
        const harness = await Harness.open(await openNodeSqliteStorage(path), { models, registry }, BACKGROUND_CONTEXT);
        try {
            const root = await harness.root(BACKGROUND_CONTEXT, {
                agent: {
                    model: { provider, modelId },
                    instructions:
                        `Your name is ${name}. ${description} Reply in the user's language. ` +
                        (workspace
                            ? "Use the provided tools for all files and machine operations. Never claim a file was created or read without a successful tool result. File tools automatically attach the actual file to the DM. Your workspace is private to you and persists across machine restarts."
                            : ""),
                    maxTurns: workspace ? 8 : 4,
                },
            });
            // root() uses its options only when creating the conversation. Never silently move private history.
            const saved = (await root.agent(BACKGROUND_CONTEXT)).model;
            if (saved?.provider !== provider || saved.modelId !== modelId) {
                throw new Error("model_mismatch_existing_conversation");
            }
            await authorize?.();
            beforeResume?.();
            harness.resume();
            return new PiConversation(harness, authorize);
        } catch (error) {
            await harness.close(BACKGROUND_CONTEXT);
            throw error;
        }
    }

    public async reply(eventId: string, text: string): Promise<string> {
        await this.authorize?.();
        const root = await this.harness.root(BACKGROUND_CONTEXT);
        await this.authorize?.();
        const submission = await root.submit({ type: "input", requestId: eventId, content: text }, BACKGROUND_CONTEXT);
        const settled = await submission.wait(BACKGROUND_CONTEXT);
        if (settled.status !== "done" || settled.type !== "input") throw new Error("model_turn_failed");
        const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT);
        const content = answer?.model
            ?.map((message) =>
                message.role === "assistant"
                    ? message.content
                          .filter((part) => part.type === "text")
                          .map((part) => part.text)
                          .join("")
                    : "",
            )
            .filter(Boolean)
            .join("\n");
        if (!content) throw new Error("model_answer_empty");
        return content;
    }

    /** Persist cancellation for a revoked room without touching any other conversation. */
    public async abort(): Promise<void> {
        const root = await this.harness.root(BACKGROUND_CONTEXT);
        await root.abort(BACKGROUND_CONTEXT, { background: true });
    }

    public async close(): Promise<void> {
        await this.harness.close(BACKGROUND_CONTEXT);
    }
}
