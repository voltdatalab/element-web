/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import type { OAuthCredential } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";

/** The only endpoint Pi 1.5.2 uses to exchange and refresh Anthropic subscription tokens. */
export const ANTHROPIC_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";

/** Pi's Anthropic OAuth method: the login and refresh flows are Pi's own, never rewritten here. */
export type PiAnthropicOAuth = NonNullable<ReturnType<typeof anthropicProvider>["auth"]["oauth"]>;

export function piAnthropicOAuth(): PiAnthropicOAuth {
    return anthropicProvider().auth.oauth!;
}

/** What happened to one refresh attempt. Only `not_sent` leaves the old refresh token usable. */
export type RefreshOutcome =
    | { kind: "ok"; credential: OAuthCredential }
    /** Proven never to have left this process: retrying later sends the same token for the first time. */
    | { kind: "not_sent" }
    /** `invalid_grant`, 401 or 403: the login is dead. */
    | { kind: "rejected" }
    /** The request may have reached Anthropic and spent the token, but no usable credential came back. */
    | { kind: "unconfirmed" };

/** Connection failures before any byte is written prove the request was never sent. */
const notSentCodes = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);

function provenNotSent(error: unknown): boolean {
    const cause = (error as { cause?: { code?: unknown; errors?: unknown } } | undefined)?.cause;
    if (typeof cause?.code === "string") return notSentCodes.has(cause.code);
    return (
        Array.isArray(cause?.errors) &&
        cause.errors.length > 0 &&
        cause.errors.every((e: { code?: unknown }) => typeof e?.code === "string" && notSentCodes.has(e.code))
    );
}

function oauthErrorCode(body: unknown): string | undefined {
    if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
    const error = (body as { error?: unknown }).error;
    if (typeof error === "string") return error;
    if (error && typeof error === "object" && typeof (error as { type?: unknown }).type === "string")
        return (error as { type: string }).type;
    return undefined;
}

/**
 * Pi 1.5.2 has no per-call fetch option for OAuth, so while one of its flows runs the global fetch is replaced by a
 * guard that allows only the expected token request, once, through `transport`. The proxy's own upstream calls use a
 * fetch captured at startup and never see this guard. Only one flow may run at a time.
 */
let guarded = false;

async function withTokenGuard<T>(
    grant: "refresh_token" | "authorization_code",
    transport: typeof fetch,
    run: (observe: { sent: boolean; failure?: unknown; status?: number; body?: unknown }) => Promise<T>,
): Promise<T> {
    if (guarded) throw new Error("oauth_flow_busy");
    guarded = true;
    const previous = globalThis.fetch;
    const observed: { sent: boolean; failure?: unknown; status?: number; body?: unknown } = { sent: false };
    globalThis.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        let request: unknown;
        try {
            request = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        } catch {
            request = undefined;
        }
        if (
            observed.sent ||
            url !== ANTHROPIC_TOKEN_URL ||
            init?.method !== "POST" ||
            (request as { grant_type?: unknown } | undefined)?.grant_type !== grant
        )
            throw new Error("unexpected_oauth_request");
        // An aborted request is never sent.
        if (init.signal?.aborted) throw new Error("oauth_request_aborted");
        observed.sent = true;
        let response: Response;
        try {
            response = await transport(url, { ...init, redirect: "error" });
        } catch (error) {
            observed.failure = error;
            throw new Error("oauth_transport_failed");
        }
        observed.status = response.redirected ? 0 : response.status;
        try {
            observed.body = JSON.parse(await response.clone().text());
        } catch {
            observed.body = undefined;
        }
        return response;
    };
    try {
        return await run(observed);
    } finally {
        globalThis.fetch = previous;
        guarded = false;
    }
}

/**
 * Refresh with Pi's own flow and classify the result. Pi's errors embed the token endpoint's response, so they are
 * never propagated or logged; the classification uses only the observed status and OAuth error code.
 */
