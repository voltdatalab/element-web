/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import type { ActiveCredential, CredentialFile, LoginRequiredReason, Stamp } from "./CredentialFile.ts";
import type { RefreshOutcome } from "./piOAuth.ts";

/** Why no access token can be handed out. Fixed codes, safe to log and to return to the client. */
export type CredentialFailure =
    /** No login installed, or the login is spent: run `login`. */
    | "login_required"
    /** The refresh request provably never left the proxy (DNS, refused connection): retried on the next request. */
    | "refresh_unavailable"
    /** A refreshed token could not be made durable; it is not used. Restart after fixing the volume. */
    | "persist_failed"
    /** Another writer changed the credential file while the proxy runs; restart the proxy to load it. */
    | "credential_changed"
    /** The file could not be read or is not a valid private record. */
    | "credential_unreadable";

export class CredentialUnavailable extends Error {
    public readonly code: CredentialFailure;

    public constructor(code: CredentialFailure) {
        super(`anthropic_proxy_${code}`);
        this.code = code;
    }
}

type State =
    | { kind: "active"; credential: ActiveCredential; stamp: Stamp }
    | { kind: "login_required"; reason: LoginRequiredReason | "missing"; stamp: Stamp | null }
    | { kind: "failed"; code: Exclude<CredentialFailure, "login_required" | "refresh_unavailable"> };

export type Refresh = (
    credential: { access: string; refresh: string; expires: number },
    signal: AbortSignal,
) => Promise<RefreshOutcome>;

export interface CredentialManagerOptions {
    file: CredentialFile;
    refresh: Refresh;
    now?: () => number;
    /** Fixed events only (`refresh_ok`, `refresh_rejected`, ...); never tokens. */
    log?: (event: string) => void;
    refreshTimeoutMs?: number;
}

/**
 * The single owner of the subscription login inside the proxy process. Concurrent requests share one refresh; a new
 * token is written to disk before any request uses it; every refresh outcome other than success or a request proven
 * unsent fails closed and removes the old refresh token from the file, so it is never sent again.
 */
export class CredentialManager {
    private readonly file: CredentialFile;
    private readonly refreshToken: Refresh;
    private readonly now: () => number;
    private readonly log: (event: string) => void;
    private readonly refreshTimeoutMs: number;
    private state: State = { kind: "failed", code: "credential_unreadable" };
    private refreshing?: Promise<string>;

    public constructor(options: CredentialManagerOptions) {
        this.file = options.file;
        this.refreshToken = options.refresh;
        this.now = options.now ?? Date.now;
        this.log = options.log ?? (() => {});
        this.refreshTimeoutMs = options.refreshTimeoutMs ?? 30_000;
    }

    /** Load the file once at startup. The proxy is its only writer from here on. */
    public async load(): Promise<void> {
        try {
            const current = await this.file.read();
            if (!current) this.state = { kind: "login_required", reason: "missing", stamp: null };
            else if (current.record.state === "login_required")
                this.state = { kind: "login_required", reason: current.record.reason, stamp: current.stamp };
            else this.state = { kind: "active", credential: current.record, stamp: current.stamp };
        } catch {
            this.state = { kind: "failed", code: "credential_unreadable" };
        }
    }

    /** `ready`, or the fixed reason requests are refused. */
    public status(): "ready" | CredentialFailure {
        if (this.state.kind === "active") return "ready";
        return this.state.kind === "login_required" ? "login_required" : this.state.code;
    }

    /** An access token valid now, refreshing (once, shared) when the current one has expired. */
    public async accessToken(): Promise<string> {
        const state = this.state;
        if (state.kind === "login_required") throw new CredentialUnavailable("login_required");
        if (state.kind === "failed") throw new CredentialUnavailable(state.code);
        if (this.now() < state.credential.expires) return state.credential.access;
        this.refreshing ??= this.renew(state).finally(() => {
            this.refreshing = undefined;
        });
        return this.refreshing;
    }

    /**
     * Anthropic refused `access` (401). If it is still the current token, treat it as expired so the next request
     * refreshes; a token that was already replaced is ignored.
     */
    public invalidate(access: string): void {
        if (this.state.kind === "active" && this.state.credential.access === access)
            this.state = { ...this.state, credential: { ...this.state.credential, expires: 0 } };
    }

    /** Persist a spent login. Even if the write fails, this process never uses the old refresh token again. */
    private async spend(reason: LoginRequiredReason, stamp: Stamp): Promise<never> {
        this.log(`login_required_${reason}`);
        try {
            const written = await this.file.write({ version: 1, state: "login_required", reason }, stamp);
            this.state = { kind: "login_required", reason, stamp: written };
        } catch {
            this.log("persist_failed");
            this.state = { kind: "login_required", reason, stamp: null };
        }
        throw new CredentialUnavailable("login_required");
    }

    private async renew(state: Extract<State, { kind: "active" }>): Promise<string> {
        const { credential, stamp } = state;
        if (!credential.refresh) return this.spend("expired_without_refresh", stamp);
        let outcome: RefreshOutcome;
        try {
            outcome = await this.refreshToken(
                { access: credential.access, refresh: credential.refresh, expires: credential.expires },
                AbortSignal.timeout(this.refreshTimeoutMs),
            );
        } catch {
            outcome = { kind: "unconfirmed" };
        }
        if (outcome.kind === "not_sent") {
            this.log("refresh_not_sent");
            throw new CredentialUnavailable("refresh_unavailable");
        }
        if (outcome.kind === "rejected") return this.spend("refresh_rejected", stamp);
        if (outcome.kind === "unconfirmed") return this.spend("refresh_unconfirmed", stamp);
        const next: ActiveCredential = {
            version: 1,
            state: "active",
            access: outcome.credential.access,
            refresh: outcome.credential.refresh ? outcome.credential.refresh : null,
            expires: outcome.credential.expires,
        };
        // Durable first: a token that is lost after use would leave the file holding a spent refresh token.
        let written: Stamp;
        try {
            written = await this.file.write(next, stamp);
        } catch (error) {
            const code = (error as Error).message === "credential_changed" ? "credential_changed" : "persist_failed";
            this.log(code);
            this.state = { kind: "failed", code };
            throw new CredentialUnavailable(code);
        }
        this.state = { kind: "active", credential: next, stamp: written };
        this.log("refresh_ok");
        return next.access;
    }
}
