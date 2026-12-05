/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import type { MatrixClient } from "matrix-js-sdk/src/matrix";

import { type SigningFailure, SESSION_ROUTE } from "../../AgentsWriteProof";
import { fetchAgentsApi } from "../../OpenIdGate";

export interface AgentSummary {
    id: string;
    name: string;
    owner: string;
    status: string;
    model: string | null;
    factory: string | null;
    createdBy: string | null;
    activeDelegations: number;
}

export interface AgentDetail {
    id: string;
    name: string;
    description: string;
    owner: string;
    status: string;
    createdAt: number | null;
    createdBy: string | null;
    model: {
        provider: string;
        coordinator: string;
        tiers: Record<string, string>;
        authMode: string;
        accountLabel: string | null;
        used: { day: string; provider: string; model: string }[];
    } | null;
    factory: { id: string; hash: string; manifests: string[] } | null;
}

export interface AgentDelegation {
    id: string;
    role: string;
    station: string;
    tier: string;
    state: string;
    waitingForApproval: boolean;
    createdAt: number | null;
    finishedAt: number | null;
    preview: string;
    task: string | null;
}

export class AgentsCenterError extends Error {
    public constructor(
        public readonly code: string,
        public readonly signingFailure?: SigningFailure,
    ) {
        super(code);
    }

    public static async from(response: Response, signingFailure?: SigningFailure): Promise<AgentsCenterError> {
        const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
        return new AgentsCenterError(typeof body?.error === "string" ? body.error : "request_failed", signingFailure);
    }
}

/** One page's short service session, kept in memory and renewed when the server no longer recognizes it. */
export class AgentsCenterApi {
    private session?: { token: string; expiresAt: number };

    public constructor(private readonly matrix: MatrixClient) {}

    private async exchange(signal: AbortSignal): Promise<string> {
        const { response, signingFailure } = await fetchAgentsApi(this.matrix, SESSION_ROUTE, { body: "", signal });
        if (!response.ok) throw await AgentsCenterError.from(response, signingFailure);
        const body = (await response.json()) as { session: string; expiresIn: number; userId: string };
        if (
            !/^eas1_[A-Za-z0-9_-]{43}$/.test(body.session) ||
            !(body.expiresIn > 0) ||
            body.userId !== this.matrix.getSafeUserId()
        ) {
            throw new AgentsCenterError("invalid_response");
        }
        signal.throwIfAborted();
        this.session = { token: body.session, expiresAt: Date.now() + body.expiresIn * 1000 };
        return body.session;
    }

    private async read<T>(path: string, signal: AbortSignal): Promise<T> {
        const read = (token: string): Promise<Response> =>
            fetch(path, {
                headers: { Authorization: `Bearer ${token}` },
                redirect: "error",
                signal,
            });
        const active = this.session;
        const token = active && active.expiresAt > Date.now() ? active.token : await this.exchange(signal);
        let response = await read(token);
        if (response.status === 401) {
            this.session = undefined;
            response = await read(await this.exchange(signal));
        }
        if (!response.ok) throw await AgentsCenterError.from(response);
        return response.json() as Promise<T>;
    }

    public async agents(signal: AbortSignal): Promise<AgentSummary[]> {
        const result = await this.read<{ agents: AgentSummary[] }>("/clawdia/agents", signal);
        return result.agents;
    }

    public agent(id: string, signal: AbortSignal): Promise<AgentDetail> {
        return this.read(`/clawdia/agents/${encodeURIComponent(id)}`, signal);
    }

    public async delegations(id: string, signal: AbortSignal): Promise<AgentDelegation[]> {
        const result = await this.read<{ delegations: AgentDelegation[] }>(
            `/clawdia/agents/${encodeURIComponent(id)}/delegations`,
            signal,
        );
        return result.delegations;
    }
}
