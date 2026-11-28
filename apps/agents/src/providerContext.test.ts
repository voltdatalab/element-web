/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AgentStore } from "./store.ts";
import { AgentManager } from "./matrix.ts";

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { PiConversation } from "./pi.ts";
import { AgentMatrixClient } from "./AgentMatrixClient.ts";

const config = {
    homeserver: "https://invalid.test",
    serverName: "test",
    adminToken: "synthetic",
    stateDir: ".",
    model: "faux-1",
};

void test("recovery refuses a provider change for each durable work state before starting clients", async () => {
    for (const sql of [
        "INSERT INTO messages VALUES ('event','agent','text',NULL,0)",
        "INSERT INTO messages VALUES ('event','agent','text','prepared',0)",
        "INSERT INTO artifacts VALUES ('file','agent','path','text','digest','uploaded',0)",
        "INSERT INTO room_controls VALUES ('agent','event','room',1,'share','ack',0)",
        ...["pending", "sending", "uncertain"].map(
            (state) =>
                `INSERT INTO room_turns VALUES ('agent','event','room',1,'owner','text','prepared','${state}','encrypted')`,
        ),
        ...["checking", "active"].map(
            (state) => `INSERT INTO room_grants VALUES ('agent','room',1,'${state}','[]',NULL,1)`,
        ),
    ]) {
        const store = new AgentStore(":memory:");
        try {
            const start = (provider: string) => new AgentManager({ ...config, provider }, store);
            await start("openai-codex").close();
            store.database.exec(sql);
            assert.throws(() => start("anthropic"), /provider_transition_busy/);
            await start("openai-codex").close();
        } finally {
            store.close();
        }
    }
});

