/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import type { RefreshOutcome } from "./anthropicOAuth.ts";
import type { ActiveCredential, CredentialFile, LoginRequiredReason, Stamp } from "./CredentialFile.ts";

/** Why no access token can be handed out. Fixed codes, safe to log and to return to the client. */
export type CredentialFailure =
    /** No login installed, or the login is spent: run `login`. */
    | "login_required"
    /** The refresh request provably never left the proxy (DNS, refused connection): retried on the next request. */
    | "refresh_unavailable"
    /** The file could not be marked `renewing`, so no refresh was sent. Fix the volume and restart. */
    | "persist_failed"
    /** Another writer changed the credential file while the proxy runs; restart the proxy to load it. */
    | "credential_changed"
    /** The file could not be read or is not a valid private record. */
    | "credential_unreadable"
    /** The proxy is shutting down: no new refresh starts. */
    | "shutting_down";

export class CredentialUnavailable extends Error {
    public readonly code: CredentialFailure;

    public constructor(code: CredentialFailure) {
        super(`anthropic_proxy_${code}`);
        this.code = code;
    }
}

type State =
    /** `stamp` undefined: a write failed and what is on disk is unknown (never the spent refresh token). */
    | { kind: "active"; credential: ActiveCredential; stamp: Stamp | undefined }
    | { kind: "login_required"; reason: LoginRequiredReason | "missing" }
    | { kind: "failed"; code: Exclude<CredentialFailure, "login_required" | "refresh_unavailable" | "shutting_down"> };

/** Send one refresh request with `refresh`. */
export type Refresh = (refresh: string, signal: AbortSignal) => Promise<RefreshOutcome>;

export interface CredentialManagerOptions {
    file: CredentialFile;
    refresh: Refresh;
    now?: () => number;
    /** Fixed events only (`refresh_ok`, `login_required_refresh_rejected`, ...); never tokens. */
    log?: (event: string) => void;
    refreshTimeoutMs?: number;
}

/**
 * The single owner of the subscription login inside the proxy process (the {@link StoreLock} keeps every other
 * process out). Concurrent requests share one refresh. Before the refresh request is sent, the file is durably
 * replaced by a `renewing` record without any token, so after a crash, an ambiguous answer or a failed write the old
 * refresh token is gone from disk and is never sent again. A new token is written before it is used; if that write
 * fails, it is still served from memory while the process lives.
 */
export class CredentialManager {
    private readonly file: CredentialFile;
    private readonly refreshToken: Refresh;
    private readonly now: () => number;
    private readonly log: (event: string) => void;
    private readonly refreshTimeoutMs: number;
    private state: State = { kind: "failed", code: "credential_unreadable" };
    private refreshing?: Promise<string>;
    private closing = false;

    public constructor(options: CredentialManagerOptions) {
        this.file = options.file;
        this.refreshToken = options.refresh;
        this.now = options.now ?? Date.now;
        this.log = options.log ?? (() => {});
        this.refreshTimeoutMs = options.refreshTimeoutMs ?? 30_000;
    }

    /** Load the file once at startup, after taking the store lock. */
    public async load(): Promise<void> {
        try {
            const current = await this.file.read();
            if (!current) this.state = { kind: "login_required", reason: "missing" };
            else if (current.record.state === "login_required")
                this.state = { kind: "login_required", reason: current.record.reason };
            else if (current.record.state === "renewing") {
                // A refresh was sent, or about to be, and its outcome was never recorded.
                this.log("renewing_found");
                this.state = { kind: "login_required", reason: "refresh_unconfirmed" };
            } else this.state = { kind: "active", credential: current.record, stamp: current.stamp };
        } catch {
            this.state = { kind: "failed", code: "credential_unreadable" };
        }
    }

    /** `ready`, or the fixed reason requests are (or will be) refused. */
    public status(): "ready" | CredentialFailure {
        const state = this.state;
        if (state.kind === "login_required") return "login_required";
        if (state.kind === "failed") return state.code;
        if (state.credential.refresh === null && this.now() >= state.credential.expires) return "login_required";
        return "ready";
    }

