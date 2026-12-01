/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import path from "node:path";
import { isatty } from "node:tty";

import { ConfigError, loadConfig } from "./config.ts";
import { CredentialFile } from "./CredentialFile.ts";
import { readHiddenLine } from "./hiddenInput.ts";
import { loginMessage, runLogin } from "./login.ts";
import { probeReport, runProbe } from "./probe.ts";
import type { LogEntry } from "./server.ts";
import { startProxy } from "./service.ts";
import { StoreLock, StoreLockError } from "./StoreLock.ts";

function log(entry: LogEntry): void {
    console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));
}

async function serve(env: NodeJS.ProcessEnv): Promise<void> {
    const config = loadConfig(env);
    const running = await startProxy(config, { upstream: fetch, tokenTransport: fetch, log });
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void running.close());
}

async function login(env: NodeJS.ProcessEnv, args: string[]): Promise<void> {
    if (args.some((arg) => arg !== "--replace")) {
        console.error("Uso: login [--replace]");
        process.exitCode = 2;
        return;
    }
    const config = loadConfig(env, false);
    try {
        await runLogin({
            file: new CredentialFile(config.credentialFile),
            lock: () => StoreLock.acquire(path.dirname(config.credentialFile)),
            replace: args.includes("--replace"),
            privateTty: [0, 1, 2].every(isatty),
            write: (text) => process.stdout.write(text),
            readCode: (signal) =>
                readHiddenLine(process.stdin, process.stdout, "Cole o código exibido pela Anthropic: ", signal),
            transport: fetch,
        });
        console.log("Login Anthropic instalado. Inicie o proxy e rode a sonda (probe).");
    } catch (error) {
        console.error(loginMessage(error));
        process.exitCode = 1;
    }
}

async function probe(env: NodeJS.ProcessEnv): Promise<void> {
    const config = loadConfig(env);
    try {
        const result = await runProbe({
            url: env.ANTHROPIC_PROXY_PROBE_URL || `http://127.0.0.1:${config.port}`,
            key: config.clientKey,
            model: env.ANTHROPIC_PROXY_PROBE_MODEL || "claude-sonnet-4-6",
            transport: fetch,
        });
        console.log(probeReport(result));
        if (result.status !== 200) process.exitCode = 1;
    } catch {
        console.error("Sonda falhou: proxy inacessível.");
        process.exitCode = 1;
    }
}

async function main(argv: string[]): Promise<void> {
    const [command = "serve", ...args] = argv;
    try {
        if (command === "serve" && args.length === 0) return await serve(process.env);
        if (command === "login") return await login(process.env, args);
        if (command === "probe" && args.length === 0) return await probe(process.env);
    } catch (error) {
        if (error instanceof ConfigError) console.error(`Configuração inválida: ${error.message}`);
        else if (error instanceof StoreLockError) console.error(`Falha ao iniciar: ${error.message}`);
        else console.error("Falha ao iniciar.");
        process.exitCode = 1;
        return;
    }
    console.error("Uso: cli.ts serve | login [--replace] | probe");
    process.exitCode = 2;
}

if (import.meta.main) void main(process.argv.slice(2));
