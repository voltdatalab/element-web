/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createAuthorization, exchangeCode, LoginError } from "./anthropicOAuth.ts";
import type { CredentialFile, Stamp } from "./CredentialFile.ts";
import { StoreLockError } from "./StoreLock.ts";

/** Printed before the URL. The URL itself is not a secret; the code Anthropic shows afterwards is. */
export const URL_NOTICE =
    "Abra a URL abaixo no seu navegador e entre com a conta destinada a esta instalação. " +
    "O código que a Anthropic mostrar depois é um segredo: cole-o só neste terminal (ele não aparece na tela).";

/** A refusal of the login command with a fixed reason. */
export class LoginRefused extends Error {
    public constructor(
        code: "private_tty_required" | "already_installed" | "credential_unreadable" | "changed" | "store_locked",
    ) {
        super(code);
    }
}

export interface LoginOptions {
    file: CredentialFile;
    /** Take the store's exclusive lock; held for the whole login. */
    lock: () => Promise<{ release(): Promise<void> }>;
    /** Explicit permission to replace a working (or unreadable) login. */
    replace: boolean;
    privateTty: boolean;
    write: (text: string) => void;
    /** Read the pasted `code#state` line without echoing it. */
    readCode: (signal: AbortSignal) => Promise<string>;
    transport: typeof fetch;
    signal?: AbortSignal;
}

/**
 * Install a new subscription login (PKCE, copy-code flow). The store lock keeps the proxy and any other login out for
 * the whole attempt, so this is the only writer; a working login is replaced only with `replace`.
 */
export async function runLogin(options: LoginOptions): Promise<void> {
    if (!options.privateTty) throw new LoginRefused("private_tty_required");
    let lock;
    try {
        lock = await options.lock();
    } catch (error) {
        if (error instanceof StoreLockError && error.message === "store_locked") throw new LoginRefused("store_locked");
        throw new LoginError("failed");
    }
    try {
        let expected: Stamp | null | undefined;
        try {
            const current = await options.file.read();
            // Refuse before creating a token family that could only be discarded.
            if (current?.record.state === "active" && !options.replace) throw new LoginRefused("already_installed");
            expected = current?.stamp ?? null;
        } catch (error) {
            if (error instanceof LoginRefused) throw error;
            if (!options.replace) throw new LoginRefused("credential_unreadable");
            expected = undefined;
        }
        const deadline = AbortSignal.timeout(15 * 60_000);
        const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
        const authorization = createAuthorization();
        options.write(`${URL_NOTICE}\n${authorization.url}\n`);
        const tokens = await exchangeCode(await options.readCode(signal), authorization, options.transport, signal);
        try {
            await options.file.write(
                {
                    version: 1,
                    state: "active",
                    access: tokens.access,
                    refresh: tokens.refresh || null,
                    expires: tokens.expires,
                },
                expected,
            );
        } catch (error) {
            if ((error as Error).message === "credential_changed") throw new LoginRefused("changed");
            throw new LoginError("failed");
        }
    } finally {
        await lock.release();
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
                return "O arquivo de credencial não é um registro privado válido. Repita com --replace para substituí-lo.";
            case "store_locked":
                return "O proxy (ou outro login) está usando a credencial. Pare o proxy antes do login.";
            default:
                return "O arquivo de credencial mudou durante o login. Nada foi gravado.";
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
