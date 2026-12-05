/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import type { ConversationUsage } from "./conversationUsage.ts";
import { lstatSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models, type ModelsDeferredFetchOptions } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { AssistantEntry, createRegistry, Harness, type Registry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createMachineTools } from "./machineTools.ts";
import { createDelegationExtension, delegationInstructions, type DelegationBinding } from "./delegation.ts";
import type { ResolvedFactory } from "./factoryTypes.ts";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";
import type { MachineArtifact } from "./MachineArtifact.ts";
import { ServiceCodexCredentials } from "./ServiceCodexCredentials.ts";
import { refreshServiceCodex } from "./codexRefresh.ts";
import { ARTIFACT_INSTRUCTIONS, artifactInstructionsEnabled } from "./artifactEvent.ts";
import {
    instructionsUnavailable,
    instructionsUnavailableDiagnostic,
    turnFailureReply,
    type SoulDispatchPrototype,
} from "./soulDispatchPrototype.ts";

/** The OAuth marker Pi 1.5.2 looks for anywhere in a key before applying its own Claude Code imitation. */
const subscriptionMarker = "sk-ant-oat";

/**
 * The internal Anthropic proxy: an `http(s)` origin without credentials, path, query or fragment. The proxy owns the
 * subscription login; this service only knows its address and shared key.
 */
function proxyUrl(value: string | undefined): string {
    let url: URL;
    try {
        url = new URL(value ?? "");
    } catch {
        throw new Error("anthropic_proxy_url_invalid");
    }
    if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== "/"
    )
        throw new Error("anthropic_proxy_url_invalid");
    return url.origin;
}

/**
 * The shared key of the internal proxy. It travels as Pi's API key, so it must never look like a subscription token:
 * Pi would then add its own Claude Code imitation on top of the proxy's.
 */
function proxyKey(value: string | undefined): string {
    if (typeof value !== "string" || !/^[\x21-\x7e]{32,256}$/u.test(value) || value.includes(subscriptionMarker))
        throw new Error("anthropic_proxy_key_invalid");
    return value;
}

/**
 * Anthropic with exactly one installation credential. `PI_ANTHROPIC_AUTH=proxy` sends every request to the internal
 * subscription proxy with its shared key; otherwise only the API key. Neither reads a bearer, subscription token or
 * federation from the environment.
 */
function anthropicModels(env: NodeJS.ProcessEnv): ReturnType<typeof createModels> {
    // Compose passes unset variables as empty strings.
    const auth = env.PI_ANTHROPIC_AUTH || "api_key";
    if (auth === "proxy") {
        const baseUrl = proxyUrl(env.ANTHROPIC_PROXY_URL);
        const apiKey = proxyKey(env.ANTHROPIC_PROXY_KEY);
        const models = createModels({
            authContext: { env: () => Promise.resolve(undefined), fileExists: () => Promise.resolve(false) },
        });
        const anthropic = anthropicProvider();
        // Only the API key method remains, and it resolves only to the proxy. Without the OAuth method Pi can never
        // log in or refresh a subscription token here.
        models.setProvider({
            ...anthropic,
            auth: {
                apiKey: {
                    ...anthropic.auth.apiKey!,
                    resolve: async ({ signal }) => {
                        signal.throwIfAborted();
                        return { auth: { apiKey, baseUrl }, source: "anthropic proxy" };
                    },
                },
            },
        });
        return models;
    }
    if (auth !== "api_key") throw new Error("model_provider_not_supported");
    const key = env.ANTHROPIC_API_KEY;
    // Pi 1.5.2 treats the OAuth marker anywhere in a key as a subscription credential.
    if (typeof key !== "string" || !/^sk-ant-api[0-9]+-[A-Za-z0-9_-]+$/.test(key) || key.includes(subscriptionMarker)) {
        throw new Error("ANTHROPIC_API_KEY must be an Anthropic API key");
    }
    const models = createModels({
        authContext: {
            env: (name) => Promise.resolve(name === "ANTHROPIC_API_KEY" ? key : undefined),
            fileExists: () => Promise.resolve(false),
        },
    });
    models.setProvider(anthropicProvider());
    return models;
}

