/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";
import { AssistantEntry, configure, defineExtension, defineTool, LiveDoc } from "@earendil-works/pi-durable";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import type { FactoryRole, FactoryStation, ResolvedFactory } from "./factoryTypes.ts";
import type { AgentStore } from "./store.ts";

/** Longest objective, input item and expected evidence accepted, in characters, and most input items. */
const MAX_OBJECTIVE = 2000;
const MAX_INPUT = 4000;
const MAX_INPUTS = 8;
const MAX_EVIDENCE = 1000;
/** Longest objective shown to the owner in the approval notice, in code points. */
const MAX_PREVIEW = 300;

/** What the DM conversation of an orchestrator needs to delegate: its agent, its factory and the service store. */
export interface DelegationBinding {
    readonly agentId: string;
    /** The factory loaded at startup; every delegation records its hash. */
    readonly factory: ResolvedFactory;
    readonly store: Pick<AgentStore, "claimDelegation" | "delegation" | "delegationChild" | "finishDelegation">;
}

/** Validated `delegate` arguments, the only content a child receives. */
export interface DelegateArgs {
    readonly role: string;
    readonly station: string;
    readonly objective: string;
    readonly inputs: readonly string[];
    readonly evidence: string;
}

const text = (maxLength: number): { type: "string"; minLength: 1; maxLength: number } => ({
    type: "string",
    minLength: 1,
    maxLength,
});
const PARAMETERS = {
    type: "object",
    properties: {
        role: { ...text(32), description: "Role id from the factory." },
        station: { ...text(32), description: "Station id from the factory that this task belongs to." },
        objective: { ...text(MAX_OBJECTIVE), description: "The self-contained result the specialist must produce." },
        inputs: {
            type: "array",
            maxItems: MAX_INPUTS,
            items: text(MAX_INPUT),
            description: "Only the material the specialist needs; it sees nothing else of this conversation.",
        },
        evidence: { ...text(MAX_EVIDENCE), description: "The evidence the specialist must return with the result." },
    },
    required: ["role", "station", "objective", "inputs", "evidence"],
    additionalProperties: false,
};

/** Roles this stage can create: temporary and without isolation, in manifest order. */
function delegableRoles(factory: ResolvedFactory): string[] {
    return Object.entries(factory.roles)
        .filter(([, role]) => role.kind === "temporary" && role.isolation === "none")
        .map(([id]) => id);
}

/** Code points of a text, so the owner sees the same count whatever the script. */
function length(value: string): number {
    return [...value].length;
}

/** The objective as one line: control and format characters become spaces, then it is cut to `MAX_PREVIEW`. */
function preview(objective: string): string {
    const line = objective
        .replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
        .replaceAll(/\s+/g, " ")
        .trim();
    return [...line].slice(0, MAX_PREVIEW).join("");
}

/** Paragraph added to the DM instructions of a bound orchestrator. */
export function delegationInstructions(factory: ResolvedFactory): string {
    return (
        ` You coordinate factory ${factory.factory}. Use the delegate tool to hand a self-contained task to a temporary ` +
        `specialist. Roles: ${delegableRoles(factory).join(", ")}. Stations: ${factory.stations.map((s) => s.id).join(", ")}. ` +
        "The specialist sees only the objective, inputs and evidence you pass. The service decides: a refusal is final " +
        "for that call, and pending_owner_approval means the owner must approve in this DM before you call again."
    );
}

/** Instructions of a child: its role's purpose and the rules of a child, nothing of the parent. */
function childInstructions(roleId: string, role: FactoryRole): string {
    return (
        `You are a temporary specialist with the role ${roleId}. ${role.purpose} ` +
        "Reply only with the result and the evidence the brief asks for. You have no tools and cannot delegate."
    );
}

/** The child's only input, serialized by the service from the validated arguments. */
function brief(args: DelegateArgs): string {
    return `Delegated task brief (JSON):\n${canonical(args)}`;
}

function canonical(args: DelegateArgs): string {
    const { role, station, objective, inputs, evidence } = args;
    return JSON.stringify({ role, station, objective, inputs, evidence }, null, 2);
}

