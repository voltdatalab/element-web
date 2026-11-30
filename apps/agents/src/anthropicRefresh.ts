/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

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
 * The token endpoint may have accepted the refresh, but its new tokens were not received: the request failed after it
 * could have been sent, the body was lost, or a 200 response could not be decoded. The old refresh token may already
 * be consumed, so it must not be reused or discarded blindly.
 */
export class AnthropicRefreshUnconfirmed extends Error {
    public constructor() {
        super("anthropic_oauth_refresh_unconfirmed");
    }
}

/** Failures before a connection exists prove the request was never sent. */
const notSent = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);

/** Map a token endpoint failure to a fixed reason. Only `invalid_grant` proves the refresh token is dead. */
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

async function postRefresh(body: string, signal: AbortSignal): Promise<string> {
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
        const code = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
        if (typeof code === "string" && notSent.has(code)) throw new Error("anthropic_oauth_refresh_failed");
        throw new AnthropicRefreshUnconfirmed();
    }
    if (response.ok && !response.redirected) {
        try {
            return await response.text();
        } catch {
            throw new AnthropicRefreshUnconfirmed();
        }
    }
    throw (await classifyTokenFailure(response)) ?? new Error("anthropic_oauth_refresh_failed");
}

type Message = { kind: "post"; body: string } | { kind: "done"; credential: OAuthCredential } | { kind: "failed" };

/**
 * Run Pi's native Anthropic refresh in its own JS realm, without replacing the server's fetch. A response without a
 * new refresh token keeps the current one; Pi 1.5.2 would otherwise store `undefined`.
 */
export async function refreshServiceAnthropic(
    credential: OAuthCredential,
    signal: AbortSignal,
): Promise<OAuthCredential> {
    signal.throwIfAborted();
    const worker = new Worker(new URL("./anthropicRefreshWorker.ts", import.meta.url), {
        workerData: credential,
        env: {},
        execArgv: [],
    });
    const failed = (): Error => new Error("anthropic_oauth_refresh_failed");
    let cancel: () => void = () => {};
    try {
        const next = await new Promise<OAuthCredential>((done, reject) => {
            // After a 200 body reached the worker, a failure means the tokens were issued but lost.
            let answered = false;
            cancel = () => reject(answered ? new AnthropicRefreshUnconfirmed() : failed());
            signal.addEventListener("abort", cancel, { once: true });
            worker.once("error", cancel);
            worker.once("exit", cancel);
            let requested = false;
            worker.on("message", (message: Message) => {
                if (message.kind === "done" && requested) return done(message.credential);
                if (message.kind !== "post" || requested) return cancel();
                requested = true;
                // The POST and response body use Pi's deadline. Once read, do not discard
                // already-rotated tokens if the timer expires during worker decoding.
                signal.removeEventListener("abort", cancel);
                void postRefresh(message.body, signal)
                    .then((body) => {
                        answered = true;
                        worker.postMessage(body);
                    })
                    .catch((error: unknown) =>
                        reject(
                            error instanceof AnthropicOAuthRejected || error instanceof AnthropicRefreshUnconfirmed
                                ? error
                                : failed(),
                        ),
                    );
            });
        });
        return {
            ...next,
            refresh: typeof next.refresh === "string" && next.refresh ? next.refresh : credential.refresh,
        };
    } finally {
        signal.removeEventListener("abort", cancel);
        await worker.terminate();
    }
}