void test("two recovered DMs start empty, persist only their own turns, and restore Codex after Anthropic writes", async (t) => {
    assert.ok(!process.env.FIRECRACKER_LAB_SOCKET && !process.env.CLAWDIA_FIRECRACKER_SOCKET);
    const dir = mkdtempSync(path.join(tmpdir(), "provider-context-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = path.join(dir, "agents.sqlite");
    let store = new AgentStore(db);
    const agents = ["A", "B"].map((tag) => {
        const { id } = store.create("@owner:test", tag, "agent", "");
        store.room(id, `!${tag}:test`);
        store.token(id, "synthetic");
        return store.get(id)!;
    });
    const inputs: string[] = [];
    let selected = "openai-codex";
    // Replace the model catalog, not storage, Pi recovery, message admission or the outbox.
    t.mock.method(PiConversation, "installationModels", () => {
        const fake = fauxProvider({ provider: selected });
        fake.setResponses(
            Array.from({ length: 10 }, () => (ctx: unknown) => {
                inputs.push(JSON.stringify(ctx));
                return fauxAssistantMessage(`answer-${selected}-${inputs.length}`);
            }),
        );
        const models = createModels();
        models.setProvider(fake.provider);
        return { models, provider: selected };
    });
    t.mock.method(AgentMatrixClient.prototype, "start", async function (this: AgentMatrixClient) {
        t.mock.method(this.crypto, "encryptRoomEvent", async () => ({}));
        t.mock.method(this, "doRequest", async () => ({}));
        t.mock.method(this, "getJoinedRoomMembers", async () => ["@owner:test"]);
    });
    let manager: AgentManager | undefined;
    t.after(async () => {
        await manager?.close();
        store.close();
    });
    const boot = async (provider: string, model = config.model) => {
        await manager?.close();
        manager = undefined;
        store.close();
        store = new AgentStore(db);
        selected = provider;
        manager = new AgentManager({ ...config, model, provider, stateDir: dir }, store);
        return Promise.all(agents.map((agent) => manager!.ensure(store.get(agent.id)!)));
    };
    let bots = await boot(selected);
    const emit = (i: number, id: string, body: string, extra = {}, ts = Date.now()) =>
        bots[i].emit("room.message", agents[i].room_id, {
            event_id: id,
            sender: agents[i].owner,
            origin_server_ts: ts,
            content: { msgtype: "m.text", body, ...extra },
        });
    const turn = async (i: number, id: string, body: string, extra = {}) => {
        await delay(2);
        const n = inputs.length;
        emit(i, id, body, extra);
        for (let j = 0; j < 200 && store.pending(agents[i].id).length; j++) await delay(10);
        assert.equal(store.pending(agents[i].id).length, 0);
        assert.equal(inputs.length, n + 1);
        assert.ok(inputs[n].includes(body));
        return inputs[n];
    };
    await turn(0, "$a", "CODEX_A");
    await turn(1, "$b", "CODEX_B");
    await manager!.close();
    manager = undefined;
    const original = agents.map((agent) => readFileSync(path.join(dir, agent.id, "pi.sqlite")));
    bots = await boot("anthropic");
    const bad = (body: string, extra = {}, ts = Date.now()) => {
        emit(0, `$${body}`, body, extra, ts);
        assert.equal(store.pending(agents[0].id).length, 0, body);
    };
    await delay(3);
    bad("PRE_SYNC");
    const sync = (bot: (typeof bots)[number], token: string, ids: string[]) => {
        const batch = {
            next_batch: token,
            rooms: {
                join: {
                    "!A:test": {
                        timeline: { events: ids.map((event_id) => ({ event_id, sender: "@owner:test", content: {} })) },
                    },
                },
            },
        };
        (bot as AgentMatrixClient).beforeSync!(batch);
        (bot as AgentMatrixClient).afterSync!(batch);
    };
    bots.forEach((bot) => sync(bot, "initial", ["$INITIAL_BACKLOG"]));
    bad("MISSING_TIME", {}, Number.NaN);
    bad("INITIAL_BACKLOG");
    bad("OLD_TEXT", {}, 1);
    bad("FUTURE", {}, Date.now() + 60000);
    bad("REPLY", { "m.relates_to": { "m.in_reply_to": { event_id: "$a" } } });
    bad("EDITOR_EDIT", {
        "format": "org.matrix.custom.html",
        "formatted_body": "* edited",
        "m.new_content": { body: "edit" },
        "m.relates_to": { rel_type: "m.replace", event_id: "$a" },
    });
    bad("QUOTE_FALLBACK", {
        format: "org.matrix.custom.html",
        formatted_body: "<mx-reply><blockquote>old</blockquote></mx-reply>new",
    });
    bad("FORMATTED", { formatted_body: "<blockquote>secret</blockquote>" });
    bad("> quoted\nreply");
    bots[0].emit("room.decrypted_event", agents[0].room_id, {
        event_id: "$oldshare",
        origin_server_ts: 1,
        sender: agents[0].owner,
        content: { msgtype: "m.text", body: "!clawdia compartilhar !s:test" },
    });
    assert.equal(store.controls(agents[0].id).length, 0);
    // A restrictive content filter must not turn a current owner revocation into a no-op.
    store.roomControl(agents[0].id, "$grant", "!s:test", "share");
    const grant = store.grant(agents[0].id, "!s:test")!;
    const botId = `@clawdia_${agents[0].id.replaceAll("-", "")}:test`;
    const members = [agents[0].owner, botId].sort();
    store.roomSync(grant, "room-cursor");
    assert.ok(store.activateRoom(grant, members));
    store.controlDelivered(agents[0].id, "$grant");
    t.mock.method(bots[0], "getRoomState", async () => [
        ...members.map((state_key) => ({ type: "m.room.member", state_key, content: { membership: "join" } })),
        { type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } },
        { type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
    ]);
    const roomCount = inputs.length;
    bots[0].emit("room.decrypted_event", "!s:test", {
        event_id: "$mention",
        sender: agents[0].owner,
        origin_server_ts: Date.now(),
        content: {
            "msgtype": "m.text",
            "body": "ROOM_TEXT_ONLY",
            "format": "org.matrix.custom.html",
            "formatted_body": "<a href='https://matrix.to/'>ROOM_HTML_ONLY</a>",
            "m.mentions": { user_ids: [botId] },
        },
    });
    for (let j = 0; j < 200 && store.roomTurns(grant).length; j++) await delay(10);
    assert.equal(inputs.length, roomCount + 1);
    assert.match(inputs[roomCount], /ROOM_TEXT_ONLY/);
    assert.doesNotMatch(inputs[roomCount], /ROOM_HTML_ONLY|CODEX_/);
    bots[0].emit("room.decrypted_event", agents[0].room_id, {
        event_id: "$revoke",
        origin_server_ts: Date.now(),
        sender: agents[0].owner,
        content: { msgtype: "m.text", body: "!clawdia revogar !s:test", format: "org.matrix.custom.html" },
    });
    assert.equal(store.grant(agents[0].id, "!s:test")?.state, "revoked");
    store.controlDelivered(agents[0].id, "$revoke");

    for (const [i, tag] of ["A", "B"].entries()) {
        const context = await turn(i, `$new${tag}`, `ANTHROPIC_${tag}`, {
            "format": "org.matrix.custom.html",
            "formatted_body": "<b>HTML_ONLY_SENTINEL</b>",
            "m.mentions": {},
        });
        assert.doesNotMatch(context, /HTML_ONLY_SENTINEL/);
        assert.doesNotMatch(context, /CODEX_|answer-/);
        assert.ok(!context.includes(i ? "ANTHROPIC_A" : "ANTHROPIC_B"));
    }
    bots = await boot("anthropic");
    emit(0, "$newA", "ANTHROPIC_A");
    emit(0, "$a", "CODEX_A");
    assert.equal(store.pending(agents[0].id).length, 0);
    bad("INITIAL_BACKLOG");
    const continued = await turn(0, "$next", "NEW_ONLY");
    assert.match(continued, /ANTHROPIC_A/);
    assert.doesNotMatch(continued, /CODEX_|ANTHROPIC_B/);
    agents.forEach((agent, i) => assert.deepEqual(readFileSync(path.join(dir, agent.id, "pi.sqlite")), original[i]));
    const binding = store.database.prepare("SELECT * FROM provider_context").get();
    await assert.rejects(boot("openai-codex", "other-codex-model"), /model_mismatch_existing_conversation/);
    assert.deepEqual(store.database.prepare("SELECT * FROM provider_context").get(), binding);
    bots = await boot("anthropic");
    assert.match(await turn(0, "$retained", "RETAINED_EPOCH"), /NEW_ONLY/);
    store.admit(agents[0], "$queued", "ANTHROPIC_PENDING");
    store.admit(agents[0], "$prepared", "ANTHROPIC_PREPARED");
    store.answer("$prepared", "ALREADY_PREPARED");
    const before = inputs.length;
    await assert.rejects(boot("openai-codex"), /provider_transition_busy/);
    assert.equal(inputs.length, before);
    assert.deepEqual(
        store.pending(agents[0].id).map((m) => m.answer),
        [null, "ALREADY_PREPARED"],
    );
    bots = await boot("anthropic");
    for (let j = 0; j < 200 && store.pending(agents[0].id).length; j++) await delay(10);
    assert.equal(store.pending(agents[0].id).length, 0);
    assert.equal(inputs.length, before + 1);
    assert.match(inputs[before], /ANTHROPIC_PENDING/);
    assert.doesNotMatch(inputs[before], /CODEX_|ANTHROPIC_PREPARED/);
    bots = await boot("openai-codex");
    await delay(2);
    const first = {
        event_id: "$first-fresh",
        sender: agents[0].owner,
        origin_server_ts: Date.now(),
        content: { body: "FIRST_FRESH", msgtype: "m.text" },
    };
    const batch = {
        next_batch: "rollback",
        rooms: { join: { [agents[0].room_id!]: { timeline: { events: [first] } } } },
    };
    const received = inputs.length;
    const bot = bots[0] as AgentMatrixClient;
    assert.equal(store.get(agents[0].id)?.status, "ready");
    bot.beforeSync!(batch);
    bot.emit("room.message", agents[0].room_id, first);
    bot.afterSync!(batch);
    for (let j = 0; j < 200 && store.pending(agents[0].id).length; j++) await delay(10);
    assert.equal(inputs.length, received + 1, "ready must accept a fresh first-batch message");
    assert.match(inputs[received], /FIRST_FRESH/);
    bots = await boot("openai-codex");
    bots[0].emit("room.message", agents[0].room_id, first);
    assert.equal(store.pending(agents[0].id).length, 0);
    assert.equal(inputs.length, received + 1);
    sync(bots[1], "rollback", []);
    bad("OLD_ANTHROPIC", {}, 1);
    for (const [i, tag] of ["A", "B"].entries()) {
        const context = await turn(i, `$back${tag}`, `BACK_${tag}`);
        assert.ok(context.includes(`CODEX_${tag}`));
        assert.ok(!context.includes(i ? "CODEX_A" : "CODEX_B"));
        assert.doesNotMatch(context, /ANTHROPIC_|NEW_ONLY|answer-anthropic/);
        assert.ok(context.includes(`answer-openai-codex-${i + 1}`));
        assert.equal(store.get(agents[i].id)?.room_id, agents[i].room_id);
    }
    bots = await boot("anthropic");
    bots.forEach((bot) => sync(bot, "new-epoch", []));
    assert.doesNotMatch(await turn(0, "$fresh", "FRESH_EPOCH"), /ANTHROPIC_|CODEX_|NEW_ONLY|answer-/);
});

void test("a Codex recovery refuses an incompatible saved root before resuming it", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "root-mismatch-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let provider = "anthropic";
    t.mock.method(PiConversation, "installationModels", () => {
        const models = createModels();
        models.setProvider(fauxProvider({ provider }).provider);
        return { models, provider };
    });
    const file = path.join(dir, "root.sqlite");
    await (await PiConversation.open(file, "Agent", "", "faux-1")).close();
    provider = "openai-codex";
    await assert.rejects(async () => {
        await (
            await PiConversation.open(
                path.join(dir, "unopened.sqlite"),
                "Agent",
                "",
                "faux-1",
                undefined,
                undefined,
                "anthropic",
            )
        ).close();
    }, /provider_context_mismatch/);
    await assert.rejects(async () => {
        await (await PiConversation.open(file, "Agent", "", "faux-1")).close();
    }, /model_mismatch_existing_conversation/);
});

void test("an unbound legacy installation must boot its original provider; invalid fence metadata never enables admission", async () => {
    const store = new AgentStore(":memory:");
    try {
        store.create("@owner:test", "A", "agent", "");
        const start = (provider: string) => new AgentManager({ ...config, provider }, store);
        assert.throws(() => start("anthropic"), /provider_transition_requires_original/);
        await start("openai-codex").close();
        assert.throws(() => start("openai"), /provider_transition_unsupported/);
        await start("anthropic").close();
        store.database.exec("UPDATE provider_context SET cutoff='invalid'");
        assert.throws(() => start("anthropic"), /provider_context_invalid/);
    } finally {
        store.close();
    }
});

for (const rollback of [false, true]) {
    void test(
        rollback
            ? "failed rollback preserves the Anthropic binding across restart"
            : "wrong first provider leaves the legacy installation unbound",
        async (t) => {
            const dir = mkdtempSync(path.join(tmpdir(), "binding-"));
            const db = path.join(dir, "agents.sqlite");
            let store = new AgentStore(db);
            t.after(() => {
                store.close();
                rmSync(dir, { recursive: true, force: true });
            });
            const provider = "openai-codex";
            t.mock.method(PiConversation, "installationModels", () => {
                const models = createModels();
                models.setProvider(fauxProvider({ provider }).provider);
                return { models, provider };
            });
            // The first registration has no root yet; the later one must still be checked before binding either.
            store.create("@owner:test", "first", "Agent", "");
            const agent = store.create("@owner:test", "second", "Agent", "");
            const folder = path.join(dir, agent.id);
            mkdirSync(folder);
            const file = path.join(folder, "pi.sqlite");
            await (await PiConversation.open(file, "Agent", "", "faux-1")).close();
            const root = readFileSync(file);
            const start = (target: string, model = "faux-1") =>
                new AgentManager({ ...config, stateDir: dir, model, provider: target }, store);
            if (rollback) {
                await start(provider).close();
                await start("anthropic").close();
            }
            const binding = () => store.database.prepare("SELECT * FROM provider_context").get();
            const before = binding();
            assert.throws(
                () => start(rollback ? provider : "openai", rollback ? "wrong-id" : "faux-1"),
                /model_mismatch_existing_conversation/,
            );
            assert.deepEqual(binding(), before);
            assert.deepEqual(readFileSync(file), root);
            store.close();
            store = new AgentStore(db);
            await start(rollback ? "anthropic" : provider).close();
            if (rollback) assert.deepEqual(binding(), before);
            else assert.equal(binding()?.legacy, provider);
        },
    );
}

void test("the historical Matrix preload passes the startup catalog without starting a service", () => {
    // A file in place of the state directory stops main immediately after catalog validation.
    const cwd = path.dirname(import.meta.filename);
    const code = `import {main} from './server.ts';try{await main();throw Error('unexpected start')}catch(e){console.log(e.code??e.message)}`;
    const invoke = (preload: boolean) =>
        spawnSync(
            process.execPath,
            [...(preload ? ["--import", "./fixtures/faux-model.ts"] : []), "--input-type=module", "-e", code],
            {
                cwd,
                encoding: "utf8",
                env: {
                    NODE_ENV: "test",
                    MATRIX_SERVER_NAME: "test",
                    MATRIX_HOMESERVER: "https://invalid.test",
                    MATRIX_ADMIN_TOKEN: "synthetic",
                    ELEMENT_AGENTS_ALLOWED_USERS: "@owner:test",
                    ELEMENT_AGENTS_STATE_DIR: import.meta.filename,
                    PI_PROVIDER: "openai",
                    PI_MODEL: "faux-1",
                    OPENAI_API_KEY: "synthetic",
                },
            },
        );
    for (const preload of [false, true]) {
        const result = invoke(preload);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), preload ? "EEXIST" : "model_not_supported");
    }
});

