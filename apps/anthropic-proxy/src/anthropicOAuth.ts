/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash, randomBytes } from "node:crypto";
import https from "node:https";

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

/** A token Anthropic may return: printable ASCII only (safe in a header), of plausible length. */
const tokenPattern = /^[\x21-\x7e]{16,4096}$/u;

/** `expires_in` must leave the token usable past Pi's margin, and be no longer than a year. */
const MIN_LIFETIME_S = EXPIRY_MARGIN_MS / 1000 + 1;
const MAX_LIFETIME_S = 365 * 24 * 3600;

/**
 * Decode a 200 token response strictly; undefined when it is not a usable login (the caller treats a refresh 200 it
 * cannot use as ambiguous: the old refresh token may already be spent). A 200 without `refresh_token` is a valid
 * access-only login: it is used until it expires and then a new login is required; the old refresh token is never
 * reused.
 */
function decodeTokens(body: unknown, now: number): OAuthTokens | undefined {
    if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
    const fields = body as Record<string, unknown>;
    if (typeof fields.access_token !== "string" || !tokenPattern.test(fields.access_token)) return undefined;
    const lifetime = fields.expires_in;
    if (
        typeof lifetime !== "number" ||
        !Number.isSafeInteger(lifetime) ||
        lifetime < MIN_LIFETIME_S ||
        lifetime > MAX_LIFETIME_S
    )
        return undefined;
    if (
        fields.refresh_token !== undefined &&
        (typeof fields.refresh_token !== "string" || !tokenPattern.test(fields.refresh_token))
    )
        return undefined;
    return {
        access: fields.access_token,
        refresh: fields.refresh_token ?? "",
        expires: now + lifetime * 1000 - EXPIRY_MARGIN_MS,
    };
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
    /** Proven never to have left this process: no byte of the request body was written. */
    | { kind: "not_sent" }
    /** `invalid_grant`, 401 or 403: the login is dead. */
    | { kind: "rejected" }
    /** The body may have reached Anthropic and spent the token, but no usable login came back. */
    | { kind: "unconfirmed" };

/** Where refresh requests go. Tests point it at a local HTTPS server with their own CA. */
export interface TokenTarget {
    url: string;
    ca?: string | Buffer;
}

export const ANTHROPIC_TOKEN_TARGET: TokenTarget = { url: ANTHROPIC_OAUTH.tokenUrl };

type PostResult = { sent: false } | { sent: true; status: number; body: string } | { sent: true; status?: undefined };

/**
 * One HTTPS POST with no retry, no redirect and no connection reuse (`node:https` with a one-off agent; `fetch`
 * may retry a request on a fresh connection by itself). The body is written only once this socket's TLS handshake
 * has completed, so `sent: false` is proof that no byte of it left the process: DNS failure, refused connection, TLS
 * failure, or abort before the handshake. Anything after that point is `sent: true`.
 */
function postOnce(target: TokenTarget, payload: string, signal: AbortSignal): Promise<PostResult> {
    return new Promise((resolve) => {
        if (signal.aborted) return resolve({ sent: false });
        const url = new URL(target.url);
        let written = false;
        let settled = false;
        const settle = (result: PostResult): void => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            resolve(result);
        };
        const request = https.request({
            protocol: "https:",
            host: url.hostname,
            port: url.port || 443,
            path: `${url.pathname}${url.search}`,
            method: "POST",
            agent: false,
            ca: target.ca,
            headers: {
                "content-type": "application/json",
                "accept": "application/json",
                "content-length": Buffer.byteLength(payload),
                "connection": "close",
            },
        });
        const onAbort = (): void => {
            request.destroy(new Error("aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        request.once("socket", (socket) => {
            socket.once("secureConnect", () => {
                if (signal.aborted || settled) return;
                written = true;
                request.end(payload);
            });
        });
        request.once("response", (response) => {
            const chunks: Buffer[] = [];
            let size = 0;
            response.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size > 64 * 1024) return request.destroy(new Error("response_too_large"));
                chunks.push(chunk);
            });
            response.once("end", () =>
                settle({ sent: true, status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
            );
            response.once("error", () => settle({ sent: true }));
        });
        request.once("error", () => settle(written ? { sent: true } : { sent: false }));
        request.once("close", () => settle(written ? { sent: true } : { sent: false }));
    });
}

/**
 * Refresh with the same request Pi sends. Any HTTP status other than a usable 200 or a definitive refusal, any error
 * after the body may have been written, and a timeout after the handshake are all `unconfirmed`.
 */
export async function refreshTokens(
    refresh: string,
    target: TokenTarget,
    signal: AbortSignal,
): Promise<RefreshOutcome> {
    const result = await postOnce(
        target,
        JSON.stringify({ grant_type: "refresh_token", client_id: ANTHROPIC_OAUTH.clientId, refresh_token: refresh }),
        signal,
    );
    if (!result.sent) return { kind: "not_sent" };
    if (result.status === undefined) return { kind: "unconfirmed" };
    let body: unknown;
    try {
        body = JSON.parse(result.body);
    } catch {
        body = undefined;
    }
    if (result.status === 200) {
        const tokens = decodeTokens(body, Date.now());
        return tokens ? { kind: "ok", tokens } : { kind: "unconfirmed" };
    }
    if (result.status === 400 && oauthErrorCode(body) === "invalid_grant") return { kind: "rejected" };
    if (result.status === 401 || result.status === 403) return { kind: "rejected" };
    return { kind: "unconfirmed" };
}

function oauthErrorCode(body: unknown): string | undefined {
    if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
    const error = (body as { error?: unknown }).error;
    if (typeof error === "string") return error;
    if (error && typeof error === "object" && typeof (error as { type?: unknown }).type === "string")
        return (error as { type: string }).type;
    return undefined;
}