function output(value: string, isError = false): ToolExecutionResult {
    return { output: [{ type: "text", text: value }], ...(isError ? { isError } : {}) };
}

/** A refusal for the model: a stable code and nothing created. */
function refused(code: string): ToolExecutionResult {
    return output(`delegation_refused ${code}`, true);
}

/** A child that ran and ended without a usable answer. */
function failed(code: string): ToolExecutionResult {
    return output(`delegation_failed ${code}`, true);
}

/** Stable codes of the policy checks the service runs before anything is recorded. */
export type DelegationPolicyRefusal =
    | "depth_exceeded"
    | "invalid_arguments"
    | "unknown_role"
    | "persistent_not_supported"
    | "isolation_unavailable"
    | "unknown_station"
    | "role_station_mismatch";

/** Result of the manifest checks of one call. */
export type DelegationCheck =
    | { readonly ok: false; readonly code: DelegationPolicyRefusal }
    | {
          readonly ok: true;
          readonly args: DelegateArgs;
          readonly role: FactoryRole;
          readonly station: FactoryStation;
          readonly needsOwner: boolean;
      };

function isText(value: unknown, max: number): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= max;
}

function readArgs(raw: unknown): DelegateArgs | undefined {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const { role, station, objective, inputs, evidence, ...extra } = raw as Record<string, unknown>;
    if (Object.keys(extra).length > 0) return undefined;
    if (!isText(role, 32) || !isText(station, 32) || !isText(objective, MAX_OBJECTIVE)) return undefined;
    if (!isText(evidence, MAX_EVIDENCE) || !Array.isArray(inputs) || inputs.length > MAX_INPUTS) return undefined;
    if (!inputs.every((item) => isText(item, MAX_INPUT))) return undefined;
    return { role, station, objective, inputs: [...inputs], evidence };
}

/**
 * The service's manifest checks, fail-closed and in this order: only a top-level conversation delegates; the
 * arguments are well formed; the role exists, is temporary and needs no isolation this stage lacks; the station
 * exists and, when it names a role, names this one. Limits and the owner's OK are checked afterwards against the store.
 */
export function checkDelegation(factory: ResolvedFactory, raw: unknown, depth: number): DelegationCheck {
    if (depth !== 1) return { ok: false, code: "depth_exceeded" };
    const args = readArgs(raw);
    if (!args) return { ok: false, code: "invalid_arguments" };
    // Own keys only, so `constructor` and other inherited names are not roles.
    if (!Object.hasOwn(factory.roles, args.role)) return { ok: false, code: "unknown_role" };
    const role = factory.roles[args.role];
    if (role.kind === "persistent") return { ok: false, code: "persistent_not_supported" };
    if (role.isolation !== "none") return { ok: false, code: "isolation_unavailable" };
    const station = factory.stations.find((item) => item.id === args.station);
    if (!station) return { ok: false, code: "unknown_station" };
    // A station that names its role accepts only that role.
    if (station.role !== undefined && station.role !== args.role) return { ok: false, code: "role_station_mismatch" };
    return { ok: true, args, role, station, needsOwner: station.needs === "owner" || role.create_needs === "owner" };
}