function originFixture(t: TestContext) {
    assert.ok(!process.env.FIRECRACKER_LAB_SOCKET && !process.env.CLAWDIA_FIRECRACKER_SOCKET);
    const dir = mkdtempSync(path.join(tmpdir(), "codex-origin-"));
    const db = path.join(dir, "agents.sqlite");
    let store = new AgentStore(db);
    let manager: AgentManager | undefined;
    t.after(async () => {
        await manager?.close();
        store.close();
        rmSync(dir, { recursive: true, force: true });
    });
    let selected = "openai-codex";
    const contexts: string[] = [];
    t.mock.method(PiConversation, "installationModels", () => {
        const models = createModels();
        const fake = fauxProvider({ provider: selected });
        fake.setResponses(
            Array.from({ length: 8 }, () => (ctx: unknown) => {
                contexts.push(JSON.stringify(ctx));
                return fauxAssistantMessage("ok");
            }),
        );
        models.setProvider(fake.provider);
        return { models, provider: selected };
    });
    t.mock.method(AgentMatrixClient.prototype, "start", async function (this: AgentMatrixClient) {
        t.mock.method(this.crypto, "encryptRoomEvent", async () => ({}));
        t.mock.method(this, "doRequest", async () => ({}));
        t.mock.method(this, "getJoinedRoomMembers", async () => ["@owner:test"]);
    });
    const add = (tag: string) => {
        const { id } = store.create("@owner:test", tag, "Agent", "");
        store.room(id, `!${tag}:test`);
        store.token(id, "synthetic");
        return id;
    };
    const close = async () => {
        await manager?.close();
        manager = undefined;
    };
    const boot = async (provider: string) => {
        await close();
        store.close();
        store = new AgentStore(db);
        selected = provider;
        manager = new AgentManager({ ...config, provider, stateDir: dir }, store);
    };
    const serve = async (id: string, text: string) => {
        const agent = store.get(id)!;
        store.admit(agent, `$${text}`, text);
        await manager!.ensure(agent);
        for (let step = 0; step < 200 && store.pending(id).length; step++) await delay(10);
        assert.equal(store.pending(id).length, 0);
        const input = contexts.at(-1)!;
        assert.ok(input.includes(text));
        return input;
    };
    const binding = () => store.database.prepare("SELECT * FROM provider_context").get()!;
    const pristine = async (file: string) => {
        const harness = await Harness.open(
            await openNodeSqliteStorage(file),
            { models: createModels(), registry: createRegistry() },
            BACKGROUND_CONTEXT,
        );
        await harness.close(BACKGROUND_CONTEXT);
    };
    const populate = async (file: string, provider: string, text: string) => {
        const previous = selected;
        selected = provider;
        try {
            const pi = await PiConversation.open(file, "Agent", "", config.model);
            try {
                await pi.reply("$foreign", text);
            } finally {
                await pi.close();
            }
        } finally {
            selected = previous;
        }
    };
    return {
        dir,
        contexts,
        add,
        boot,
        serve,
        close,
        binding,
        pristine,
        populate,
        get store() {
            return store;
        },
        ensure: (id: string) => manager!.ensure(store.get(id)!),
    };
}