    /** An access token valid now, refreshing (once, shared) when the current one has expired. */
    public async accessToken(): Promise<string> {
        const state = this.state;
        if (state.kind === "login_required") throw new CredentialUnavailable("login_required");
        if (state.kind === "failed") throw new CredentialUnavailable(state.code);
        if (this.now() < state.credential.expires) return state.credential.access;
        if (this.closing && !this.refreshing) throw new CredentialUnavailable("shutting_down");
        this.refreshing ??= this.renew(state).finally(() => {
            this.refreshing = undefined;
        });
        return this.refreshing;
    }

    /**
     * Stop starting refreshes and wait for the one in flight, including the write of its outcome. Only then may the
     * store lock be released: a login taking it earlier could be overwritten by that write.
     */
    public async shutdown(): Promise<void> {
        this.closing = true;
        while (this.refreshing) await this.refreshing.catch(() => undefined);
    }

    /**
     * Anthropic refused `access` (401). If it is still the current token, treat it as expired so the next request
     * refreshes; a token that was already replaced is ignored.
     */
    public invalidate(access: string): void {
        if (this.state.kind === "active" && this.state.credential.access === access)
            this.state = { ...this.state, credential: { ...this.state.credential, expires: 0 } };
    }

    /** Record a spent login on disk when possible; the process stops using it either way. */
    private async spend(reason: LoginRequiredReason, stamp: Stamp | undefined): Promise<never> {
        this.log(`login_required_${reason}`);
        this.state = { kind: "login_required", reason };
        await this.file.write({ version: 1, state: "login_required", reason }, stamp).catch(() => {
            this.log("persist_failed");
        });
        throw new CredentialUnavailable("login_required");
    }

    private async renew(state: Extract<State, { kind: "active" }>): Promise<string> {
        const { credential } = state;
        if (!credential.refresh) return this.spend("expired_without_refresh", state.stamp);

        // 1. Remove the refresh token from disk before it can be sent.
        let renewing: Stamp;
        try {
            renewing = await this.file.write({ version: 1, state: "renewing" }, state.stamp);
        } catch (error) {
            // Nothing was sent. Disk holds the old record or `renewing`; either way no spent token.
            const code = (error as Error).message === "credential_changed" ? "credential_changed" : "persist_failed";
            this.log(code);
            this.state = { kind: "failed", code };
            throw new CredentialUnavailable(code);
        }

        // 2. Send it. Anything thrown counts as possibly sent.
        let outcome: RefreshOutcome;
        try {
            outcome = await this.refreshToken(credential.refresh, AbortSignal.timeout(this.refreshTimeoutMs));
        } catch {
            outcome = { kind: "unconfirmed" };
        }

        // 3. Record the outcome.
        if (outcome.kind === "not_sent") {
            // The only case where the old token may return to disk: it was provably never sent.
            this.log("refresh_not_sent");
            const stamp = await this.file.write(credential, renewing).catch(() => undefined);
            this.state = { kind: "active", credential, stamp };
            throw new CredentialUnavailable("refresh_unavailable");
        }
        if (outcome.kind === "rejected") return this.spend("refresh_rejected", renewing);
        if (outcome.kind === "unconfirmed") {
            // Leave `renewing` on disk: a restart reads it as a spent login.
            this.log("login_required_refresh_unconfirmed");
            this.state = { kind: "login_required", reason: "refresh_unconfirmed" };
            throw new CredentialUnavailable("login_required");
        }
        const next: ActiveCredential = {
            version: 1,
            state: "active",
            access: outcome.tokens.access,
            refresh: outcome.tokens.refresh || null,
            expires: outcome.tokens.expires,
        };
        let stamp: Stamp | undefined;
        try {
            stamp = await this.file.write(next, renewing);
            this.log("refresh_ok");
        } catch {
            // Disk keeps `renewing` (or the new record): never the old token. Serve the new one from memory.
            this.log("persist_failed");
            stamp = undefined;
        }
        this.state = { kind: "active", credential: next, stamp };
        return next.access;
    }
}
