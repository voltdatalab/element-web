/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { FactoryManifestError, ID_PATTERN, loadFactory } from "./FactoryManifest.ts";
import type { ResolvedFactory } from "./factoryTypes.ts";
import { ModelTiersError } from "./modelTiers.ts";

/** Agent ids the store creates (`randomUUID()`). */
const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Delegation settings read once at startup. Off by default; when on, maps an orchestrator agent to its factory. */
export type DelegationConfig =
    | { readonly enabled: false }
    | { readonly enabled: true; readonly bindings: ReadonlyMap<string, string> };

/** A delegation setting is invalid. The message carries only the code, never the configured value. */
export class DelegationConfigError extends Error {
    public readonly code: "delegation_bindings_invalid";

    public constructor(code: "delegation_bindings_invalid") {
        super(code);
        this.name = "DelegationConfigError";
        this.code = code;
    }
}

/**
 * Read `ELEMENT_AGENTS_DELEGATION` (exactly `1` turns delegation on) and `ELEMENT_AGENTS_FACTORY_BINDINGS`, a JSON
 * object from agent id to factory id. The bindings are ignored while the feature is off.
 */
export function readDelegationConfig(env: NodeJS.ProcessEnv = process.env): DelegationConfig {
    if (env.ELEMENT_AGENTS_DELEGATION !== "1") return { enabled: false };
    const raw = env.ELEMENT_AGENTS_FACTORY_BINDINGS;
    const bindings = new Map<string, string>();
    if (raw === undefined || raw === "") return { enabled: true, bindings };
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new DelegationConfigError("delegation_bindings_invalid");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new DelegationConfigError("delegation_bindings_invalid");
    }
    for (const [agentId, factoryId] of Object.entries(parsed)) {
        if (!AGENT_ID.test(agentId) || typeof factoryId !== "string" || !ID_PATTERN.test(factoryId)) {
            throw new DelegationConfigError("delegation_bindings_invalid");
        }
        bindings.set(agentId, factoryId);
    }
    return { enabled: true, bindings };
}

/**
 * Load each bound factory once from `root` and map every bound agent to it. A running delegation records the hash of
 * the copy loaded here, so a later change to the files only applies after a restart.
 */
export async function loadDelegationFactories(
    config: Extract<DelegationConfig, { enabled: true }>,
    root: string,
): Promise<ReadonlyMap<string, ResolvedFactory>> {
    const loaded = new Map<string, ResolvedFactory>();
    const byAgent = new Map<string, ResolvedFactory>();
    for (const [agentId, factoryId] of config.bindings) {
        let factory = loaded.get(factoryId);
        if (!factory) {
            factory = await loadFactory(root, factoryId);
            loaded.set(factoryId, factory);
        }
        byAgent.set(agentId, factory);
    }
    return byAgent;
}

/** A log line for a delegation startup failure: codes and sanitized manifest paths only, never file or env content. */
export function describeStartupError(error: unknown): string | undefined {
    if (error instanceof DelegationConfigError) return error.code;
    if (error instanceof FactoryManifestError) return `factory_manifest_invalid ${error.code} ${error.path}`;
    if (error instanceof ModelTiersError) return error.code;
    // A provider switch with children still pending: drain the factory with the previous provider first.
    if (error instanceof Error && error.message === "delegation_provider_drain_required") return error.message;
    // A rollback handoff left pending: the fixed lines before this one say why.
    if (error instanceof Error && error.message === "sync_handoff_pending") return error.message;
    return undefined;
}
