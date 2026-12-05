/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { coordinatorModels } from "./conversationUsage.ts";
import type { ResolvedFactory } from "./factoryTypes.ts";
import type { ModelTiers } from "./modelTiers.ts";
import type { AgentStore } from "./store.ts";

export interface CentralInstallation {
    provider: string;
    model: string;
    tiers: ModelTiers;
    authMode: string;
    accountLabel: string | null;
    factories?: ReadonlyMap<string, ResolvedFactory>;
}

/** Authorize all central reads by owner and select only fields of their public responses. */
export function centralRead(
    store: AgentStore,
    owner: string,
    url: string,
    installation?: CentralInstallation,
): unknown {
    // TODO(design-Q4): Workspace data will expand once areas and their permissions are defined.
    if (url === "/clawdia/workspace") return { userId: owner };
    const db = store.database;
    const [, , , id, section] = url.split("/");
    const summaries = `
        SELECT a.id, a.name, a.status, m.created_by AS createdBy,
            (SELECT count(*) FROM delegations d WHERE d.agent_id=a.id AND d.state IN ('awaiting_owner','approved','running'))
                AS activeDelegations
        FROM agents a LEFT JOIN agent_meta m ON m.agent_id=a.id
    `;
    if (url === "/clawdia/agents") {
        const rows = db.prepare(`${summaries} WHERE a.owner=? ORDER BY a.name, a.id`).all(owner);
        return {
            agents: rows.map((row) => ({
                ...row,
                model: installation?.model ?? null,
                factory: installation?.factories?.get(row.id as string)?.factory ?? null,
            })),
        };
    }
    const detail = db
        .prepare(`
        SELECT a.id, a.name, a.description, a.owner, a.status, m.created_at AS createdAt, m.created_by AS createdBy
        FROM agents a LEFT JOIN agent_meta m ON m.agent_id=a.id WHERE a.id=? AND a.owner=?
    `)
        .get(id, owner);
    if (!detail) return undefined;
    if (section === "delegations") {
        return {
            delegations: db
                .prepare(`
            SELECT d.id, d.role, d.station, d.model_tier AS tier, d.state, d.state='awaiting_owner' AS waitingForApproval,
                d.created_at AS createdAt, d.finished_at AS finishedAt, '' AS preview, w.args AS task
            FROM delegations d LEFT JOIN child_work w ON w.agent=d.agent_id AND w.id=d.id
            WHERE d.agent_id=? ORDER BY d.rowid DESC
        `)
                .all(id)
                .map((row) => ({ ...row, waitingForApproval: Boolean(row.waitingForApproval) })),
        };
    }

    const factory = installation?.factories?.get(id);
    return {
        ...detail,
        model: installation
            ? {
                  provider: installation.provider,
                  coordinator: installation.model,
                  tiers: {
                      orchestrator: installation.tiers.orchestrator ?? installation.model,
                      hard: installation.tiers.hard ?? installation.model,
                      simple: installation.tiers.simple ?? installation.model,
                      search: installation.tiers.search ?? installation.model,
                  },
                  authMode: installation.authMode,
                  accountLabel: installation.accountLabel,
                  // TODO(design-Q3): Historical usage has a day, not a timestamp. Show the observed DM models without guessing order.
                  used: coordinatorModels(db, id),
              }
            : null,
        // TODO(design-Q5): Show bundle identities, without returning the raw manifest documents.
        factory: factory
            ? {
                  id: factory.factory,
                  hash: factory.hash,
                  manifests: ["core.yaml", `${factory.factory}/factory.yaml`, `${factory.factory}/risk.yaml`],
              }
            : null,
    };
}
