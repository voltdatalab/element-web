/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createInterface } from "node:readline/promises";
import { isatty } from "node:tty";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import type { OAuthCredential } from "@earendil-works/pi-ai";

import { AnthropicOAuthRejected, ANTHROPIC_TOKEN_URL, classifyTokenFailure } from "./anthropicRefresh.ts";
import { CredentialAlreadyInstalled } from "./ServiceCodexCredentials.ts";
import { installServiceAnthropicLogin, ServiceAnthropicCredentials } from "./ServiceAnthropicCredentials.ts";

const authorize = "https://claude.ai/oauth/authorize";
const redirect = "https://platform.claude.com/oauth/code/callback";
const base64url = /^[A-Za-z0-9_-]+$/u;

/**
 * Printed before the URL. Pi 1.5.2 sends the PKCE verifier as the URL's `state`, so the URL is a secret until its code
 * has been exchanged.
 */
export const authorizationUrlWarning =
    "Atenção: esta URL contém o verificador PKCE e vale como segredo até o código ser trocado. " +
    "Abra-a só no seu navegador; não a cole em chat, histórico ou captura de tela.";

/** The pasted code does not carry the state of this login attempt. */
export class LoginStateMismatch extends Error {
    public constructor() {
        super("login_state_mismatch");
    }
}

interface LoginOptions {
    privateTty: boolean;
    write: (text: string) => void;
    /** One line typed by the operator in the same private terminal. */
    readCode: (signal: AbortSignal) => Promise<string>;
    installed: () => Promise<boolean>;
    install: (credentials: OAuthCredential) => Promise<void>;
    transport: typeof fetch;
    signal?: AbortSignal;
}

/** Accept only Pi's copy-code authorization URL: PKCE S256 and a fresh state for the fixed redirect. */
function challengeState(url: string): string {
    const parsed = new URL(url);
    const params = parsed.searchParams;
    const state = params.get("state");
    if (
        `${parsed.origin}${parsed.pathname}` !== authorize ||
        params.get("response_type") !== "code" ||
        params.get("redirect_uri") !== redirect ||
        params.get("code_challenge_method") !== "S256" ||
        !/^[A-Za-z0-9_-]{43}$/u.test(params.get("code_challenge") ?? "") ||
        !params.get("client_id") ||
        !state ||
        state.length < 32 ||
        !base64url.test(state)
    )
        throw new Error("invalid_challenge");
    return state;
}

/** Run in a dedicated CLI process, never inside the API server. Uses Pi's native copy-code flow. */
export async function runAnthropicLogin(options: LoginOptions): Promise<void> {
    if (!options.privateTty) throw new Error("private_tty_required");
    // Refuse before creating a new token family that could only be discarded.
    if (await options.installed()) throw new CredentialAlreadyInstalled();
    const deadline = AbortSignal.timeout(15 * 60_000);
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
    const previous = globalThis.fetch;
    let state: string | undefined;
    let refused: AnthropicOAuthRejected | undefined;
    let mismatch = false;
    // One pasted code and one exchange per attempt; any error ends the attempt.
    let pasted = false;
    let exchanged = false;
    let credential: OAuthCredential;
    try {
        // Pi 1.5.2 uses global fetch; constrain its requests for this CLI process only.
        globalThis.fetch = async (url, init) => {
            if (
                url !== ANTHROPIC_TOKEN_URL ||
                init?.method !== "POST" ||
                typeof init.body !== "string" ||
                JSON.parse(init.body)?.grant_type !== "authorization_code" ||
                exchanged
            )
                throw new Error("unexpected_endpoint");
            exchanged = true;
            const response = await options.transport(url, {
                ...init,
                redirect: "error",
                signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            });
            if (!response.ok) refused = await classifyTokenFailure(response.clone());
            return response;
        };
        credential = await anthropicProvider().auth.oauth!.login({
            signal,
            prompt: async (prompt) => {
                if (prompt.type === "select" && prompt.options.some((o) => o.id === "copy_code")) return "copy_code";
                if (prompt.type !== "manual_code" || !state || pasted) throw new Error("unexpected_prompt");
                pasted = true;
                const input = (await options.readCode(signal)).trim();
                const split = input.indexOf("#");
                // Anthropic shows code#state. Require this attempt's state (CSRF); never accept a bare code.
                if (split <= 0 || !base64url.test(input.slice(0, split)) || input.slice(split + 1) !== state) {
                    mismatch = true;
                    throw new LoginStateMismatch();
                }
                return input;
            },
            notify: (event) => {
                if (event.type === "progress") return;
                if (event.type !== "auth_url" || state) throw new Error("invalid_challenge");
                state = challengeState(event.url);
                options.write(`${authorizationUrlWarning}\n${event.url}\n`);
            },
        });
        signal.throwIfAborted();
        if (
            typeof credential.access !== "string" ||
            !credential.access.startsWith("sk-ant-oat") ||
            typeof credential.refresh !== "string" ||
            !credential.refresh ||
            !Number.isSafeInteger(credential.expires) ||
            credential.expires <= Date.now()
        )
            throw new Error("invalid_credential");
    } catch {
        // Pi errors embed the token response and the URL; do not propagate them even as a cause.
        if (mismatch) throw new LoginStateMismatch();
        if (refused) throw new AnthropicOAuthRejected(refused.reason);
        throw new Error("anthropic_login_failed");
    } finally {
        globalThis.fetch = previous;
    }
    try {
        await options.install(credential);
    } catch (error) {
        if (error instanceof CredentialAlreadyInstalled) throw new CredentialAlreadyInstalled();
        throw new Error("anthropic_login_failed");
    }
}

/** Fixed operator message for a login outcome; never includes a code, token or URL. */
export function loginFailureMessage(error: unknown): string {
    if (error instanceof CredentialAlreadyInstalled)
        return "Credencial já instalada. Consulte apps/agents/README.md#substituir-o-login-anthropic-instalado.";
    if (error instanceof LoginStateMismatch)
        return "O código colado não pertence a este login (state divergente). Inicie o login novamente.";
    if (error instanceof AnthropicOAuthRejected) {
        if (error.reason === "forbidden")
            return "A Anthropic recusou o login (403). A conta pode estar limitada ou bloqueada.";
        if (error.reason === "rate_limited")
            return "A Anthropic limitou as tentativas de login (429). Aguarde antes de tentar novamente.";
        return "A Anthropic recusou o código (expirado, já usado ou inválido). Inicie o login novamente.";
    }
    if (error instanceof Error && error.message === "model_credential_renewal_unconfirmed")
        return "Renovação Anthropic não confirmada. Consulte apps/agents/README.md#recuperar-model_credential_renewal_unconfirmed.";
    if (error instanceof Error && error.message === "private_tty_required")
        return "Execute o login em um terminal interativo privado.";
    return "Falha no login Anthropic.";
}

async function main(): Promise<void> {
    const store = ServiceAnthropicCredentials.fromEnv(process.env);
    const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    try {
        await runAnthropicLogin({
            privateTty: [0, 1, 2].every(isatty),
            write: (text) => process.stdout.write(text),
            readCode: (signal) => terminal.question("Cole o código exibido pela Anthropic: ", { signal }),
            installed: async () => (await store.read("anthropic")) !== undefined,
            install: installServiceAnthropicLogin,
            transport: globalThis.fetch,
        });
        console.log("Login Anthropic instalado.");
    } catch (error) {
        console.error(loginFailureMessage(error));
        process.exitCode = 1;
    } finally {
        terminal.close();
    }
}
if (import.meta.main) void main();
