/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import path from "node:path";

import { defaultIdentityRules, type IdentityRules } from "./claudeCodeIdentity.ts";

/** Everything the proxy reads from its environment. Nothing here is secret except `clientKey`. */
export interface ProxyConfig {
    host: string;
    port: number;
    /** Shared key the Element Agents API sends as `x-api-key`. */
    clientKey: string;
    /** The proxy's only credential file: one OAuth login, owned by this process. */
    credentialFile: string;
    /** Version announced as `user-agent: claude-code/<version> (external, cli)`. */
    claudeCodeVersion: string;
    identity: IdentityRules;
}

/** Same rule as the Element Agents side: printable ASCII, never shaped like a subscription token. */
export function validClientKey(value: unknown): value is string {
    return typeof value === "string" && /^[\x21-\x7e]{32,256}$/u.test(value) && !value.includes("sk-ant-oat");
}

/** Configuration error with a fixed code; never echoes a value. */
export class ConfigError extends Error {
    public constructor(code: string) {
        super(code);
    }
}

function json(value: string | undefined, code: string): unknown {
    if (!value) return undefined;
    try {
        return JSON.parse(value);
    } catch {
        throw new ConfigError(code);
    }
}

/** `[["from", "to"], ...]`: literal, case-sensitive replacements applied to every system text block. */
function replacements(value: string | undefined): [string, string][] | undefined {
    const parsed = json(value, "system_replacements_invalid");
    if (parsed === undefined) return undefined;
    if (
        !Array.isArray(parsed) ||
        !parsed.every(
            (pair) =>
                Array.isArray(pair) &&
                pair.length === 2 &&
                typeof pair[0] === "string" &&
                pair[0].length > 0 &&
                typeof pair[1] === "string",
        )
    )
        throw new ConfigError("system_replacements_invalid");
    return parsed as [string, string][];
}

const toolName = /^[A-Za-z0-9_-]{1,64}$/u;

/** `{"tool": "alias"}`: wire aliases for tool names the billing classifier fingerprints. */
function aliases(value: string | undefined): Record<string, string> | undefined {
    const parsed = json(value, "tool_aliases_invalid");
    if (parsed === undefined) return undefined;
    if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        !Object.entries(parsed).every(
            ([name, alias]) => toolName.test(name) && typeof alias === "string" && toolName.test(alias),
        )
    )
        throw new ConfigError("tool_aliases_invalid");
    return { ...(parsed as Record<string, string>) };
}

/** `["tool", ...]`: aliased names that are also safe to rewrite in prose (system and tool descriptions). */
function proseAliases(value: string | undefined, toolAliases: Record<string, string>): string[] | undefined {
    const parsed = json(value, "prose_aliases_invalid");
    if (parsed === undefined) return undefined;
    if (!Array.isArray(parsed) || !parsed.every((name) => typeof name === "string" && Object.hasOwn(toolAliases, name)))
        throw new ConfigError("prose_aliases_invalid");
    return parsed as string[];
}

/** Read and validate the proxy configuration. `requireKey` is false only for the login command. */
export function loadConfig(env: NodeJS.ProcessEnv, requireKey = true): ProxyConfig {
    const clientKey = env.ANTHROPIC_PROXY_KEY ?? "";
    if (requireKey && !validClientKey(clientKey)) throw new ConfigError("proxy_key_invalid");
    const credentialFile = env.ANTHROPIC_PROXY_CREDENTIAL_FILE || "/data/credential.json";
    if (!path.isAbsolute(credentialFile) || path.normalize(credentialFile) !== credentialFile)
        throw new ConfigError("credential_file_invalid");
    const port = Number(env.PORT || "8788");
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new ConfigError("port_invalid");
    const claudeCodeVersion = env.ANTHROPIC_PROXY_CLAUDE_CODE_VERSION || "2.1.322";
    if (!/^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$/u.test(claudeCodeVersion))
        throw new ConfigError("claude_code_version_invalid");
    const defaults = defaultIdentityRules();
    const toolAliases = aliases(env.ANTHROPIC_PROXY_TOOL_ALIASES) ?? defaults.toolAliases;
    return {
        host: env.HOST || "0.0.0.0",
        port,
        clientKey,
        credentialFile,
        claudeCodeVersion,
        identity: {
            systemReplacements: replacements(env.ANTHROPIC_PROXY_SYSTEM_REPLACEMENTS) ?? defaults.systemReplacements,
            toolAliases,
            proseAliases:
                proseAliases(env.ANTHROPIC_PROXY_PROSE_ALIASES, toolAliases) ??
                defaults.proseAliases.filter((name) => Object.hasOwn(toolAliases, name)),
        },
    };
}
