/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash, randomBytes } from "node:crypto";

/**
 * Anthropic's subscription OAuth client, as Pi 1.5.2 uses it (`auth/oauth/anthropic.js`, copy-code flow): the same
 * client id, scopes, endpoints and redirect. Unlike Pi, `state` is random and independent of the PKCE verifier, so
 * the authorization URL is not a secret; the verifier never leaves this process except in the token exchange.
 */
export const ANTHROPIC_OAUTH = {
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    authorizeUrl: "https://claude.ai/oauth/authorize",
    tokenUrl: "https://platform.claude.com/v1/oauth/token",
    redirectUri: "https://platform.claude.com/oauth/code/callback",
    scopes: "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
} as const;

/** Pi's expiry margin: a token is treated as expired five minutes early. */
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/** A token response turned into a login. `refresh` is empty when Anthropic returned none. */
export interface OAuthTokens {
    access: string;
    refresh: string;
    expires: number;
}

function base64url(bytes: Buffer): string {
    return bytes.toString("base64url");
}

/** One login attempt: what the operator opens, and what only this process keeps. */
export interface Authorization {
    url: string;
    state: string;
    verifier: string;
}

/** A PKCE (S256) authorization for the copy-code flow. */
export function createAuthorization(): Authorization {
    const verifier = base64url(randomBytes(32));
    const state = base64url(randomBytes(32));
    const challenge = base64url(createHash("sha256").update(verifier).digest());
    const params = new URLSearchParams({
        code: "true",
        client_id: ANTHROPIC_OAUTH.clientId,
        response_type: "code",
        redirect_uri: ANTHROPIC_OAUTH.redirectUri,
        scope: ANTHROPIC_OAUTH.scopes,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
    });
    return { url: `${ANTHROPIC_OAUTH.authorizeUrl}?${params.toString()}`, state, verifier };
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

const codePattern = /^[A-Za-z0-9_-]{1,512}$/u;

/** Decode a 200 token response strictly; undefined when it is not a usable login. */
function decodeTokens(body: unknown, now: number): OAuthTokens | undefined {
    if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
    const fields = body as Record<string, unknown>;
    if (typeof fields.access_token !== "string" || fields.access_token.length === 0) return undefined;
    if (typeof fields.expires_in !== "number" || !Number.isFinite(fields.expires_in)) return undefined;
    if (fields.refresh_token !== undefined && (typeof fields.refresh_token !== "string" || !fields.refresh_token))
        return undefined;
    const expires = Math.trunc(now + fields.expires_in * 1000 - EXPIRY_MARGIN_MS);
    if (!Number.isSafeInteger(expires)) return undefined;
    return { access: fields.access_token, refresh: fields.refresh_token ?? "", expires };
}

async function readJson(response: Response): Promise<unknown> {
    try {
        return JSON.parse(await response.text());
    } catch {
        return undefined;
    }
}

function post(transport: typeof fetch, body: Record<string, string>, signal: AbortSignal): Promise<Response> {
    return transport(ANTHROPIC_OAUTH.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "accept": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
    });
}

/**
 * Exchange the `code#state` line Anthropic shows after sign-in. A line whose state is not this attempt's is refused
 * before anything is sent. Errors carry a fixed reason, never the response.
 */
export async function exchangeCode(
    pasted: string,
    authorization: Authorization,
    transport: typeof fetch,
    signal: AbortSignal,
): Promise<OAuthTokens> {
    const input = pasted.trim();
    const split = input.indexOf("#");
    const code = input.slice(0, split);
    if (split <= 0 || !codePattern.test(code) || input.slice(split + 1) !== authorization.state)
        throw new LoginError("state_mismatch");
    let response: Response;
    try {
        response = await post(
            transport,
            {
                grant_type: "authorization_code",
                client_id: ANTHROPIC_OAUTH.clientId,
                code,
                state: authorization.state,
                redirect_uri: ANTHROPIC_OAUTH.redirectUri,
                code_verifier: authorization.verifier,
            },
            signal,
        );
    } catch {
        throw new LoginError("failed");
    }
    const body = await readJson(response);
    if (response.status === 200) {
        const tokens = decodeTokens(body, Date.now());
        if (tokens && tokens.expires > Date.now()) return tokens;
        throw new LoginError("failed");
    }
    if (response.status === 403) throw new LoginError("forbidden");
    if (response.status === 429) throw new LoginError("rate_limited");
    if (response.status === 400 || response.status === 401) throw new LoginError("rejected");
    throw new LoginError("failed");
}

/** What happened to one refresh attempt. Only `not_sent` leaves the old refresh token usable. */
export type RefreshOutcome =
    | { kind: "ok"; tokens: OAuthTokens }
    /** Proven never to have left this process: sending it later is its first use. */
    | { kind: "not_sent" }
    /** `invalid_grant`, 401 or 403: the login is dead. */
    | { kind: "rejected" }
    /** The request may have reached Anthropic and spent the token, but no usable login came back. */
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

/** Refresh with the same request Pi sends; classify the result from the status and OAuth error code only. */
export async function refreshTokens(
    refresh: string,
    transport: typeof fetch,
    signal: AbortSignal,
): Promise<RefreshOutcome> {
    if (signal.aborted) return { kind: "not_sent" };
    let response: Response;
    try {
        response = await post(
            transport,
            { grant_type: "refresh_token", client_id: ANTHROPIC_OAUTH.clientId, refresh_token: refresh },
            signal,
        );
    } catch (error) {
        return provenNotSent(error) ? { kind: "not_sent" } : { kind: "unconfirmed" };
    }
    const body = await readJson(response);
    if (response.status === 200) {
        const tokens = decodeTokens(body, Date.now());
        return tokens ? { kind: "ok", tokens } : { kind: "unconfirmed" };
    }
    if (response.status === 400 && oauthErrorCode(body) === "invalid_grant") return { kind: "rejected" };
    if (response.status === 401 || response.status === 403) return { kind: "rejected" };
    return { kind: "unconfirmed" };
}
