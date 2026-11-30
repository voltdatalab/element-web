/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { OAuthCredential } from "@earendil-works/pi-ai";

/** The only endpoint Pi 1.5.2 uses to exchange and refresh Anthropic subscription tokens. */
export const ANTHROPIC_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";

/** Why the token endpoint refused a refresh. */
export type AnthropicOAuthRejection = "revoked" | "unauthorized" | "forbidden" | "rate_limited";

/** Classified rejection by the token endpoint; never includes provider-supplied text. */
export class AnthropicOAuthRejected extends Error {
    public readonly reason: AnthropicOAuthRejection;

    public constructor(reason: AnthropicOAuthRejection) {
        super(`anthropic_oauth_${reason}`);
        this.reason = reason;
    }
}

/**
 * The token endpoint may have accepted the refresh, but no usable new credential was received: anything after the POST
 * may have started other than a durable new credential or a refusal in {@link definitiveRefusal}. The old refresh
 * token may already be consumed, so it must not be reused or discarded.
 */
export class AnthropicRefreshUnconfirmed extends Error {
    public constructor() {
        super("anthropic_oauth_refresh_unconfirmed");
    }
}

/** The refresh POST was proven not to be sent: no request left this process. */
export class AnthropicRefreshNotSent extends Error {
    public constructor() {
        super("anthropic_oauth_refresh_not_sent");
    }
}

/** Connection failures before any byte is written prove the request was never sent. */
const notSent = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);

function provenNotSent(error: unknown): boolean {
    const cause = (error as { cause?: { code?: unknown; errors?: unknown } } | undefined)?.cause;
    if (typeof cause?.code === "string") return notSent.has(cause.code);
    // Several addresses: every attempt must have been refused before connecting.
    return (
        Array.isArray(cause?.errors) &&
        cause.errors.length > 0 &&
        cause.errors.every((e: { code?: unknown }) => typeof e?.code === "string" && notSent.has(e.code))
    );
}

/**
 * SHA-256 of refresh tokens this process may have spent: a POST started without a definitive refusal or a proven
 * unsent request. Such a token is never sent again by this process, whatever path asks for it.
 */
const spent = new Set<string>();
const fingerprint = (refresh: string): string => createHash("sha256").update(refresh).digest("hex");

/** Whether this process may already have spent this refresh token in a POST without a conclusive outcome. */
export function refreshPostStarted(refresh: string): boolean {
    return spent.has(fingerprint(refresh));
}

/**
 * Login and replay-safe classification for the operator CLI: a refused authorization code was not exchanged, so its
 * reasons may include rate limits. Never used to release a renewal.
 */
export async function classifyTokenFailure(response: Response): Promise<AnthropicOAuthRejected | undefined> {
    if (response.redirected) return undefined;
    if (response.status === 400 || response.status === 401) {
        const body = await response.json().catch(() => undefined);
        const code = typeof body?.error === "string" ? body.error : body?.error?.type;
        if (code === "invalid_grant") return new AnthropicOAuthRejected("revoked");
        if (response.status === 401) return new AnthropicOAuthRejected("unauthorized");
    }
    if (response.status === 403) return new AnthropicOAuthRejected("forbidden");
    if (response.status === 429) return new AnthropicOAuthRejected("rate_limited");
    return undefined;
}

/**
 * The closed list of refresh responses that end a renewal without a new credential. Each was read in full and carries
 * a well-formed OAuth error object (`error` as a string, or as an object with a string `type`):
 * - 400 with `invalid_grant`: the refresh token is dead (the login is removed);
 * - 401: the endpoint refused the client or token without rotating it (the login is kept);
 * - 403: the account is refused, possibly blocked (the login is kept).
 * Everything else, including 429, 5xx, other 4xx, redirects and malformed bodies, is unconfirmed.
 */
export function definitiveRefusal(status: number, body: unknown): AnthropicOAuthRejected | undefined {
    if (!body || typeof body !== "object" || Array.isArray(body) || !("error" in body)) return undefined;
    const error = body.error;
    const code =
        typeof error === "string"
            ? error
            : error && typeof error === "object" && "type" in error && typeof error.type === "string"
              ? error.type
              : undefined;
    if (!code) return undefined;
    if (status === 400 && code === "invalid_grant") return new AnthropicOAuthRejected("revoked");
    if (status === 401) return new AnthropicOAuthRejected("unauthorized");
    if (status === 403) return new AnthropicOAuthRejected("forbidden");
    return undefined;
}

