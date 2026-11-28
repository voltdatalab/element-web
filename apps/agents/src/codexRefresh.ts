/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { Worker } from "node:worker_threads";
import type { OAuthCredential } from "@earendil-works/pi-ai";

/** Definitive rejection by the token endpoint; never includes provider-supplied text. */
export class CodexRefreshRevoked extends Error {}

async function postRefresh(form: string, signal: AbortSignal): Promise<string> {
    const response = await fetch("https://auth.openai.com/oauth/token", {
        method: "POST",
        body: new URLSearchParams(form),
        redirect: "error",
        signal,
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    if (response.ok && !response.redirected) return response.text();
    if (!response.redirected && (response.status === 400 || response.status === 401)) {
        const body = await response.json().catch(() => undefined);
        const code = typeof body?.error === "string" ? body.error : body?.error?.code;
        if (
            ["invalid_grant", "refresh_token_reused", "refresh_token_revoked", "refresh_token_expired"].includes(code)
        ) {
            throw new CodexRefreshRevoked("codex_refresh_revoked");
        }
    }
    throw new Error("codex_refresh_failed");
}

type Message = { kind: "post"; form: string } | { kind: "done"; credential: OAuthCredential } | { kind: "failed" };

/** Run Pi's native refresh in its own JS realm, without replacing the server's fetch. */
export async function refreshServiceCodex(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
    signal.throwIfAborted();
    const worker = new Worker(new URL("./codexRefreshWorker.ts", import.meta.url), {
        workerData: credential,
        env: {},
        execArgv: [],
    });
    const failed = (): Error => new Error("codex_refresh_failed");
    let cancel: () => void = () => {};
    try {
        return await new Promise<OAuthCredential>((done, reject) => {
            cancel = () => reject(failed());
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
                void postRefresh(message.form, signal)
                    .then((body) => worker.postMessage(body))
                    .catch((error: unknown) => {
                        reject(error instanceof CodexRefreshRevoked ? error : failed());
                    });
            });
        });
    } finally {
        signal.removeEventListener("abort", cancel);
        await worker.terminate();
    }
}
