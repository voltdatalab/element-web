/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, cpSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    DelegationConfigError,
    describeStartupError,
    loadDelegationFactories,
    readDelegationConfig,
} from "./delegationConfig.ts";
import { ServiceCodexCredentials } from "./ServiceCodexCredentials.ts";
import { FactoryManifestError } from "./FactoryManifest.ts";

const AGENT = "0b9a43c2-6a1e-4f43-9d2e-1f0c7c1d2e3f";
const FACTORIES = path.join(import.meta.dirname, "factories");

void test("delegation is off unless ELEMENT_AGENTS_DELEGATION is exactly 1", () => {
    const bindings = JSON.stringify({ [AGENT]: "principal" });
    for (const value of [undefined, "", "0", "true", "yes", " 1", "1 ", "on"]) {
        const config = readDelegationConfig({
            ELEMENT_AGENTS_DELEGATION: value,
            ELEMENT_AGENTS_FACTORY_BINDINGS: bindings,
        });
        assert.deepEqual(config, { enabled: false }, String(value));
    }
    // With the feature off even an invalid binding is ignored, so current deployments start as before.
    assert.deepEqual(readDelegationConfig({ ELEMENT_AGENTS_FACTORY_BINDINGS: "{not json" }), { enabled: false });
    const on = readDelegationConfig({ ELEMENT_AGENTS_DELEGATION: "1", ELEMENT_AGENTS_FACTORY_BINDINGS: bindings });
    assert.equal(on.enabled, true);
    assert.deepEqual(on.enabled && [...on.bindings], [[AGENT, "principal"]]);
    const empty = readDelegationConfig({ ELEMENT_AGENTS_DELEGATION: "1" });
    assert.deepEqual(empty.enabled && [...empty.bindings], []);
});

void test("an invalid binding fails with a stable code and never echoes the configured value", () => {
    const secret = "PRIVATE_VALUE_\u001b[2J";
    const cases = [
        `{${secret}`,
        JSON.stringify([AGENT]),
        JSON.stringify(null),
        JSON.stringify({ [secret]: "principal" }),
        JSON.stringify({ [AGENT]: secret }),
        JSON.stringify({ [AGENT]: 7 }),
        JSON.stringify({ [AGENT.toUpperCase()]: "principal" }),
        JSON.stringify({ [AGENT]: "Principal" }),
    ];
    for (const value of cases) {
        assert.throws(
            () => readDelegationConfig({ ELEMENT_AGENTS_DELEGATION: "1", ELEMENT_AGENTS_FACTORY_BINDINGS: value }),
            (error: unknown) => {
                assert.ok(error instanceof DelegationConfigError);
                assert.equal(error.code, "delegation_bindings_invalid");
                assert.ok(!error.message.includes("PRIVATE_VALUE"), error.message);
                assert.ok(!error.message.includes("principal"), error.message);
                assert.equal(describeStartupError(error), "delegation_bindings_invalid");
                return true;
            },
            value,
        );
    }
});

void test("bound factories load once from the service's own manifests and keep their hash", async () => {
    const config = readDelegationConfig({
        ELEMENT_AGENTS_DELEGATION: "1",
        ELEMENT_AGENTS_FACTORY_BINDINGS: JSON.stringify({
            [AGENT]: "principal",
            [AGENT.replace("0b", "1b")]: "principal",
        }),
    });
    assert.ok(config.enabled);
    const factories = await loadDelegationFactories(config, FACTORIES);
    assert.equal(factories.size, 2);
    const first = factories.get(AGENT)!;
    assert.equal(first.factory, "principal");
    assert.match(first.hash, /^[a-f0-9]{64}$/);
    // Both agents share the one resolved copy that was loaded at startup.
    assert.equal(factories.get(AGENT.replace("0b", "1b")), first);
});

void test("a missing or broken manifest fails startup with only its code and path", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-factories-"));
    try {
        cpSync(FACTORIES, dir, { recursive: true });
        const config = readDelegationConfig({
            ELEMENT_AGENTS_DELEGATION: "1",
            ELEMENT_AGENTS_FACTORY_BINDINGS: JSON.stringify({ [AGENT]: "ausente" }),
        });
        assert.ok(config.enabled);
        await assert.rejects(loadDelegationFactories(config, dir), (error: unknown) => {
            assert.ok(error instanceof FactoryManifestError);
            assert.match(describeStartupError(error)!, /^factory_manifest_invalid [a-z_]+ \S+$/);
            return true;
        });
        mkdirSync(path.join(dir, "quebrada"));
        writeFileSync(path.join(dir, "quebrada", "factory.yaml"), "PRIVATE_MANIFEST_TEXT: [\n");
        writeFileSync(path.join(dir, "quebrada", "risk.yaml"), "version: 1\n");
        const broken = readDelegationConfig({
            ELEMENT_AGENTS_DELEGATION: "1",
            ELEMENT_AGENTS_FACTORY_BINDINGS: JSON.stringify({ [AGENT]: "quebrada" }),
        });
        assert.ok(broken.enabled);
        await assert.rejects(loadDelegationFactories(broken, dir), (error: unknown) => {
            const described = describeStartupError(error)!;
            assert.match(described, /^factory_manifest_invalid yaml_syntax quebrada\/factory\.yaml/);
            assert.ok(!described.includes("PRIVATE_MANIFEST_TEXT"));
            return true;
        });
        assert.equal(describeStartupError(new Error("PRIVATE_MANIFEST_TEXT")), undefined);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("enabled API requires Codex and its owned store before the configured listen port", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "codex-gate-"));
    try {
        const stub =
            "import {Server} from 'node:http'; Server.prototype.listen=()=>{console.log('unexpected-listen');throw Error('offline_stop')};";
        const oauth = path.join(root, "owned", "oauth.json"),
            access = path.join(root, "access.json");
        writeFileSync(access, JSON.stringify({ access: "synthetic-legacy", expires: Date.now() + 3_600_000 }), {
            mode: 0o600,
        });
        for (const [provider, owned] of [
            ["openai", false],
            ["openai-codex", false],
            ["openai-codex", true],
        ] as const) {
            if (owned)
                await new ServiceCodexCredentials(oauth, access).installLogin({
                    access: "synthetic-owned",
                    refresh: "synthetic-refresh",
                    expires: Date.now() + 3_600_000,
                });
            const result = spawnSync(
                process.execPath,
                [
                    "--import",
                    "data:text/javascript," + encodeURIComponent(stub),
                    path.join(import.meta.dirname, "server.ts"),
                ],
                {
                    encoding: "utf8",
                    env: {
                        PATH: process.env.PATH,
                        HOME: root,
                        TMPDIR: tmpdir(),
                        MATRIX_HOMESERVER: "https://invalid.test",
                        MATRIX_SERVER_NAME: "test",
                        MATRIX_ADMIN_TOKEN: "synthetic",
                        ELEMENT_AGENTS_ALLOWED_USERS: "@owner:test",
                        ELEMENT_AGENTS_STATE_DIR: path.join(root, provider),
                        PI_MODEL: "gpt-6.1-sol",
                        PI_PROVIDER: provider,
                        PI_CODEX_OAUTH_FILE: oauth,
                        PI_CODEX_ACCESS_FILE: access,
                        OPENAI_API_KEY: "fixture",
                        ELEMENT_AGENTS_DELEGATION: "1",
                        ELEMENT_AGENTS_FACTORY_BINDINGS: JSON.stringify({ [AGENT]: "principal" }),
                    },
                },
            );
            assert.equal(result.status, 1);
            assert.equal(result.stdout.trim(), owned ? "unexpected-listen" : "");
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
