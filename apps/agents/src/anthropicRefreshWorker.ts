/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { parentPort, workerData } from "node:worker_threads";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { ANTHROPIC_TOKEN_URL } from "./anthropicRefresh.ts";

// Pi 1.5.2 has no per-refresh fetch option. Only this one-shot worker changes its fetch, to capture the native
// request body. It never sends anything or sees a response: the parent ends this worker before its own POST.
function run(): void {
    const port = parentPort;
    if (!port) throw new Error("refresh_worker_required");
    globalThis.fetch = async (url, init) => {
        if (url !== ANTHROPIC_TOKEN_URL || init?.method !== "POST" || typeof init.body !== "string")
            throw new Error("unexpected_refresh_request");
        port.postMessage({ kind: "post", body: init.body });
        return new Promise<Response>(() => {});
    };
    anthropicProvider()
        .auth.oauth!.refresh(workerData as OAuthCredential, new AbortController().signal)
        .catch(() => port.postMessage({ kind: "failed" }));
}

run();
