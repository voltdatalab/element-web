/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import type { CredentialFile } from "./CredentialFile.ts";
import { LoginError, loginWithPi, type PiAnthropicOAuth } from "./piOAuth.ts";

/** Printed before the URL: Pi sends the PKCE verifier as the URL's `state`, so the URL is a secret until used. */
export const URL_WARNING =
    "Atenção: esta URL contém o verificador PKCE e vale como segredo até o código ser trocado. " +
    "Abra-a só no seu navegador; não a cole em chat, histórico ou captura de tela.";

/** A refusal of the login command with a fixed reason. */
export class LoginRefused extends Error {
    public constructor(code: "private_tty_required" | "already_installed" | "credential_unreadable" | "changed") {
        super(code);
    }
}

export interface LoginOptions {
    file: CredentialFile;
    /** Explicit permission to replace a working login. */
    replace: boolean;
    privateTty: boolean;
    write: (text: string) => void;
    readCode: (signal: AbortSignal) => Promise<string>;
    transport: typeof fetch;
    oauth?: PiAnthropicOAuth;
    signal?: AbortSignal;
}

/**
 * Install a new subscription login with Pi's copy-code flow. Run it with the proxy stopped: the file is written only
 * if it is still the one read before the login started, and a working login is replaced only with `replace`.
 */
export async function runLogin(options: LoginOptions): Promise<void> {
    if (!options.privateTty) throw new LoginRefused("private_tty_required");
    let current;
    try {
        current = await options.file.read();
    } catch {
        throw new LoginRefused("credential_unreadable");
    }
    // Refuse before creating a token family that could only be discarded.
    if (current?.record.state === "active" && !options.replace) throw new LoginRefused("already_installed");
    const deadline = AbortSignal.timeout(15 * 60_000);
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
    const credential = await loginWithPi(
        { signal, readCode: options.readCode, showUrl: (url) => options.write(`${URL_WARNING}\n${url}\n`) },
        options.transport,
        options.oauth,
    );
    try {
        await options.file.write(
            {
                version: 1,
                state: "active",
                access: credential.access,
                refresh: credential.refresh ? credential.refresh : null,
                expires: credential.expires,
            },
            current?.stamp ?? null,
        );
    } catch (error) {
        if ((error as Error).message === "credential_changed") throw new LoginRefused("changed");
        throw new LoginError("failed");
    }
}

/** Fixed operator message for a login outcome; never includes a code, token or URL. */
export function loginMessage(error: unknown): string {
    if (error instanceof LoginRefused) {
        switch (error.message) {
            case "private_tty_required":
                return "Execute o login em um terminal interativo privado.";
            case "already_installed":
                return "Credencial já instalada. Para substituí-la, pare o proxy e repita com --replace.";
            case "credential_unreadable":
                return "O arquivo de credencial existe mas não é um registro privado válido. Consulte o README.";
            default:
                return "O arquivo de credencial mudou durante o login (o proxy estava rodando?). Nada foi gravado.";
        }
    }
    if (error instanceof LoginError) {
        switch (error.reason) {
            case "state_mismatch":
                return "O código colado não pertence a este login (state divergente). Inicie o login novamente.";
            case "forbidden":
                return "A Anthropic recusou o login (403). A conta pode estar limitada ou bloqueada.";
            case "rate_limited":
                return "A Anthropic limitou as tentativas de login (429). Aguarde antes de tentar novamente.";
            case "rejected":
                return "A Anthropic recusou o código (expirado, já usado ou inválido). Inicie o login novamente.";
            default:
                break;
        }
    }
    return "Falha no login Anthropic.";
}