/** The `delegate` tool, authorized by the service against the bound factory. */
export function createDelegationExtension(binding: DelegationBinding): ReturnType<typeof defineExtension> {
    const { agentId, factory, store } = binding;
    const delegate = defineTool({
        name: "delegate",
        description:
            "Delegate a self-contained task to a temporary specialist of your factory and get its answer back. " +
            "The specialist sees only these arguments.",
        parameters: PARAMETERS,
        replay: "safe",
        executionMode: "sequential",
        callers: ["model"],
        execute: async (raw: unknown, api, context) => {
            // A conversation owned by a task is a child; only the DM itself may delegate.
            const record = await api.commit((tx) => tx.conversation(api.conversationId), context);
            const checked = checkDelegation(factory, raw, record?.owner ? 2 : 1);
            if (!checked.ok) return refused(checked.code);
            const { args, role, station, needsOwner } = checked;
            const live = await api.snapshot(LiveDoc, api.conversationId, context);
            const input = live?.run?.inputs[0];
            const submission = input && (await api.commit((tx) => tx.submission(input), context));
            const requestEventId = submission?.requestId;
            if (!requestEventId) return refused("turn_unknown");
            const claim = store.claimDelegation({
                agentId,
                id: createHash("sha256").update(`${agentId}:${api.taskId}`).digest("hex").slice(0, 8),
                requestEventId,
                taskId: String(api.taskId),
                factoryId: factory.factory,
                factoryHash: factory.hash,
                role: args.role,
                station: station.id,
                modelTier: role.model,
                argsSha256: createHash("sha256").update(canonical(args)).digest("hex"),
                needsOwner,
                preview: preview(args.objective),
                inputsChars: args.inputs.reduce((total, item) => total + length(item), 0),
                evidenceChars: length(args.evidence),
                maxChildrenPerRequest: factory.limits.max_children_per_request,
                maxParallelChildren: factory.limits.max_parallel_children,
            });
            // A child this call started may be running again after a restart; a cancel or a factory change ends it.
            const abortChildren = async (): Promise<void> => {
                const owned = await api.commit((tx) => tx.scanConversations({ ownerTaskId: api.taskId }, 1), context);
                for (const item of owned.items) await (await api.conversation(item.id, context))?.abort(context);
            };
            // The store, not the in-memory abort, decides whether a child's work may still reach the model.
            const stopped = (id: string): "delegation_aborted" | "factory_changed" | undefined => {
                const state = store.delegation(agentId, id)?.state;
                if (state === "aborted") return "delegation_aborted";
                if (state === "refused") return "factory_changed";
                return undefined;
            };
            if (claim.kind === "refused") {
                if (claim.code === "factory_changed" || claim.code === "delegation_aborted") await abortChildren();
                return refused(claim.code);
            }
            if (claim.kind === "awaiting_owner") return output(`pending_owner_approval ${claim.delegation.id}`);
            const delegation = claim.delegation;
            const model = (await api.agent(context)).model;
            const child = await api.commit(async (tx) => {
                // The ownership index remembers the child, so a rerun after a restart reuses it.
                const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
                if (existing !== undefined) return existing.id;
                const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
                // A task-owned conversation starts as a copy of the DM's agent; replace everything it must not keep.
                await configure(tx, created.id, {
                    ...(model ? { model } : {}),
                    extensions: [],
                    tools: null,
                    modelTools: null,
                    instructions: childInstructions(args.role, role),
                    maxTurns: factory.limits.max_child_turns,
                });
                return created.id;
            }, context);
            store.delegationChild(agentId, delegation.id, String(child));
            const before = stopped(delegation.id);
            if (before) {
                await abortChildren();
                return refused(before);
            }
            const handle = (await api.conversation(child, context))!;
            const submitted = await handle.submit(
                { type: "input", content: brief(args), requestId: `delegate:${api.taskId}` },
                context,
            );
            const settled = await submitted.wait(context);
            const answer =
                settled.status === "done" && settled.type === "input"
                    ? await api.commit((tx) => tx.entry(AssistantEntry, settled.answer), context)
                    : undefined;
            const content = (answer?.model ?? [])
                .map((message) =>
                    message.role === "assistant"
                        ? message.content
                              .filter((part) => part.type === "text")
                              .map((part) => part.text)
                              .join("")
                        : "",
                )
                .filter(Boolean)
                .join("\n");
            // A transition that did not happen means the owner cancelled meanwhile: the child's text is dropped.
            if (!store.finishDelegation(agentId, delegation.id, content ? "done" : "failed")) {
                const after = stopped(delegation.id);
                if (after) {
                    await abortChildren();
                    return refused(after);
                }
            }
            if (settled.status !== "done" || settled.type !== "input") {
                return failed(`child_unanswered ${settled.status === "unanswered" ? settled.reason : "unknown"}`);
            }
            return content ? output(content) : failed("child_answer_empty");
        },
    });
    return defineExtension({ name: "factory-delegate", tools: [delegate] });
}
