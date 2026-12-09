/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { Worker } from "node:worker_threads";
import type { OAuthCredential } from "@earendil-works/pi-ai";

/** The only endpoint Pi 1.5.2 uses to exchange and refresh Anthropic subscription tokens. */
export const ANTHROPIC_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";

/** Pi's expiry margin: a token is refreshed, and only usable, until five minutes before it expires. */
export const OAUTH_MARGIN_MS = 5 * 60 * 1000;

/** A subscription access token as Pi 1.5.2 recognises it (`sk-ant-oat`), with a plausible body. */
export function isSubscriptionAccessToken(value: unknown): value is string {
    return typeof value === "string" && /^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{16,1024}$/u.test(value);
}

/** A refresh token: printable ASCII without spaces, of plausible length. */
export function isRefreshToken(value: unknown): value is string {
    return typeof value === "string" && /^[\x21-\x7e]{16,4096}$/u.test(value);
}

/** Why the token endpoint refused a refresh or a login. */
export type AnthropicOAuthRejection = "revoked" | "unauthorized" | "forbidden" | "rate_limited";

/** Classified rejection by the token endpoint; never includes provider-supplied text. */
export class AnthropicOAuthRejected extends Error {
    public readonly reason: AnthropicOAuthRejection;

    public constructor(reason: AnthropicOAuthRejection) {
        super(`anthropic_oauth_${reason}`);
        this.reason = reason;
    }
}

/** The refresh POST was proven not to be sent: nothing left this process. */
export class AnthropicRefreshNotSent extends Error {
    public constructor() {
        super("anthropic_oauth_refresh_not_sent");
    }
}

/** The POST may have spent the refresh token, but no usable credential and no definitive refusal came back. */
export class AnthropicRefreshUnconfirmed extends Error {
    public constructor() {
        super("anthropic_oauth_refresh_unconfirmed");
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

/** Classification for the login CLI only: a refused authorization code was not exchanged. */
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
 * The only refresh response that ends without a new credential: 400 whose body, read in full, is a JSON object with
 * `error` (a string, or an object's `type`) equal to `invalid_grant`. The refresh token is dead. No 401 or 403 proves
 * that the token was not consumed, so those, like everything else, are unconfirmed.
 */
export function definitiveRefusal(status: number, body: unknown): AnthropicOAuthRejected | undefined {
    if (!body || typeof body !== "object" || Array.isArray(body) || !("error" in body)) return undefined;
    const error = body.error;
    const code =
        typeof error === "string"
            ? error
            : error && typeof error === "object" && !Array.isArray(error) && "type" in error
              ? error.type
              : undefined;
    if (typeof code !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/u.test(code)) return undefined;
    return status === 400 && code === "invalid_grant" ? new AnthropicOAuthRejected("revoked") : undefined;
}

/**
 * Strictly decode a 200 refresh response into a credential usable now. A missing `refresh_token` yields a credential
 * without one (usable until it expires, then a new login); a present but unusable field is unconfirmed.
 */
export function decodeRefresh(body: unknown): OAuthCredential {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new AnthropicRefreshUnconfirmed();
    const fields = body as Record<string, unknown>;
    const lifetime = fields.expires_in;
    if (!isSubscriptionAccessToken(fields.access_token)) throw new AnthropicRefreshUnconfirmed();
    if (typeof lifetime !== "number" || !Number.isFinite(lifetime)) throw new AnthropicRefreshUnconfirmed();
    if ("refresh_token" in fields && !isRefreshToken(fields.refresh_token)) throw new AnthropicRefreshUnconfirmed();
    const expires = Math.trunc(Date.now() + lifetime * 1000 - OAUTH_MARGIN_MS);
    // Pi refreshes again within its margin: a credential already inside it is not usable.
    if (!Number.isSafeInteger(expires) || expires - OAUTH_MARGIN_MS <= Date.now())
        throw new AnthropicRefreshUnconfirmed();
    return {
        type: "oauth",
        access: fields.access_token,
        refresh: typeof fields.refresh_token === "string" ? fields.refresh_token : "",
        expires,
    };
}

/** Pi's native refresh request body, built in a one-shot worker that has ended before anything is sent. */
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
 * Refresh with Pi's native request, sent and decoded here. Throws {@link AnthropicRefreshNotSent} only when no request
 * left this process, {@link AnthropicOAuthRejected} for a {@link definitiveRefusal} and
 * {@link AnthropicRefreshUnconfirmed} for anything else.
 */
export async function refreshServiceAnthropic(
    credential: OAuthCredential,
    signal: AbortSignal,
): Promise<OAuthCredential> {
    if (signal.aborted) throw new AnthropicRefreshNotSent();
    let body: string;
    try {
        body = await refreshRequest(credential, signal);
    } catch {
        // Nothing is sent before the request is ready: any failure to start the worker or build it is unsent.
        throw new AnthropicRefreshNotSent();
    }
    // The deadline may expire while the worker ends: an aborted fetch would send nothing, so say so here.
    if (signal.aborted) throw new AnthropicRefreshNotSent();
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
        throw provenNotSent(error) ? new AnthropicRefreshNotSent() : new AnthropicRefreshUnconfirmed();
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(await response.text());
    } catch {
        throw new AnthropicRefreshUnconfirmed();
    }
    if (response.status === 200 && !response.redirected) return decodeRefresh(parsed);
    throw (
        (response.redirected ? undefined : definitiveRefusal(response.status, parsed)) ??
        new AnthropicRefreshUnconfirmed()
    );
}
