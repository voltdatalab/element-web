/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { MatrixClient } from "matrix-bot-sdk";
import type { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { loadFactory } from "./FactoryManifest.ts";
import { AgentManager } from "./matrix.ts";
import { PiConversation } from "./pi.ts";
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

void test("secret barrier: delimiters follow each token's alphabet, and a URL scheme may be any length", () => {
    // Tokens whose alphabet has `-` or `_` may end with them, at the end of the message or before a space.
    const ending: [SecretKind, string, string][] = [
        ["google", join("AI", "za", mixed(34)), "-_"],
        ["google", join("ya", "29.", mixed(29)), "-_"],
        ["telegram", join("123456789", ":AA", mixed(32)), "-_"],
        ["gitlab", join("glpat", "-", mixed(19)), "-_"],
        ["anthropic", join("sk-", "ant-api03-", mixed(39)), "-_"],
        ["openai", join("sk-", "proj-", mixed(39)), "-_"],
        ["pypi", join("py", "pi-AgE", mixed(59)), "-_"],
        ["slack", join("xo", "xb-", mixed(19)), "-"],
        ["github", join("github", "_pat_", mixed(59)), "_"],
    ];
    for (const [kind, prefix, last] of ending)
        for (const end of last)
            for (const text of [`${prefix}${end}`, `chave ${prefix}${end} aqui`, `chave ${prefix}${end}`])
                assert.deepEqual(secretKinds(text), [kind], text);
    // Alphanumeric tokens next to `_`, which `\b` treated as part of the word.
    const glued: [SecretKind, string][] = [
        ["aws", join("AK", "IA", "Q3RT7YB2KX9MWPLZ")],
        ["github", github],
        ["npm", join("np", "m_", mixed(36))],
        ["stripe", join("sk", "_live_", mixed(24))],
        ["matrix", join("sy", "t_", "dXNlcm5hbWU", "_", mixed(20), "_", "1a2B3c")],
        ["digitalocean", join("do", "p_v1_", "0123456789abcdef".repeat(4))],
    ];
    for (const [kind, value] of glued)
        for (const text of [`KEY_${value}`, `${value}_`, `x_${value}_y`])
            assert.deepEqual(secretKinds(text), [kind], text);
    // A token followed by more of its own alphabet is not that token.
    assert.deepEqual(secretKinds(join("AI", "za", mixed(36))), []);
    assert.deepEqual(secretKinds(join("12345678901", ":AA", mixed(33))), []);
    // URL schemes of any length, linear on adversarial input.
    for (const scheme of ["a".repeat(33), "x".repeat(200), "git+ssh", "s3"])
        assert.deepEqual(secretKinds(`veja ${scheme}://admin:k@host/`), ["url_password"], scheme);
    assert.deepEqual(secretKinds("1234://admin:k@host/"), []);
    for (const text of ["a".repeat(79_990) + "://u:", "a://".repeat(20_000), "a:/".repeat(26_000) + "/x:y"]) {
        const start = performance.now();
        secretKinds(text);
        assert.ok(performance.now() - start < 10, text.slice(0, 10));
    }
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

function manager(t: TestContext, options: { delegation?: Awaited<ReturnType<typeof loadFactory>> } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "secret-barrier-"));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const created = store.create("@owner:test", "key", "Agent", "");
    store.token(created.id, "fixture");
    store.room(created.id, "!dm:test");
    const agent = store.get(created.id)!;
    const self = `@clawdia_${agent.id.replaceAll("-", "")}:test`;
    const sent: { body: string; to?: string }[] = [];
    const opened = t.mock.method(PiConversation, "open", async () => {
        throw new Error("model_must_not_open");
    });
    const hooks: { start?: () => void } = {};
    const client = Object.assign(new EventEmitter(), {
        start: async () => hooks.start?.(),
        stop: () => {},
        getJoinedRoomMembers: async () => [agent.owner, self],
        crypto: { encryptRoomEvent: async (_r: string, _t: string, body: unknown) => body },
        doRequest: async (
            _m: string,
            _p: string,
            _q: unknown,
            b: { "body": string; "m.relates_to"?: { "m.in_reply_to"?: { event_id: string } } },
        ) => {
            sent.push({ body: b.body, to: b["m.relates_to"]?.["m.in_reply_to"]?.event_id });
            return {};
        },
    });
    class Manager extends AgentManager {
        protected override createClient(): AgentMatrixClient {
            return client as unknown as AgentMatrixClient;
        }
        protected override machine(): undefined {
            return undefined;
        }
    }
    const instance = new Manager(
        {
            stateDir: dir,
            model: "faux-1",
            homeserver: "https://invalid.test",
            serverName: "test",
            adminToken: "",
            ...(options.delegation ? { delegation: new Map([[agent.id, options.delegation]]) } : {}),
        },
        store,
    );
    t.after(async () => {
        await instance.close();
        store.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const emit = (id: string, content: Record<string, unknown>) => {
        const event = { type: "m.room.message", event_id: id, sender: agent.owner, content };
        client.emit("room.decrypted_event", agent.room_id, event);
        client.emit("room.message", agent.room_id, event);
    };
    return { dir, store, agent, sent, opened, hooks, client, manager: instance, emit };
}

const dmWarningText =
    "Recebi uma mensagem com o que parece ser um segredo (tipo: token do GitHub). Não a li nem a enviei ao modelo. " +
    "A mensagem continua no histórico da sala: troque essa credencial. Para eu usar uma credencial, ela precisa " +
    "estar cadastrada no cofre, não no chat. Reenvie o pedido sem o valor.";

void test("secret barrier: a DM message with a secret is answered with the warning and never reaches the model", async (t) => {
    const f = manager(t);
    const bot = await f.manager.recover(f.agent);
    f.emit("$body", { msgtype: "m.text", body: `minha chave ${github}` });
    f.emit("$body", { msgtype: "m.text", body: `minha chave ${github}` });
    f.emit("$html", { msgtype: "m.text", body: "veja", formatted_body: `<code>${github}</code>` });
    f.emit("$edit", { "msgtype": "m.text", "body": "* veja", "m.new_content": { msgtype: "m.text", body: github } });
    f.emit("$oversized", { msgtype: "m.text", body: "oi", formatted_body: "x".repeat(20_001) });
    // The first emit may have started a drain that read the queue before the later admissions.
    for (let i = 0; i < 2; i++) await f.manager.drain(f.agent, bot as unknown as MatrixClient);
    assert.equal(f.opened.mock.callCount(), 0);
    assert.deepEqual(f.sent, [
        { body: dmWarningText, to: "$body" },
        { body: dmWarningText, to: "$html" },
        { body: dmWarningText, to: "$edit" },
    ]);
    assert.deepEqual(
        f.store.database
            .prepare("SELECT event_id,body,delivered FROM messages ORDER BY rowid")
            .all()
            .map((row) => Object.values(row)),
        ["$body", "$html", "$edit"].map((id) => [id, "[retida pela barreira de segredo]", 1]),
    );
    assert.deepEqual(
        f.store.database
            .prepare("SELECT scope,room_id,kinds_json FROM secret_blocks")
            .all()
            .map((row) => Object.values(row)),
        Array.from({ length: 3 }, () => ["dm", "!dm:test", '["github"]']),
    );
    f.store.database.exec("PRAGMA wal_checkpoint(PASSIVE)");
    for (const name of ["agents.sqlite", "agents.sqlite-wal"]) {
        const bytes = (() => {
            try {
                return readFileSync(path.join(f.dir, name));
            } catch {
                return Buffer.alloc(0);
            }
        })();
        assert.ok(!bytes.includes(github.slice(4)), name);
    }
});

void test("secret barrier: a decision with a secret stays a command for the factory DM classification", async (t) => {
    const factory = await loadFactory(path.join(import.meta.dirname, "factories"), "principal");
    const f = manager(t, { delegation: factory });
    const bot = await f.manager.recover(f.agent);
    // A retained historical envelope is classified from its decrypted event and never handled.
    f.store.ignoreFactoryDm(f.agent.id, ["$historic"]);
    f.emit("$historic", { msgtype: "m.text", body: `!clawdia aprovar 1234abcd ${github}` });
    // A live one is answered once, even when the same batch is processed twice.
    f.emit("$decision", { msgtype: "m.text", body: `!clawdia aprovar 1234abcd ${github}` });
    f.emit("$decision", { msgtype: "m.text", body: `!clawdia aprovar 1234abcd ${github}` });
    await f.manager.drain(f.agent, bot as unknown as MatrixClient);
    for (let n = 0; n < 100 && f.sent.length === 0; n++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(
        f.store.database.prepare("SELECT kind FROM factory_dm_class WHERE event_id='$historic'").get()?.kind,
        "command",
    );
    assert.deepEqual(
        f.store.database
            .prepare("SELECT event_id,kind FROM delegation_commands")
            .all()
            .map((row) => Object.values(row)),
        [["$decision", "invalid"]],
    );
    assert.deepEqual(f.sent, [
        {
            body: "Comando ignorado: ele contém o que parece ser um segredo (tipo: token do GitHub). Troque essa credencial.",
            to: "$decision",
        },
    ]);
    assert.equal(f.opened.mock.callCount(), 0);
    assert.equal(f.store.database.prepare("SELECT count(*) AS n FROM delegations").get()?.n, 0);
});

void test("secret barrier: rows admitted before it are reinspected before the device starts; reserved rows are not", async (t) => {
    const f = manager(t);
    const { store, agent } = f;
    const old = `chave ${github}`;
    store.admit(agent, "$pending", old);
    store.admit(agent, "$running", old);
    store.beginExecution("$running");
    store.admit(agent, "$sending", old);
    store.beginExecution("$sending");
    store.answer("$sending", "resposta pronta");
    store.beginDelivery("$sending");
    store.admit(agent, "$answered", old);
    store.beginExecution("$answered");
    store.answer("$answered", "resposta do modelo");
    store.admit(agent, "$clean", "texto comum");
    // A shared room with a pending turn, an executing one and an answered one, all carrying the token.
    store.database.prepare("INSERT INTO room_grants VALUES (?,'!room:test',1,'active','[]','s',0)").run(agent.id);
    const turn = store.database.prepare(
        "INSERT INTO room_turns (agent_id,event_id,room_id,revision,sender,body,answer,state) VALUES (?,?,'!room:test',1,'@b:test',?,?,?)",
    );
    turn.run(agent.id, "$room-pending", old, null, "pending");
    turn.run(agent.id, "$room-executing", old, null, "executing");
    turn.run(agent.id, "$room-answered", old, "pronta", "pending");
    // Controls whose stored room ID is the token: one still checking, one already active and one already replied.
    const secretRoom = `!${github}:test`;
    store.roomControl(agent.id, "$share", secretRoom, "share");
    const otherRoom = `!${join("np", "m_", mixed(36))}:test`;
    store.roomControl(agent.id, "$share-active", otherRoom, "share");
    store.database.prepare("UPDATE room_grants SET state='active' WHERE room_id=?").run(otherRoom);
    store.roomControl(agent.id, "$replied", `!${join("glpat", "-", mixed(20))}:test`, "share");
    store.controlReply(agent.id, "$replied", "já respondido");
    store.roomControl(agent.id, "$superseded", secretRoom, "revoke");
    const snapshot = () =>
        store.database
            .prepare("SELECT event_id,body,answer,delivered FROM messages ORDER BY rowid")
            .all()
            .map((row) => Object.values(row));
    let atStart: unknown[][] = [];
    f.hooks.start = () => {
        atStart = snapshot();
    };
    const bot = await f.manager.recover(agent);
    const warning =
        "Comando ignorado: ele contém o que parece ser um segredo (tipo: token do GitHub). Troque essa credencial.";
    const expected = [
        ["$pending", "[retida pela barreira de segredo]", dmWarningText, 0],
        ["$running", old, null, -2],
        ["$sending", old, "resposta pronta", -3],
        ["$answered", old, "resposta do modelo", 0],
        ["$clean", "texto comum", null, 0],
    ];
    assert.deepEqual(atStart, expected);
    assert.deepEqual(
        store.database
            .prepare("SELECT event_id,body,answer,state FROM room_turns ORDER BY rowid")
            .all()
            .map((row) => Object.values(row)),
        [
            [
                "$room-pending",
                "[retida pela barreira de segredo]",
                "Recebi uma mensagem com o que parece ser um segredo (tipo: token do GitHub). Não a li nem a enviei ao modelo. " +
                    "A mensagem continua visível a todos os membros: troque essa credencial. Reenvie o pedido sem o valor.",
                "pending",
            ],
            ["$room-executing", old, null, "executing"],
            ["$room-answered", old, "pronta", "pending"],
        ],
    );
    assert.deepEqual(
        store.database
            .prepare("SELECT event_id,reply,delivered FROM room_controls ORDER BY rowid")
            .all()
            .map((row) => Object.values(row)),
        [
            ["$share", null, -1],
            ["$share-active", warning.replace("token do GitHub", "token do npm"), 0],
            ["$replied", "já respondido", 0],
            ["$superseded", warning, 0],
        ],
    );
    // Only the revision of each reinspected control is suspended; the IDs stay as legacy data.
    assert.deepEqual(
        store.database
            .prepare("SELECT room_id,revision,state FROM room_grants ORDER BY rowid")
            .all()
            .map((row) => Object.values(row)),
        [
            ["!room:test", 1, "active"],
            [secretRoom, 2, "revoked"],
            [otherRoom, 1, "suspended"],
            [`!${join("glpat", "-", mixed(20))}:test`, 1, "checking"],
        ],
    );
    await f.manager.drain(agent, bot as unknown as MatrixClient);
    assert.equal(f.opened.mock.callCount(), 1);
    assert.deepEqual(f.sent, [
        { body: dmWarningText, to: "$pending" },
        { body: "resposta do modelo", to: "$answered" },
    ]);
    assert.deepEqual(
        store.database
            .prepare("SELECT event_id,scope FROM secret_blocks ORDER BY rowid")
            .all()
            .map((row) => Object.values(row)),
        [
            ["$pending", "dm"],
            ["$room-pending", "room"],
            ["$share-active", "command"],
            ["$superseded", "command"],
        ],
    );
});

void test("secret barrier: the :7 binary only delivers the stored reply of a blocked control", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "secret-downgrade-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "agents.sqlite");
    const current = new AgentStore(file);
    const created = current.create("@owner:test", "key", "Agent", "");
    current.room(created.id, "!dm:test");
    const warning =
        "Comando ignorado: ele contém o que parece ser um segredo (tipo: token do GitHub). Troque essa credencial.";
    current.secretControl(created.id, "$secret", warning, ["github"]);
    current.close();
    const root = path.resolve(import.meta.dirname, "../../..");
    const old = path.join(dir, "seven");
    mkdirSync(old);
    // Production image :7, branch api/small-fixes-20261130.
    const archive = execFileSync(
        "git",
        ["archive", "68dcd195b766f36199079d02565ddc333c3c3210", "apps/agents/src", "apps/agents/package.json"],
        { cwd: root },
    );
    execFileSync("tar", ["-xf", "-", "-C", old], { input: archive });
    const app = path.join(old, "apps/agents");
    symlinkSync(path.resolve(import.meta.dirname, "../node_modules"), path.join(app, "node_modules"));
    const { AgentStore: OldStore } = await import(path.join(app, "src/store.ts"));
    const { RoomSharing: OldSharing } = await import(path.join(app, "src/RoomSharing.ts"));
    const store = new OldStore(file) as AgentStore;
    t.after(() => store.close());
    const agent = store.get(created.id)!;
    const self = `@clawdia_${agent.id.replaceAll("-", "")}:test`;
    const sent: unknown[] = [];
    const joins: string[] = [];
    const bot = {
        getJoinedRoomMembers: async () => [agent.owner, self],
        getJoinedRooms: async () => [],
        joinRoom: async (room: string) => joins.push(room),
        crypto: { encryptRoomEvent: async (_r: string, _t: string, content: { body: string }) => content },
        doRequest: async (_m: string, _p: string, _q: unknown, body: { body: string }) => sent.push(body.body),
    };
    const sharing = new OldSharing(agent, bot, store, { serverName: "test", stateDir: dir, model: "faux-1" });
    await sharing.tick();
    await sharing.tick();
    await sharing.close();
    assert.deepEqual(sent, [warning]);
    assert.deepEqual(joins, []);
    assert.deepEqual(store.grants(agent.id), []);
    assert.equal(
        store.database.prepare("SELECT delivered FROM room_controls WHERE event_id='$secret'").get()?.delivered,
        1,
    );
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

void test("secret barrier: count leaves the inspected directory exactly as it was, and reads rows still in the WAL", (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "secret-count-wal-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const created = store.create("@owner:test", "key", "Agent", "");
    store.close();
    const listing = () =>
        readdirSync(dir)
            .sort()
            .map((name) => [name, statSync(path.join(dir, name)).size]);
    const before = listing();
    assert.deepEqual(countStoredSecrets(dir), {});
    assert.deepEqual(listing(), before);
    // A row only in the WAL, as left by a writer that stopped before a checkpoint.
    const writer = new DatabaseSync(path.join(dir, "agents.sqlite"));
    t.after(() => writer.close());
    writer.exec("PRAGMA wal_autocheckpoint=0");
    writer
        .prepare("INSERT INTO messages (event_id,agent_id,body) VALUES ('$wal',?,?)")
        .run(created.id, `chave ${github}`);
    const withWal = listing();
    assert.ok(withWal.some(([name]) => name === "agents.sqlite-wal"));
    assert.deepEqual(countStoredSecrets(dir), { "messages:github": 1 });
    assert.deepEqual(listing(), withWal);
});
