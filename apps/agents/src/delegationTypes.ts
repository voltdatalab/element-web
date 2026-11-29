/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/**
 * Where a delegation stands. Only `awaiting_owner`, `approved` and `running` can still change; `refused` means the
 * service stopped it when it was resumed, with the code in `refusal`.
 */
export type DelegationState = "awaiting_owner" | "approved" | "running" | "done" | "failed" | "aborted" | "refused";

/** One delegation as the service stores it: policy and control data only, never the brief or the child's answer. */
export interface Delegation {
    /** Short stable id the owner types in `!clawdia aprovar <id>`. */
    readonly id: string;
    readonly agent_id: string;
    /** Matrix event of the owner message whose turn asked for the delegation. */
    readonly request_event_id: string;
    /** Tool call task that first asked for it. */
    readonly first_task_id: string;
    /** Tool call task that runs the child; set once it starts. */
    readonly task_id: string | null;
    readonly factory_id: string;
    /** Hash of the factory version the delegation was checked against. */
    readonly factory_hash: string;
    readonly role: string;
    readonly station: string;
    /** Model tier the role asks for; recorded only, the child runs on the service's model. */
    readonly model_tier: string;
    /** SHA-256 of the canonical arguments; a call with other arguments is another delegation. */
    readonly args_sha256: string;
    readonly needs_owner: number;
    readonly state: DelegationState;
    readonly child_conversation_id: string | null;
    readonly approval_event_id: string | null;
    /** Legacy objective preview. Never displayed; new requests leave it empty. */
    readonly preview: string;
    /** Total length of the inputs, in code points; the notice shows the size, never the content. */
    readonly inputs_chars: number;
    /** Length of the expected evidence, in code points. */
    readonly evidence_chars: number;
    /** Why the service refused a delegation it had accepted before, such as `factory_changed`. */
    readonly refusal: string | null;
}

/** What a `delegate` call asks the store to record or resume. */
export interface DelegationRequest {
    readonly agentId: string;
    readonly argumentsJson?: string;
    readonly id: string;
    readonly requestEventId: string;
    readonly taskId: string;
    readonly factoryId: string;
    readonly factoryHash: string;
    readonly role: string;
    readonly station: string;
    readonly modelTier: string;
    readonly argsSha256: string;
    readonly needsOwner: boolean;
    readonly preview: string;
    readonly inputsChars: number;
    readonly evidenceChars: number;
    readonly maxChildrenPerRequest: number;
    readonly maxParallelChildren: number;
}

/** Stable refusal codes of the store's part of the authorization. */
export type DelegationStoreRefusal =
    | "max_children_per_request"
    | "max_parallel_children"
    | "delegation_aborted"
    | "delegation_conflict"
    | "factory_changed"
    | "approval_turn_only";

/** Outcome of recording a `delegate` call. */
export type DelegationClaim =
    | { readonly kind: "refused"; readonly code: DelegationStoreRefusal }
    | { readonly kind: "awaiting_owner"; readonly delegation: Delegation }
    | { readonly kind: "run"; readonly delegation: Delegation };

/** An owner command about a delegation. */
export type DelegationCommandKind = "approve" | "deny" | "cancel" | "invalid";

/**
 * Which DM reply an owner command produces: the command applied, refused for the delegation's state, refused because
 * the delegation was recorded under another factory version, or (for a cancel) the closing answer of an approval turn
 * that had not run yet.
 */
export type DelegationReply = "applied" | "rejected" | "factory_changed" | "approval_closed";

/** Result of an owner command: applied, refused, or a repeat of the same event. */
export interface DelegationCommandResult {
    readonly outcome: "applied" | "rejected" | "factory_changed" | "duplicate";
    /** State before the command, when the delegation exists and the command is new. */
    readonly previous?: DelegationState;
}