/**
 * Pi file of a DM or room revision for the configured provider. Anthropic starts and keeps its own history; the
 * OpenAI and Codex file is unchanged, so switching back resumes it as it was before the switch.
 */
export function conversationFile(folder: string, env: NodeJS.ProcessEnv = process.env): string {
    return path.join(folder, conversationFileName(env));
}

/** Every Pi file a DM or room revision can have, one per provider family. */
export const conversationFileNames = ["pi.sqlite", "pi-anthropic.sqlite"] as const;

/** Name of the configured provider's Pi file, recorded with each reserved turn. */
export function conversationFileName(env: NodeJS.ProcessEnv = process.env): (typeof conversationFileNames)[number] {
    return env.PI_PROVIDER === "anthropic" ? "pi-anthropic.sqlite" : "pi.sqlite";
}

/** The Pi file a reserved turn recorded; an unknown name never falls back to another file. */
export function recordedConversationFile(folder: string, name: string): string {
    if (!(conversationFileNames as readonly string[]).includes(name)) throw new Error("unsafe_pi_path");
    return path.join(folder, name);
}

/**
 * The Pi file of a delegated child, in the provider family of the parent turn that reserved it (`parentFile`, as
 * recorded for that turn). The OpenAI/Codex name is unchanged; an Anthropic child gets its own name, so a child
 * started under one provider is never opened by the other.
 */
export function childConversationFileName(id: string, parentFile: string): string {
    if (!/^[a-f0-9]{8}$/u.test(id)) throw new Error("invalid_child_id");
    if (parentFile === "pi.sqlite") return `child-${id}.sqlite`;
    if (parentFile === "pi-anthropic.sqlite") return `child-${id}-anthropic.sqlite`;
    throw new Error("unsafe_pi_path");
}

/** Providers whose parent and child resolve the same service credential without sharing mutable state. */
export const delegationProviders: readonly string[] = ["openai-codex", "anthropic"];

/** Resolve only the installation's explicitly selected provider and private credentials. */
export function createInstallationModels(
    env: NodeJS.ProcessEnv = process.env,
    ownedOnly = false,
): {
    models: ReturnType<typeof createModels>;
    provider: string;
} {
    const provider = env.PI_PROVIDER ?? "openai";
    if (provider === "anthropic") return { models: anthropicModels(env), provider };
    if (provider !== "openai" && provider !== "openai-codex") throw new Error("model_provider_not_supported");
    if (provider === "openai" && !env.OPENAI_API_KEY) throw new Error("model_not_configured");
    const models = createModels({
        credentials: provider === "openai-codex" ? ServiceCodexCredentials.fromEnv(env, ownedOnly) : undefined,
        authContext: { env: (name) => Promise.resolve(env[name]), fileExists: () => Promise.resolve(false) },
    });
    if (provider === "openai-codex") {
        const codex = openaiCodexProvider();
        models.setProvider({
            ...codex,
            auth: { ...codex.auth, oauth: { ...codex.auth.oauth!, refresh: refreshServiceCodex } },
        });
    } else {
        models.setProvider(openaiProvider());
    }
    return { models, provider };
}

const credentialFailures = new Set([
    "model_not_configured",
    "model_credential_invalid",
    "model_credential_refresh_failed",
    "anthropic_proxy_url_invalid",
    "anthropic_proxy_key_invalid",
]);

