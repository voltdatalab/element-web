/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { isatty } from "node:tty";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { OAuthCredential } from "@earendil-works/pi-ai";

import { CredentialAlreadyInstalled, installServiceCodexLogin } from "./ServiceCodexCredentials.ts";

const verify = "https://auth.openai.com/codex/device";
const endpoints = new Set([
    "https://auth.openai.com/api/accounts/deviceauth/usercode",
    "https://auth.openai.com/api/accounts/deviceauth/token",
    "https://auth.openai.com/oauth/token",
]);

interface LoginOptions {
    privateTty: boolean;
    write: (text: string) => void;
    install: (credentials: OAuthCredential) => Promise<void>;
    transport: typeof fetch;
    signal?: AbortSignal;
}

/** Run in a dedicated CLI process, never inside the API server. */
export async function runDeviceLogin(options: LoginOptions): Promise<void> {
    if (!options.privateTty) throw new Error("private_tty_required");
    const deadline = AbortSignal.timeout(15 * 60_000);
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
    const previous = globalThis.fetch;
    let credential: OAuthCredential;
    try {
        // Pi 1.5.2 uses global fetch; constrain its requests for this CLI process only.
        globalThis.fetch = (url, init) => {
            if (typeof url !== "string" || !endpoints.has(url) || init?.method !== "POST") {
                throw new Error("unexpected_endpoint");
            }
            return options.transport(url, {
                ...init,
                redirect: "error",
                signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            });
        };
        credential = await openaiCodexProvider().auth.oauth!.login({
            signal,
            prompt: async (prompt) => {
                if (prompt.type === "select" && prompt.options.some((o) => o.id === "device_code"))
                    return "device_code";
                throw new Error("unexpected_prompt");
            },
            notify: (event) => {
                if (
                    event.type !== "device_code" ||
                    event.verificationUri !== verify ||
                    typeof event.userCode !== "string" ||
                    event.userCode.length < 4 ||
                    event.userCode.length > 32 ||
                    /[^A-Z0-9-]/u.test(event.userCode) ||
                    !/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/u.test(event.userCode)
                )
                    throw new Error("invalid_challenge");
                options.write(`${verify}\n${event.userCode}\n`);
            },
        });
        signal.throwIfAborted();
        if (
            typeof credential.refresh !== "string" ||
            !credential.refresh ||
            !Number.isSafeInteger(credential.expires) ||
            credential.expires <= Date.now()
        )
            throw new Error("invalid_credential");
    } catch {
        // Pi errors may embed the response body; do not propagate them even as a cause.
        throw new Error("device_login_failed");
    } finally {
        globalThis.fetch = previous;
    }
    try {
        await options.install(credential);
    } catch (error) {
        if (error instanceof CredentialAlreadyInstalled) throw new CredentialAlreadyInstalled();
        throw new Error("device_login_failed");
    }
}

async function main(): Promise<void> {
    try {
        await runDeviceLogin({
            privateTty: [0, 1, 2].every(isatty),
            write: (text) => process.stdout.write(text),
            install: installServiceCodexLogin,
            transport: globalThis.fetch,
        });
    } catch (error) {
        console.error(
            error instanceof CredentialAlreadyInstalled
                ? "Credencial já instalada. Consulte apps/agents/README.md#substituir-o-login-codex-instalado."
                : "Falha no login do dispositivo.",
        );
        process.exitCode = 1;
    }
}
if (import.meta.main) void main();
