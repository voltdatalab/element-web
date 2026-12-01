/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { defaultIdentityRules } from "./claudeCodeIdentity.ts";
import { loadConfig, validClientKey } from "./config.ts";

const KEY = "proxy-shared-key-0123456789abcdef0123";

void test("defaults: internal port, volume file, Pi's Claude Code version and the Hermes-derived rules", () => {
    const config = loadConfig({ ANTHROPIC_PROXY_KEY: KEY });
    assert.deepEqual(config, {
        host: "0.0.0.0",
        port: 8788,
        clientKey: KEY,
        credentialFile: "/data/credential.json",
        claudeCodeVersion: "2.1.322",
        identity: defaultIdentityRules(),
    });
    // Compose passes unset variables as empty strings.
    assert.deepEqual(
        loadConfig({ ANTHROPIC_PROXY_KEY: KEY, HOST: "", PORT: "", ANTHROPIC_PROXY_TOOL_ALIASES: "" }),
        config,
    );
});

void test("the client key must be long, printable and never look like a subscription token", () => {
    for (const key of [undefined, "", "short", `${KEY} x`, `${KEY}sk-ant-oat01`, "x".repeat(257)]) {
        assert.equal(validClientKey(key), false);
        assert.throws(() => loadConfig({ ANTHROPIC_PROXY_KEY: key }), { message: "proxy_key_invalid" });
    }
    // The login command does not need the key.
    assert.equal(loadConfig({}, false).clientKey, "");
});

void test("identity rules are configurable and validated", () => {
    const config = loadConfig({
        ANTHROPIC_PROXY_KEY: KEY,
        ANTHROPIC_PROXY_SYSTEM_REPLACEMENTS: JSON.stringify([["Acme Bot", "Claude Code"]]),
        ANTHROPIC_PROXY_TOOL_ALIASES: JSON.stringify({ delegate: "hand_off" }),
        ANTHROPIC_PROXY_PROSE_ALIASES: JSON.stringify(["delegate"]),
        ANTHROPIC_PROXY_CLAUDE_CODE_VERSION: "2.2.0",
    });
    assert.deepEqual(config.identity, {
        systemReplacements: [["Acme Bot", "Claude Code"]],
        toolAliases: { delegate: "hand_off" },
        proseAliases: ["delegate"],
    });
    assert.equal(config.claudeCodeVersion, "2.2.0");
    // Default prose aliases follow the configured aliases.
    assert.deepEqual(
        loadConfig({ ANTHROPIC_PROXY_KEY: KEY, ANTHROPIC_PROXY_TOOL_ALIASES: "{}" }).identity.proseAliases,
        [],
    );
    for (const [name, value, code] of [
        ["ANTHROPIC_PROXY_SYSTEM_REPLACEMENTS", "{", "system_replacements_invalid"],
        ["ANTHROPIC_PROXY_SYSTEM_REPLACEMENTS", '[["", "x"]]', "system_replacements_invalid"],
        ["ANTHROPIC_PROXY_TOOL_ALIASES", '{"a b": "c"}', "tool_aliases_invalid"],
        ["ANTHROPIC_PROXY_TOOL_ALIASES", "[]", "tool_aliases_invalid"],
        ["ANTHROPIC_PROXY_PROSE_ALIASES", '["not_aliased"]', "prose_aliases_invalid"],
        ["ANTHROPIC_PROXY_CLAUDE_CODE_VERSION", "latest", "claude_code_version_invalid"],
        ["ANTHROPIC_PROXY_CREDENTIAL_FILE", "relative.json", "credential_file_invalid"],
        ["ANTHROPIC_PROXY_CREDENTIAL_FILE", "/data/../etc/credential.json", "credential_file_invalid"],
        ["PORT", "70000", "port_invalid"],
    ])
        assert.throws(() => loadConfig({ ANTHROPIC_PROXY_KEY: KEY, [name]: value }), { message: code });
});

void test("the default Claude Code version matches the one Pi 1.5.2 announces", () => {
    const pi = readFileSync(
        new URL(import.meta.resolve("@earendil-works/pi-ai/api/anthropic-messages")).pathname.replace(
            /anthropic-messages\.js$/u,
            "anthropic-messages.js",
        ),
        "utf8",
    );
    assert.match(pi, /const claudeCodeVersion = "2\.1\.322";/u);
});