export async function refreshWithPi(
    credential: { access: string; refresh: string; expires: number },
    transport: typeof fetch,
    signal: AbortSignal,
    oauth: PiAnthropicOAuth = piAnthropicOAuth(),
): Promise<RefreshOutcome> {
    return withTokenGuard("refresh_token", transport, async (observed) => {
        let result: OAuthCredential;
        try {
            result = await oauth.refresh({ type: "oauth", ...credential }, signal);
        } catch {
            if (!observed.sent) return { kind: "not_sent" };
            if (observed.failure !== undefined)
                return provenNotSent(observed.failure) ? { kind: "not_sent" } : { kind: "unconfirmed" };
            const code = oauthErrorCode(observed.body);
            if (observed.status === 400 && code === "invalid_grant") return { kind: "rejected" };
            if (observed.status === 401 || observed.status === 403) return { kind: "rejected" };
            return { kind: "unconfirmed" };
        }
        if (
            observed.status !== 200 ||
            typeof result.access !== "string" ||
            result.access.length === 0 ||
            !Number.isSafeInteger(Math.trunc(result.expires)) ||
            (result.refresh !== undefined && typeof result.refresh !== "string")
        )
            return { kind: "unconfirmed" };
        return { kind: "ok", credential: { ...result, expires: Math.trunc(result.expires) } };
    });
}

/** Why a login exchange failed, for a fixed operator message. */
export type LoginFailure = "state_mismatch" | "rejected" | "forbidden" | "rate_limited" | "failed";

export class LoginError extends Error {
    public readonly reason: LoginFailure;

    public constructor(reason: LoginFailure) {
        super(`login_${reason}`);
        this.reason = reason;
    }
}

const base64url = /^[A-Za-z0-9_-]+$/u;

/** The authorization URL Pi's copy-code flow must produce; returns its `state` (Pi's PKCE verifier). */
function challengeState(url: string): string {
    const parsed = new URL(url);
    const params = parsed.searchParams;
    const state = params.get("state");
    if (
        `${parsed.origin}${parsed.pathname}` !== "https://claude.ai/oauth/authorize" ||
        params.get("response_type") !== "code" ||
        params.get("redirect_uri") !== "https://platform.claude.com/oauth/code/callback" ||
        params.get("code_challenge_method") !== "S256" ||
        !params.get("code_challenge") ||
        !state ||
        !base64url.test(state)
    )
        throw new LoginError("failed");
    return state;
}

/** Operator interaction for {@link loginWithPi}. */
export interface LoginInteraction {
    /** Show the authorization URL; it carries the PKCE verifier and is a secret until the code is exchanged. */
    showUrl: (url: string) => void;
    /** Read the `code#state` line Anthropic shows after sign-in. */
    readCode: (signal: AbortSignal) => Promise<string>;
    signal: AbortSignal;
}

/**
 * Pi's copy-code PKCE login (no callback server). Accepts only a pasted `code#state` whose state is this attempt's.
 * Pi's errors embed the token response, so any failure becomes a {@link LoginError} with a fixed reason.
 */
export async function loginWithPi(
    interaction: LoginInteraction,
    transport: typeof fetch,
    oauth: PiAnthropicOAuth = piAnthropicOAuth(),
): Promise<OAuthCredential> {
    return withTokenGuard("authorization_code", transport, async (observed) => {
        let state: string | undefined;
        let mismatch = false;
        try {
            const credential = await oauth.login({
                signal: interaction.signal,
                prompt: async (prompt) => {
                    if (prompt.type === "select" && prompt.options.some((option) => option.id === "copy_code"))
                        return "copy_code";
                    if (prompt.type !== "manual_code" || !state) throw new Error("unexpected_prompt");
                    const input = (await interaction.readCode(interaction.signal)).trim();
                    const split = input.indexOf("#");
                    if (split <= 0 || !base64url.test(input.slice(0, split)) || input.slice(split + 1) !== state) {
                        mismatch = true;
                        throw new Error("state_mismatch");
                    }
                    return input;
                },
                notify: (event) => {
                    if (event.type !== "auth_url") return;
                    if (state) throw new Error("unexpected_url");
                    state = challengeState(event.url);
                    interaction.showUrl(event.url);
                },
            });
            if (
                observed.status !== 200 ||
                typeof credential.access !== "string" ||
                credential.access.length === 0 ||
                !Number.isFinite(credential.expires) ||
                credential.expires <= Date.now()
            )
                throw new Error("invalid_credential");
            return { ...credential, expires: Math.trunc(credential.expires) };
        } catch {
            if (mismatch) throw new LoginError("state_mismatch");
            if (observed.status === 403) throw new LoginError("forbidden");
            if (observed.status === 429) throw new LoginError("rate_limited");
            if (observed.status === 400 || observed.status === 401) throw new LoginError("rejected");
            throw new LoginError("failed");
        }
    });
}
