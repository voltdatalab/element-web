/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createInterface } from "node:readline/promises";
import { isatty } from "node:tty";

import { ConfigError, loadConfig } from "./config.ts";
import { CredentialFile } from "./CredentialFile.ts";
import { CredentialManager } from "./CredentialManager.ts";
import { loginMessage, runLogin } from "./login.ts";
import { refreshWithPi } from "./piOAuth.ts";
import { probeReport, runProbe } from "./probe.ts";
import { createProxyServer, type LogEntry } from "./server.ts";

// Captured before any OAuth flow can replace the global fetch.
const nativeFetch = globalThis.fetch.bind(globalThis);

function log(entry: LogEntry): void {
    console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));
}

async function serve(env: NodeJS.ProcessEnv): Promise<void> {
    const config = loadConfig(env);
    const credentials = new CredentialManager({
        file: new CredentialFile(config.credentialFile),
        refresh: (credential, signal) => refreshWithPi(credential, nativeFetch, signal),
        log: (code) => log({ event: "credential", code }),
    });
    await credentials.load();
    const server = createProxyServer({ config, credentials, upstream: nativeFetch, log });
    server.listen(config.port, config.host, () =>
        log({ event: "listening", port: config.port, credential: credentials.status() }),
    );
    for (const signal of ["SIGTERM", "SIGINT"] as const)
        process.once(signal, () => {
            server.close();
            server.closeIdleConnections();
        });
}

async function login(env: NodeJS.ProcessEnv, args: string[]): Promise<void> {
    if (args.some((arg) => arg !== "--replace")) {
        console.error("Uso: login [--replace]");
        process.exitCode = 2;
        return;
    }
    const config = loadConfig(env, false);
    const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    try {
        await runLogin({
            file: new CredentialFile(config.credentialFile),
            replace: args.includes("--replace"),
            privateTty: [0, 1, 2].every(isatty),
            write: (text) => process.stdout.write(text),
            readCode: (signal) => terminal.question("Cole o código exibido pela Anthropic: ", { signal }),
            transport: nativeFetch,
        });
        console.log("Login Anthropic instalado. Inicie o proxy e rode a sonda (probe).");
    } catch (error) {
        console.error(loginMessage(error));
        process.exitCode = 1;
    } finally {
        terminal.close();
    }
}

async function probe(env: NodeJS.ProcessEnv): Promise<void> {
    const config = loadConfig(env);
    try {
        const result = await runProbe({
            url: env.ANTHROPIC_PROXY_PROBE_URL || `http://127.0.0.1:${config.port}`,
            key: config.clientKey,
            model: env.ANTHROPIC_PROXY_PROBE_MODEL || "claude-sonnet-4-6",
            transport: nativeFetch,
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
        console.error(error instanceof ConfigError ? `Configuração inválida: ${error.message}` : "Falha ao iniciar.");
        process.exitCode = 1;
        return;
    }
    console.error("Uso: cli.ts serve | login [--replace] | probe");
    process.exitCode = 2;
}

if (import.meta.main) void main(process.argv.slice(2));
