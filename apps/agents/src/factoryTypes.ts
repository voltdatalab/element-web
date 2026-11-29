/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/** Who must give the OK before a station acts or a role is created. */
export type Approver = "agent" | "owner";

/** What actually enforces a station: only agent care, the backend, CI or the owner. */
export type Enforcer = "agent" | "backend" | "ci" | "owner";

/** Whether a role lives for a single request or keeps its own identity. */
export type RoleKind = "temporary" | "persistent";

/** What a role may use. */
export type Capability = "text" | "workspace_files";

/** Minimum isolation a role requires, from weakest to strongest. */
export type Isolation = "none" | "container" | "microvm";

/** Model tier names a role may point at. */
export type ModelTier = "orchestrator" | "hard" | "simple" | "search";

/** One step of the path from request to delivery, after merging core and factory. */
export interface FactoryStation {
    readonly id: string;
    readonly do: string;
    readonly stop_when: string;
    readonly report?: string;
    readonly needs: Approver;
    readonly enforced_by: Enforcer;
    readonly role?: string;
    readonly max_rounds?: number;
    readonly checks?: readonly string[];
    readonly when_relevant?: string;
    readonly not_proof_of?: readonly string[];
}

/** A specialist the orchestrator may create. */
export interface FactoryRole {
    readonly kind: RoleKind;
    readonly purpose: string;
    readonly model: ModelTier;
    readonly capabilities: readonly Capability[];
    readonly isolation: Isolation;
    readonly create_needs: Approver;
    readonly may_delegate: false;
}

/** Delegation limits. */
export interface FactoryLimits {
    readonly max_depth: number;
    readonly max_children_per_request: number;
    readonly max_parallel_children: number;
    readonly max_child_turns: number;
}

/** A recurring proposal the orchestrator makes to the owner. */
export interface FactoryTrigger {
    readonly id: string;
    readonly do: string;
    readonly cadence: "weekly";
    readonly max_proposals: number;
    readonly needs: "owner";
    readonly output: string;
}

/** What the factory is for and which metrics must not get worse. */
export interface FactoryObjective {
    readonly outcome: string;
    readonly measure: string;
    readonly guards: readonly string[];
}

/** A policy statement and its interpretation. Public examples use synthetic data. */
export interface FactoryDecision {
    readonly id: string;
    readonly date: string;
    readonly said: string;
    readonly means: string;
}

/** A known gap between the contract and what is actually implemented. */
export interface FactoryGap {
    readonly id: string;
    readonly text: string;
}

/** Which changes or actions an area of risk covers. */
export interface RiskMatch {
    readonly paths?: readonly string[];
    readonly actions?: readonly string[];
}

/** An area where every change needs the owner's OK. */
export interface RiskArea {
    readonly id: string;
    readonly why: string;
    readonly evidence: string;
    readonly match: RiskMatch;
}

/** The risk map of a factory. */
export interface FactoryRisk {
    readonly version: number;
    readonly owner: string;
    readonly areas: readonly RiskArea[];
}

/** A factory after validating and merging core.yaml, factory.yaml and risk.yaml. Deeply frozen. */
export interface ResolvedFactory {
    readonly core_version: number;
    readonly factory: string;
    readonly owner: string;
    readonly as_of: string;
    readonly objective: FactoryObjective;
    readonly trivial: readonly string[];
    readonly models: Readonly<Record<ModelTier, string>>;
    readonly limits: FactoryLimits;
    readonly roles: Readonly<Record<string, FactoryRole>>;
    readonly stations: readonly FactoryStation[];
    readonly triggers: readonly FactoryTrigger[];
    readonly decisions: readonly FactoryDecision[];
    readonly gaps: readonly FactoryGap[];
    readonly risk: FactoryRisk;
    /** SHA-256 hex of the canonical JSON (sorted keys) of every other field. */
    readonly hash: string;
}

/** Stable codes carried by `FactoryManifestError`. */
export type FactoryErrorCode =
    | "unknown_key"
    | "missing_key"
    | "wrong_type"
    | "not_allowed"
    | "out_of_range"
    | "duplicate_id"
    | "yaml_syntax"
    | "yaml_duplicate_key"
    | "yaml_non_string_key"
    | "yaml_multiple_documents"
    | "yaml_anchor"
    | "yaml_tag"
    | "file_too_large"
    | "unsupported_version"
    | "extends_mismatch"
    | "owner_empty"
    | "owner_mismatch"
    | "invalid_factory_id"
    | "invalid_id"
    | "invalid_date"
    | "model_format"
    | "unknown_model_tier"
    | "unknown_role"
    | "isolation_too_weak"
    | "persistent_needs_owner"
    | "delegation_not_allowed"
    | "after_on_existing"
    | "after_unknown"
    | "remove_unknown"
    | "remove_with_fields"
    | "overrides_owner_gate"
    | "risk_match_empty"
    | "risk_factory_area_missing"
    | "risk_factory_area_uncovered"
    | "factory_id_mismatch"
    | "unsafe_file"
    | "empty_text"
    | "untrimmed_text"
    | "invalid_character"
    | "text_too_long"
    | "invalid_risk_path"
    | "invalid_risk_action"
    | "duplicate_item"
    | "empty_list"
    | "parallel_exceeds_children"
    | "manifest_unreadable"
    | "not_regular_file"
    | "file_changed"
    | "owner_not_visible"
    | "too_many_items"
    | "too_many_risk_areas";

/** The three manifest texts that make up one factory. */
export interface FactorySources {
    core: string;
    factory: string;
    risk: string;
}