for (const scenario of ["unfinished root", "lost commissioned root"]) {
    void test(`Codex recovery: ${scenario}`, async (t) => {
        const f = originFixture(t);
        const { dir, add, boot, serve, close } = f;
        const a = add("original");
        const file = path.join(dir, a, "pi.sqlite");
        await boot("openai-codex");
        await serve(a, "ORIGINAL_TURN");
        if (scenario === "unfinished root") {
            const b = add("interrupted");
            const folder = path.join(dir, b);
            mkdirSync(folder);
            const h = await Harness.open(
                await openNodeSqliteStorage(path.join(folder, "pi.sqlite")),
                { models: createModels(), registry: createRegistry() },
                BACKGROUND_CONTEXT,
            );
            // Crash window after storage initialization, before harness.root().
            await h.close(BACKGROUND_CONTEXT);
            await boot("openai-codex");
            assert.match(await serve(a, "A_CONTINUES"), /ORIGINAL_TURN/);
            assert.doesNotMatch(await serve(b, "B_FIRST"), /ORIGINAL_TURN|A_CONTINUES/);
        } else {
            const sibling = add("sibling");
            await serve(sibling, "SIBLING_CODEX");
            await close();
            renameSync(file, file + ".held");
            await assert.rejects(boot("anthropic"), /codex_root_continuity/);
            assert.equal(
                f.store.database.prepare("SELECT provider FROM provider_context").get()?.provider,
                "openai-codex",
            );
            renameSync(file + ".held", file);
            await boot("anthropic");
            await serve(a, "ANTHROPIC_TURN");
            const b = add("anthropic-only");
            await serve(b, "B_ANTHROPIC");
            const binding = () => f.store.database.prepare("SELECT * FROM provider_context").get();
            const before = binding();
            renameSync(file, file + ".held");
            await assert.rejects(boot("openai-codex"), /codex_root_continuity/);
            assert.deepEqual(binding(), before);
            assert.equal(existsSync(file), false);
            const unfinished = await Harness.open(
                await openNodeSqliteStorage(file),
                { models: createModels(), registry: createRegistry() },
                BACKGROUND_CONTEXT,
            );
            await unfinished.close(BACKGROUND_CONTEXT);
            await assert.rejects(boot("openai-codex"), /codex_root_continuity/);
            assert.deepEqual(binding(), before);
            // Even a valid new database of the correct provider/model is not the original root.
            await (await PiConversation.open(file, "Agent", "", config.model)).close();
            await assert.rejects(boot("openai-codex"), /codex_root_continuity/);
            assert.deepEqual(binding(), before);
            rmSync(file);
            renameSync(file + ".held", file);
            await boot("openai-codex");
            const restored = await serve(a, "AFTER_ROLLBACK");
            assert.match(restored, /ORIGINAL_TURN/);
            assert.doesNotMatch(restored, /ANTHROPIC_TURN/);
            assert.match(await serve(sibling, "SIBLING_CONTINUES"), /SIBLING_CODEX/);
            assert.doesNotMatch(await serve(b, "B_FIRST_CODEX"), /ORIGINAL_TURN|B_ANTHROPIC/);
        }
    });
}
void test("rollback cannot adopt a populated Codex file for an Anthropic-only DM", async (t) => {
    const f = originFixture(t);
    const legacy = f.add("original");
    await f.boot("openai-codex");
    await f.serve(legacy, "CODEX_ORIGINAL");
    await f.boot("anthropic");
    const id = f.add("anthropic-only");
    await f.serve(id, "OWN_ANTHROPIC");
    await f.close();
    const file = path.join(f.dir, id, "pi.sqlite");
    await f.populate(file, "openai-codex", "FOREIGN_CODEX");
    const before = f.binding(),
        bytes = readFileSync(file),
        calls = f.contexts.length;
    await assert.rejects(f.boot("openai-codex"), /codex_root_continuity/);
    assert.deepEqual(f.binding(), before);
    assert.deepEqual(readFileSync(file), bytes);
    assert.equal(f.contexts.length, calls);
    await f.boot("anthropic");
    assert.match(await f.serve(id, "STILL_ANTHROPIC"), /OWN_ANTHROPIC/);
    await f.close();
    renameSync(file, file + ".foreign");
    await f.pristine(file);
    await f.boot("openai-codex");
    renameSync(file, file + ".virgin");
    renameSync(file + ".foreign", file);
    await assert.rejects(f.ensure(id), /codex_root_continuity/);
    await assert.rejects(f.boot("anthropic"), /codex_root_continuity/);
    rmSync(file);
    renameSync(file + ".virgin", file);
    await f.boot("openai-codex");
    assert.doesNotMatch(await f.serve(id, "FIRST_CODEX"), /FOREIGN_CODEX|OWN_ANTHROPIC/);
    assert.match(await f.serve(legacy, "RESUMED"), /CODEX_ORIGINAL/);
});

