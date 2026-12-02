/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { countStoredSecrets, detectSecrets, secretKinds, type SecretKind } from "./secretBarrier.ts";
import { AgentStore } from "./store.ts";

// Every synthetic credential is assembled at run time so secret scanners do not flag this file.
const join = (...parts: string[]): string => parts.join("");
const mixed = (length: number, alphabet = "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz"): string =>
    alphabet.repeat(Math.ceil(length / alphabet.length)).slice(0, length);
const github = join("gh", "p_", mixed(36));

const positives: [SecretKind, string][] = [
    ["private_key", join("-----BEGIN ", "RSA PRIVATE KEY-----")],
    ["private_key", join("-----BEGIN ", "OPENSSH PRIVATE KEY-----")],
    ["private_key", join("-----BEGIN ", "PGP PRIVATE KEY BLOCK-----")],
    ["aws", join("AK", "IA", "Q3RT7YB2KX9MWPLZ")],
    ["github", github],
    ["github", join("github", "_pat_", mixed(60))],
    ["gitlab", join("glpat", "-", mixed(20))],
    ["anthropic", join("sk-", "ant-api03-", mixed(40))],
    ["anthropic", join("sk-", "ant-oat01-", mixed(40))],
    ["openai", join("sk-", "proj-", mixed(40))],
    ["google", join("AI", "za", mixed(35))],
    ["google", join("ya", "29.", mixed(30))],
    ["slack", join("xo", "xb-", "1234567890-", mixed(20))],
    ["stripe", join("sk", "_live_", mixed(24))],
    ["matrix", join("sy", "t_", "dXNlcm5hbWU", "_", mixed(20), "_", "1a2B3c")],
    ["telegram", join("123456789", ":AA", mixed(33))],
    ["npm", join("np", "m_", mixed(36))],
    ["pypi", join("py", "pi-AgE", mixed(60))],
    ["digitalocean", join("do", "p_v1_", "0123456789abcdef".repeat(4))],
    // A JWT without exp or sub still blocks.
    ["jwt", join("ey", "JhbGciOiJIUzI1NiJ9", ".", "ey", "Jmb28iOiJiYXIifQ", ".", mixed(43))],
    ["url_password", "postgres://admin:x@db.internal:5432/app"],
    ["url_password", "https://u:a1@example.org/"],
];
void test("secret barrier: each format blocks; documentation examples and placeholders do not", () => {
    for (const [kind, value] of positives) {
        assert.deepEqual(secretKinds(`antes ${value} depois`), [kind], kind);
        assert.deepEqual(detectSecrets({ body: value })?.kinds, [kind], kind);
    }
    const negatives = [
        "AKIAIOSFODNN7EXAMPLE",
        join("gh", "p_", "16C7e42F292c6912E7710c838347Ae178B4a"),
        join("gh", "p_", "a".repeat(36)),
        join("gh", "p_", "abab".repeat(9)),
        join("gh", "p_", "EXAMPLE", mixed(36)),
        join("sk-", "proj-", "example", mixed(36)),
        "começa com ghp_",
        "sk-ant-api03-",
        join("gh", "p_", mixed(10)),
        "https://user:password@host/",
        "https://user:senha@host/",
        "https://user:***@host/",
        "https://user:xxxx@host/",
        "https://user:<senha>@host/",
        "https://user:${SENHA}@host/",
        "https://user:{{ senha }}@host/",
        "https://user:%s@host/",
        "ssh://git@github.com/org/repo",
        "Texto comum sem credenciais, com https://element.io e user@example.org.",
    ];
    for (const value of negatives) assert.deepEqual(secretKinds(value), [], value);
    assert.equal(detectSecrets({ body: "nada aqui" }), undefined);
    // Wrong field types never throw and are not inspected.
    assert.equal(detectSecrets({ "body": 1, "formatted_body": {}, "m.new_content": "texto" }), undefined);
    assert.deepEqual(detectSecrets({ "body": "ok", "m.new_content": { formatted_body: github } })?.kinds, ["github"]);
    assert.deepEqual(detectSecrets({ body: `${github} e postgres://a:b@c` })?.kinds, ["github", "url_password"]);
});

void test("secret barrier: 80,000 adversarial characters are inspected in under 10 ms", () => {
    const quarter = 20_000;
    const inputs = [
        "eyJ-".repeat(quarter / 4),
        "eyJaaaaaa.".repeat(quarter / 10),
        "a://b:".repeat(quarter / 6),
        "-----BEGIN " + "A ".repeat(quarter / 2 - 6),
        "sk-".repeat(quarter / 3),
        "syt_a_".repeat(quarter / 6),
        "1234567890:AA".repeat(quarter / 13),
        join("gh", "p_", "a1".repeat(quarter / 2 - 2)),
    ].map((value) => value.slice(0, quarter));
    for (let i = 0; i < inputs.length; i += 4) {
        const [body, formatted_body, inner, innerHtml] = inputs.slice(i, i + 4);
        const content = { body, formatted_body, "m.new_content": { body: inner, formatted_body: innerHtml } };
        let best = Infinity;
        for (let n = 0; n < 5; n++) {
            const start = performance.now();
            detectSecrets(content);
            best = Math.min(best, performance.now() - start);
        }
        assert.ok(best < 10, `took ${best} ms`);
    }
});

void test("secret barrier: count reads a stopped store and prints kinds only, never values or IDs", (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "secret-count-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const created = store.create("@owner:test", "key", "Agent", "");
    store.admit(created, "$old-1", `chave ${github}`);
    store.admit(created, "$old-2", `jwt ${positives.find(([kind]) => kind === "jwt")![1]} e ${github}`);
    store.admit(created, "$old-3", "nada");
    store.roomControl(created.id, "$old-share", `!${github}:test`, "share");
    store.close();
    const expected = { "messages:github": 2, "messages:jwt": 1, "room_controls:github": 1, "room_grants:github": 1 };
    assert.deepEqual(countStoredSecrets(dir), expected);
    const run = spawnSync(process.execPath, [path.join(import.meta.dirname, "secretBarrier.ts"), "count", dir], {
        encoding: "utf8",
    });
    assert.equal(run.status, 0);
    assert.deepEqual(JSON.parse(run.stdout), expected);
    assert.ok(!run.stdout.includes(github.slice(4)) && !run.stdout.includes("$old"));
    const refused = spawnSync(process.execPath, [path.join(import.meta.dirname, "secretBarrier.ts"), "count"], {
        encoding: "utf8",
    });
    assert.equal(refused.status, 1);
    assert.equal(refused.stderr.trim(), "Secret count refused");
});
