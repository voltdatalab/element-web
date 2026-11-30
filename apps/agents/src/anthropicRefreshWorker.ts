/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { parentPort, workerData } from "node:worker_threads";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { ANTHROPIC_TOKEN_URL } from "./anthropicRefresh.ts";

// Pi 1.5.2 has no per-refresh fetch option. Only this one-shot worker changes
// its fetch; the parent owns the fixed endpoint, redirect policy and deadline.
async function run(): Promise<void> {
    const port = parentPort;
    if (!port) throw new Error("refresh_worker_required");
    globalThis.fetch = async (url, init) => {
        if (url !== ANTHROPIC_TOKEN_URL || init?.method !== "POST" || typeof init.body !== "string") {
            throw new Error("unexpected_refresh_request");
        }
        const body = init.body;
        if (JSON.parse(body)?.grant_type !== "refresh_token") throw new Error("unexpected_refresh_request");
        const response = await new Promise<string>((done) => {
            port.once("message", done);
            port.postMessage({ kind: "post", body });
        });
        return new Response(response);
    };
    try {
        const credential = await anthropicProvider().auth.oauth!.refresh(
            workerData as OAuthCredential,
            new AbortController().signal,
        );
        port.postMessage({ kind: "done", credential });
    } catch {
        // Native exceptions embed the raw token response.
        port.postMessage({ kind: "failed" });
    } finally {
        port.close();
    }
}

void run();