/** The fixed configuration or credential code of a failed turn, for the operator log. Never returns provider text. */
export function credentialFailureCode(error: unknown): string | undefined {
    if (!(error instanceof Error)) return undefined;
    const code = error.message.split(": ").at(-1);
    return code && credentialFailures.has(code) ? code : undefined;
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

/** Inspect durable work without waking model generations, deferred fetches or tool checkpoints. */
export async function assertIdlePi(harness: Harness): Promise<void> {
    const inspection = await harness.inspect(BACKGROUND_CONTEXT);
    if (inspection.tasks.length || inspection.submissions.length) throw new Error("pi_execution_quarantined");
}

/** Read a deliverable reply from a terminal receipt in the pinned Pi 1.5.2 root conversation. */
export function finalPiAnswer(file: string, event: string, prompt: string): string | undefined {
    let db: DatabaseSync | undefined;
    try {
        if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
        db = new DatabaseSync(file, { readOnly: true });
        // Pi 1.5.2 mints the user entry then its submission on idle submit. The API runs one input
        // at a time. Prove the generation and its result are inside that input's interval, even
        // across tool calls; a terminal task alone may belong to an earlier or later request.
        const row = db
            .prepare(`SELECT a.record FROM submissions s
            JOIN entries u ON u.id=json_extract(s.record,'$.entry') AND u.conversation_id=s.conversation_id
            JOIN entries a ON a.id=json_extract(s.record,'$.answer') AND a.conversation_id=s.conversation_id
            JOIN tasks t ON t.id=json_extract(a.record,'$.byTaskId') AND t.conversation_id=s.conversation_id
            WHERE s.conversation_id=1 AND s.request_id=? AND s.status='done'
            AND json_type(s.record,'$.entry')='integer' AND json_type(s.record,'$.answer')='integer'
            AND json_type(a.record,'$.byTaskId')='integer'
            AND u.id+1=s.id AND s.id<t.id AND t.id<a.id AND u.commit_seq<a.commit_seq
            AND NOT EXISTS (SELECT 1 FROM submissions x WHERE x.conversation_id=s.conversation_id
                AND x.id<>s.id AND (x.id BETWEEN s.id AND a.id OR json_extract(x.record,'$.entry')=u.id
                    OR json_extract(x.record,'$.answer')=a.id))
            AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.conversation_id=s.conversation_id
                AND e.id<>u.id AND e.id<>a.id AND e.commit_seq BETWEEN u.commit_seq AND a.commit_seq
                AND (json_extract(e.record,'$.kind')='pi.user' OR (json_extract(e.record,'$.kind')='pi.assistant'
                    AND json_extract(e.record,'$.model[0].stopReason') IS NOT 'toolUse')))
            AND t.kind='"pi.generation"' AND t.status='terminal' AND t.background=0 AND t.abort_requested=0
            AND json_extract(t.record,'$.id')=t.id AND json_extract(t.record,'$.conversationId')=t.conversation_id
            AND json_extract(t.record,'$.kind')='pi.generation' AND json_extract(t.record,'$.version')=2
            AND json_type(t.record,'$.background')='false' AND json_type(t.record,'$.abortRequested')='false'
            AND json_extract(t.record,'$.state.status')='terminal' AND json_extract(t.record,'$.state.outcome.status')='completed'
            AND json_type(t.record,'$.state.outcome.result.entryId')='integer'
            AND json_extract(t.record,'$.state.outcome.result.entryId')=a.id
            AND (SELECT count(*) FROM submissions WHERE conversation_id=1 AND request_id=s.request_id)=1
            AND json_extract(s.record,'$.requestId')=? AND json_extract(s.record,'$.type')='input'
            AND json_extract(s.record,'$.status')='done' AND json_extract(s.record,'$.id')=s.id
            AND json_extract(s.record,'$.conversationId')=1 AND json_extract(u.record,'$.conversationId')=1
            AND json_extract(u.record,'$.id')=u.id AND json_extract(u.record,'$.kind')='pi.user'
            AND json_array_length(u.record,'$.model')=1 AND json_extract(u.record,'$.model[0].role')='user'
            AND json_extract(u.record,'$.model[0].content')=? AND json_extract(a.record,'$.kind')='pi.assistant'
            AND json_extract(a.record,'$.id')=a.id AND json_extract(a.record,'$.conversationId')=1`)
            .get(JSON.stringify(event), event, prompt);
        if (!row) return assemblyFailureReply(db, event, prompt);
        if (typeof row.record !== "string") return;
        const { model } = JSON.parse(row.record);
        if (!Array.isArray(model)) return;
        const text: string[] = [];
        for (const message of model) {
            if (
                message.role !== "assistant" ||
                !Array.isArray(message.content) ||
                !["stop", "length"].includes(message.stopReason)
            )
                return;
            const parts: string[] = [];
            for (const part of message.content) {
                if (part.type !== "text") continue;
                if (typeof part.text !== "string") return;
                parts.push(part.text);
            }
            if (parts.join("")) text.push(parts.join(""));
        }
        return text.join("\n") || undefined;
    } catch {
        // Missing schema or incomplete/corrupt record: never infer an answer or resubmit the request.
        return undefined;
    } finally {
        db?.close();
    }
}

/** The failed generation appends its local error and settles the input together. A provider's error
 * text can match the code, so require the dispatch-origin diagnostic and the reserved event and prompt.
 */
function assemblyFailureReply(db: DatabaseSync, event: string, prompt: string): string | undefined {
    const matches = db
        .prepare(`
        SELECT a.id FROM submissions s
        JOIN entries u ON u.id=json_extract(s.record,'$.entry') AND u.conversation_id=s.conversation_id
        JOIN entries a ON a.conversation_id=s.conversation_id AND a.id>s.id AND a.commit_seq>u.commit_seq
        JOIN tasks t ON t.id=json_extract(a.record,'$.byTaskId') AND t.conversation_id=s.conversation_id
        WHERE s.conversation_id=1 AND s.request_id=$request AND s.status='unanswered'
        AND json_extract(s.record,'$.id')=s.id AND json_extract(s.record,'$.conversationId')=1
        AND json_extract(s.record,'$.requestId')=$event AND json_extract(s.record,'$.type')='input'
        AND json_extract(s.record,'$.status')='unanswered' AND json_extract(s.record,'$.reason')='model_error'
        AND json_extract(s.record,'$.detail')=$code AND u.id+1=s.id
        AND json_extract(u.record,'$.id')=u.id AND json_extract(u.record,'$.conversationId')=1
        AND json_extract(u.record,'$.kind')='pi.user' AND json_array_length(u.record,'$.model')=1
        AND json_extract(u.record,'$.model[0].role')='user' AND json_extract(u.record,'$.model[0].content')=$prompt
        AND t.id>s.id AND t.id<a.id AND t.kind='"pi.generation"' AND t.status='terminal'
        AND t.background=0 AND t.abort_requested=0
        AND json_extract(t.record,'$.id')=t.id AND json_extract(t.record,'$.conversationId')=1
        AND json_extract(t.record,'$.kind')='pi.generation' AND json_extract(t.record,'$.version')=2
        AND json_extract(t.record,'$.state.status')='terminal' AND json_extract(t.record,'$.state.outcome.status')='failed'
        AND json_extract(t.record,'$.state.outcome.error.message')=$code
        AND json_extract(t.record,'$.state.outcome.error.detail.reason')='model_error'
        AND json_extract(a.record,'$.id')=a.id AND json_extract(a.record,'$.conversationId')=1
        AND json_extract(a.record,'$.kind')='pi.assistant' AND json_array_length(a.record,'$.model')=1
        AND json_extract(a.record,'$.model[0].role')='assistant' AND json_extract(a.record,'$.model[0].stopReason')='error'
        AND json_extract(a.record,'$.model[0].errorMessage')=$code AND json_array_length(a.record,'$.model[0].content')=0
        AND json_extract(a.record,'$.model[0].diagnostics[0].type')=$diagnostic
        AND json_extract(a.record,'$.model[0].diagnostics[0].details.eventId')=$event
        AND (SELECT count(*) FROM submissions WHERE conversation_id=1 AND request_id=s.request_id)=1
        AND NOT EXISTS (SELECT 1 FROM submissions x WHERE x.conversation_id=1 AND x.id<>s.id
            AND (x.id BETWEEN s.id AND a.id OR json_extract(x.record,'$.entry')=u.id))
        AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.conversation_id=1 AND e.id>u.id AND e.id<a.id
            AND json_extract(e.record,'$.kind')='pi.user')
        LIMIT 2
    `)
        .all({
            request: JSON.stringify(event),
            event,
            prompt,
            code: instructionsUnavailable,
            diagnostic: instructionsUnavailableDiagnostic,
        });
    return matches.length === 1 ? turnFailureReply(new Error(instructionsUnavailable)) : undefined;
}

/**
 * Tools of one Pi file: the machine tools with a workspace, and `delegate` only for a DM bound to a factory. Room
 * conversations pass neither, so they never get either.
 */
export function createConversationRegistry(
    workspace?: { machine: FirecrackerMachine; record: (callId: string, file: MachineArtifact) => void },
    delegation?: DelegationBinding,
): Registry {
    const registry = createRegistry();
    if (workspace) registry.install(createMachineTools(workspace.machine, workspace.record));
    if (delegation) registry.install(createDelegationExtension(delegation));
    return registry;
}

/**
 * Instructions of a DM or room conversation; a bound factory adds one paragraph about `delegate`, and `artifacts`
 * one about HTML artifacts, which needs the workspace's `write_file`.
 */
export function conversationInstructions(
    name: string,
    description: string,
    workspace: boolean,
    factory?: ResolvedFactory,
    artifacts = false,
): string {
    return (
        `Your name is ${name}. ${description} Reply in the user's language. ` +
        (workspace
            ? "Use the provided tools for all files and machine operations. Never claim a file was created or read without a successful tool result. File tools automatically attach the actual file to the DM. Your workspace is private to you and persists across machine restarts." +
              (artifacts ? ARTIFACT_INSTRUCTIONS : "")
            : "") +
        (factory ? delegationInstructions(factory) : "")
    );
}

/** Durable Pi conversation with the installation's explicitly configured model. */
export class PiConversation {
    private readonly harness: Harness;
    private readonly authorize?: () => Promise<void>;
    private readonly usage?: ConversationUsage;
    private readonly soulPrototype?: SoulDispatchPrototype;
    private prepare?: () => Promise<unknown>;

    public constructor(
        harness: Harness,
        authorize?: () => Promise<void>,
        prepare?: () => Promise<unknown>,
        usage?: ConversationUsage,
        soulPrototype?: SoulDispatchPrototype,
    ) {
        this.usage = usage;
        this.soulPrototype = soulPrototype;
        this.prepare = prepare;
        this.harness = harness;
        this.authorize = authorize;
    }

    public static async open(
        path: string,
        name: string,
        description: string,
        modelId: string,
        workspace?: {
            prepare?: () => Promise<void>;
            machine: FirecrackerMachine;
            record: (callId: string, file: MachineArtifact) => void;
        },
        authorize?: () => Promise<void>,
        installation = createInstallationModels,
        usage?: ConversationUsage,
        delegation?: DelegationBinding,
        childTurns?: number,
        soulPrototype?: SoulDispatchPrototype,
    ): Promise<PiConversation> {
        await authorize?.();
        const { models, provider } = installation(undefined, !!(delegation || childTurns));
        // Codex needs its own OAuth store (checked by the resolver); Anthropic resolves the proxy or API key from env.
        if ((delegation || childTurns) && !delegationProviders.includes(provider))
            throw new Error("delegation_requires_service_codex");
        if (!models.getModel(provider, modelId)) throw new Error("model_not_supported");
        const registry = createRegistry();
        if (usage) for (const installed of models.getProviders()) usage.observe(models, installed.id);
        if (workspace)
            registry.install(
                createMachineTools(workspace.machine, workspace.record, (task, callId) => usage?.invoked(task, callId)),
            );
        if (delegation)
            registry.install(
                createDelegationExtension({
                    ...delegation,
                    runChild:
                        delegation.runChild ??
                        (async () => {
                            throw new Error("child_runner_unavailable");
                        }),
                    invoked: (task, call) => usage?.invoked(task, call),
                }),
            );
        if (authorize) guardRoomModels(models, authorize);
        const soul = childTurns === undefined ? soulPrototype : undefined;
        soul?.install(models);
        if (childTurns) await authorize?.();
        const harness = await Harness.open(await openNodeSqliteStorage(path), { models, registry }, BACKGROUND_CONTEXT);
        const artifacts = artifactInstructionsEnabled();
        try {
            // submit(), wait() and abort() can all start the whole scheduler. Never expose a dirty harness.
            await assertIdlePi(harness);
            if (!(await models.getAuth(provider))) throw new Error("model_not_configured");
            const root = await harness.root(BACKGROUND_CONTEXT, {
                agent: {
                    model: { provider, modelId },
                    instructions: conversationInstructions(name, description, !!workspace, undefined, artifacts),
                    maxTurns: childTurns ?? (workspace ? 8 : 4),
                },
            });
            // root() applies its options only to a new conversation. Never run Anthropic over another provider's history.
            if (provider === "anthropic" && (await root.agent(BACKGROUND_CONTEXT)).model?.provider !== provider)
                throw new Error("model_mismatch_existing_conversation");
            if (delegation) {
                // root(options) leaves existing :5 configuration untouched. Capture that exact persisted value
                // once per activation, before configure() can replace anything (including the model).
                const db = new DatabaseSync(path);
                try {
                    db.exec(`BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS factory_root_baselines(id INTEGER PRIMARY KEY,document_id INTEGER NOT NULL,content TEXT NOT NULL);
                        CREATE TABLE IF NOT EXISTS factory_root_restored(id INTEGER PRIMARY KEY)`);
                    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='factory_instruction_pairs'").get())
                        throw new Error("factory_origin_unknown");
                    if (
                        !db
                            .prepare(
                                "SELECT 1 FROM factory_root_baselines WHERE id NOT IN (SELECT id FROM factory_root_restored)",
                            )
                            .get()
                    ) {
                        const rows = db
                            .prepare(
                                `SELECT r.* FROM documents d JOIN document_revisions r ON r.document_id=d.id WHERE d.kind='"pi.agent"' AND d.scope_kind='conversation' AND d.owner_id=1 AND d.retired_at IS NULL ORDER BY r.seq DESC`,
                            )
                            .all();
                        const current = rows[0];
                        if (
                            new Set(rows.map((r) => r.document_id)).size !== 1 ||
                            current.kind !== "base" ||
                            current.version !== 1 ||
                            typeof current.content !== "string"
                        )
                            throw new Error("factory_origin_unknown");
                        db.prepare("INSERT INTO factory_root_baselines(document_id,content) VALUES (?,?)").run(
                            current.document_id,
                            current.content,
                        );
                    }
                    db.exec("COMMIT");
                } finally {
                    db.close();
                }
            }
            if (delegation || childTurns) {
                // Only a conversation that started with the artifact paragraph keeps it: reconfiguring an existing DM
                // never adds it, so the owner asks for artifacts there explicitly.
                const keepArtifacts =
                    artifacts && !!(await root.agent(BACKGROUND_CONTEXT)).instructions?.includes(ARTIFACT_INSTRUCTIONS);
                // root(options) initializes only a new root. Rebind the effective model on existing DMs.
                await root.configure(
                    {
                        model: { provider, modelId },
                        instructions: conversationInstructions(
                            name,
                            description,
                            !!workspace,
                            delegation?.factory,
                            keepArtifacts,
                        ),
                        ...(childTurns ? { extensions: [], tools: [], modelTools: [], maxTurns: childTurns } : {}),
                    },
                    BACKGROUND_CONTEXT,
                );
            }
            await authorize?.();
            // The reconciled turn starts scheduling through submit(), never on open.
            return new PiConversation(
                harness,
                authorize,
                workspace ? (workspace.prepare ?? (() => workspace.machine.ensure())) : undefined,
                usage,
                soul,
            );
        } catch (error) {
            await harness.close(BACKGROUND_CONTEXT);
            throw error;
        }
    }

    public async reply(eventId: string, text: string): Promise<string> {
        await this.authorize?.();
        // Machine preparation is also an external effect: only run it after the API execution claim.
        if (this.prepare) {
            await this.prepare();
            this.prepare = undefined;
        }
        const root = await this.harness.root(BACKGROUND_CONTEXT);
        await this.authorize?.();
        this.usage?.begin(eventId);
        const buildsBefore = this.soulPrototype?.failedBuilds;
        this.soulPrototype?.begin(eventId);
        const submission = await root.submit({ type: "input", requestId: eventId, content: text }, BACKGROUND_CONTEXT);
        const settled = await submission.wait(BACKGROUND_CONTEXT);
        if (
            this.soulPrototype?.failedBuilds !== buildsBefore &&
            settled.status === "unanswered" &&
            settled.reason === "model_error" &&
            settled.detail === instructionsUnavailable
        )
            throw new Error(instructionsUnavailable);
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
