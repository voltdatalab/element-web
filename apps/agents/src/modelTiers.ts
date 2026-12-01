/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import type { ModelTier } from "./factoryTypes.ts";

/** The service's model for each factory tier it overrides; tiers left out use `PI_MODEL`. */
export type ModelTiers = Readonly<Partial<Record<ModelTier, string>>>;

const TIERS: readonly ModelTier[] = ["orchestrator", "hard", "simple", "search"];

/** A model id as the Pi catalogs write them. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

/** A tier setting is invalid. The message carries only the code, never the configured value. */
export class ModelTiersError extends Error {
    public readonly code: "model_tiers_invalid" | "model_not_supported";

    public constructor(code: "model_tiers_invalid" | "model_not_supported") {
        super(code);
        this.name = "ModelTiersError";
        this.code = code;
    }
}

/**
 * Read `PI_MODEL_TIERS`: a JSON object from tier (`orchestrator`, `hard`, `simple`, `search`) to a model id of the
 * service's own provider, for example `{"hard":"claude-sonnet-5-5"}`. Unset or empty means every tier uses
 * `PI_MODEL`. The factory manifests' `<provider> <model>` entries are not read: the service decides.
 */
export function readModelTiers(env: NodeJS.ProcessEnv = process.env): ModelTiers {
    const raw = env.PI_MODEL_TIERS;
    if (raw === undefined || raw === "") return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new ModelTiersError("model_tiers_invalid");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new ModelTiersError("model_tiers_invalid");
    const tiers: Partial<Record<ModelTier, string>> = {};
    for (const [tier, model] of Object.entries(parsed)) {
        if (!(TIERS as readonly string[]).includes(tier) || typeof model !== "string" || !MODEL_ID.test(model))
            throw new ModelTiersError("model_tiers_invalid");
        tiers[tier as ModelTier] = model;
    }
    return tiers;
}

/** Refuse at startup any tier model the configured provider's catalog does not have. */
export function assertTierModels(tiers: ModelTiers, known: (model: string) => boolean): void {
    for (const model of Object.values(tiers)) if (!known(model)) throw new ModelTiersError("model_not_supported");
}

/** The model a child of `tier` runs on: its configured tier, else the service model. */
export function tierModel(tiers: ModelTiers | undefined, tier: string, fallback: string): string {
    return (TIERS as readonly string[]).includes(tier) ? (tiers?.[tier as ModelTier] ?? fallback) : fallback;
}
