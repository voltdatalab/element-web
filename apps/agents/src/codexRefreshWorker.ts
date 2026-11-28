/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { parentPort, workerData } from "node:worker_threads";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";

// Pi 1.5.2 has no per-refresh fetch option. Only this one-shot worker changes
// its fetch; the parent owns the fixed endpoint, redirect policy and deadline.
async function run(): Promise<void> {
    const port = parentPort;
    if (!port) throw new Error("refresh_worker_required");
    globalThis.fetch = async (url, init) => {
        if (
            url !== "https://auth.openai.com/oauth/token" ||
            init?.method !== "POST" ||
            !(init.body instanceof URLSearchParams)
        ) {
            throw new Error("unexpected_refresh_request");
        }
        const form = init.body.toString();
        const body = await new Promise<string>((done) => {
            port.once("message", done);
            port.postMessage({ kind: "post", form });
        });
        return new Response(body);
    };
    try {
        const credential = await openaiCodexProvider().auth.oauth!.refresh(
            workerData as OAuthCredential,
            new AbortController().signal,
        );
        port.postMessage({ kind: "done", credential });
    } catch {
        // Native exceptions can contain the raw token response.
        port.postMessage({ kind: "failed" });
    } finally {
        port.close();
    }
}

void run();