/**
 * Strictly decode a 200 refresh response, with Pi 1.5.2's expiry margin. Only an absent `refresh_token` keeps the
 * current one (a non-rotating response); a present but unusable field is unconfirmed.
 */
export function decodeRefresh(body: unknown, current: OAuthCredential): OAuthCredential {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new AnthropicRefreshUnconfirmed();
    const fields = body as Record<string, unknown>;
    const access = fields.access_token;
    const lifetime = fields.expires_in;
    if (typeof access !== "string" || !access.startsWith("sk-ant-oat") || /\s/u.test(access))
        throw new AnthropicRefreshUnconfirmed();
    if (typeof lifetime !== "number" || !Number.isFinite(lifetime) || lifetime <= 0)
        throw new AnthropicRefreshUnconfirmed();
    let refresh = current.refresh;
    if ("refresh_token" in fields) {
        const next = fields.refresh_token;
        if (typeof next !== "string" || !next || /\s/u.test(next)) throw new AnthropicRefreshUnconfirmed();
        refresh = next;
    }
    return { type: "oauth", access, refresh, expires: Math.trunc(Date.now() + lifetime * 1000 - 5 * 60 * 1000) };
}

/** Pi's native refresh request body, built in a one-shot worker that ends before anything is sent. */
async function refreshRequest(credential: OAuthCredential, signal: AbortSignal): Promise<string> {
    const worker = new Worker(new URL("./anthropicRefreshWorker.ts", import.meta.url), {
        workerData: credential,
        env: {},
        execArgv: [],
    });
    let fail: () => void = () => {};
    try {
        return await new Promise<string>((done, reject) => {
            fail = () => reject(new AnthropicRefreshNotSent());
            signal.addEventListener("abort", fail, { once: true });
            worker.once("error", fail);
            worker.once("exit", fail);
            worker.once("message", (message: { kind?: unknown; body?: unknown }) => {
                if (message?.kind !== "post" || typeof message.body !== "string") return fail();
                let request: unknown;
                try {
                    request = JSON.parse(message.body);
                } catch {
                    return fail();
                }
                // The body must spend exactly this credential's refresh token.
                const fields = request as Record<string, unknown> | null;
                if (fields?.grant_type !== "refresh_token" || fields.refresh_token !== credential.refresh)
                    return fail();
                done(message.body);
            });
        });
    } finally {
        signal.removeEventListener("abort", fail);
        await worker.terminate();
    }
}

/**
 * Refresh with Pi's native request, sent and decoded by the service. The worker that built the request has ended
 * before the POST, so no worker event can decide the outcome. Throws {@link AnthropicRefreshNotSent} only when no
 * request was sent, {@link AnthropicOAuthRejected} for a {@link definitiveRefusal} and
 * {@link AnthropicRefreshUnconfirmed} for anything else.
 */
export async function refreshServiceAnthropic(
    credential: OAuthCredential,
    signal: AbortSignal,
): Promise<OAuthCredential> {
    if (signal.aborted) throw new AnthropicRefreshNotSent();
    const key = fingerprint(credential.refresh);
    if (spent.has(key)) throw new AnthropicRefreshUnconfirmed();
    const body = await refreshRequest(credential, signal);
    spent.add(key);
    try {
        return await postRefresh(body, credential, signal);
    } catch (error) {
        // Only these outcomes prove the token was not spent; it may be sent again later.
        if (error instanceof AnthropicRefreshNotSent || error instanceof AnthropicOAuthRejected) spent.delete(key);
        throw error;
    }
}

async function postRefresh(body: string, credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
    let response: Response;
    try {
        response = await fetch(ANTHROPIC_TOKEN_URL, {
            method: "POST",
            body,
            redirect: "error",
            signal,
            headers: { "Content-Type": "application/json", "Accept": "application/json" },
        });
    } catch (error) {
        if (provenNotSent(error)) throw new AnthropicRefreshNotSent();
        throw new AnthropicRefreshUnconfirmed();
    }
    let text: string;
    try {
        text = await response.text();
    } catch {
        throw new AnthropicRefreshUnconfirmed();
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new AnthropicRefreshUnconfirmed();
    }
    if (response.status === 200 && !response.redirected) return decodeRefresh(parsed, credential);
    throw (
        (response.redirected ? undefined : definitiveRefusal(response.status, parsed)) ??
        new AnthropicRefreshUnconfirmed()
    );
}