void test("a new Anthropic epoch cannot resume a matching foreign root on first open or restart", async (t) => {
    const f = originFixture(t);
    const id = f.add("existing");
    await f.boot("openai-codex");
    await f.serve(id, "OLD_CODEX");
    await f.boot("anthropic");
    const before = f.binding();
    const file = path.join(f.dir, id, `pi-anthropic-${before.epoch}.sqlite`);
    await f.populate(file, "anthropic", "FOREIGN_ANTHROPIC");
    const calls = f.contexts.length;
    await assert.rejects(f.ensure(id), /anthropic_root_continuity/);
    await assert.rejects(f.boot("anthropic"), /anthropic_root_continuity/);
    assert.deepEqual(f.binding(), before);
    assert.equal(f.contexts.length, calls);
    rmSync(file);
    await f.boot("anthropic");
    assert.doesNotMatch(await f.serve(id, "FRESH_ANTHROPIC"), /FOREIGN_ANTHROPIC|OLD_CODEX/);
    await f.boot("anthropic");
    assert.match(await f.serve(id, "SAME_EPOCH"), /FRESH_ANTHROPIC/);
});

void test("same Anthropic epoch completes virgin storage and recovers its sibling's pending turn", async (t) => {
    const f = originFixture(t);
    await f.boot("anthropic");
    const sibling = f.add("sibling");
    await f.serve(sibling, "SIBLING_ORIGIN");
    await f.close();
    const id = f.add("unfinished");
    mkdirSync(path.join(f.dir, id));
    const before = f.binding();
    const file = path.join(f.dir, id, `pi-anthropic-${before.epoch}.sqlite`);
    await f.pristine(file);
    f.store.admit(f.store.get(sibling)!, "$queued", "QUEUED_SIBLING");
    const partial = new DatabaseSync(file);
    partial.prepare("INSERT INTO record_ids VALUES (2,'entry')").run();
    partial.close();
    const calls = f.contexts.length;
    await assert.rejects(f.boot("anthropic"), /model_mismatch_existing_conversation/);
    assert.equal(f.store.pending(sibling).length, 1);
    assert.equal(f.contexts.length, calls);
    assert.deepEqual(f.binding(), before);
    rmSync(file);
    await f.pristine(file);
    const unknown = new DatabaseSync(file);
    unknown.exec("CREATE TABLE unexpected(body TEXT); INSERT INTO unexpected VALUES ('UNEXPECTED_DATA')");
    unknown.close();
    await assert.rejects(f.boot("anthropic"), /model_mismatch_existing_conversation/);
    assert.equal(f.store.pending(sibling).length, 1);
    rmSync(file);
    await f.pristine(file);
    await f.boot("anthropic");
    await f.ensure(sibling);
    for (let i = 0; i < 200 && f.store.pending(sibling).length; i++) await delay(10);
    assert.equal(f.store.pending(sibling).length, 0);
    assert.equal(f.contexts.length, calls + 1);
    assert.match(f.contexts[calls], /SIBLING_ORIGIN/);
    assert.match(f.contexts[calls], /QUEUED_SIBLING/);
    assert.doesNotMatch(await f.serve(id, "FIRST_TURN"), /SIBLING_ORIGIN|QUEUED_SIBLING/);
    assert.deepEqual(f.binding(), before);
});
