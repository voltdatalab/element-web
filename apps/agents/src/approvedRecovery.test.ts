/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, mkdirSync, existsSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ServiceCodexCredentials } from "./ServiceCodexCredentials.ts";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentManager } from "./matrix.ts";
import { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { createInstallationModels, PiConversation } from "./pi.ts";

import { DelegationCommands } from "./DelegationCommands.ts";

import { AgentStore } from "./store.ts";
import { usageCounts } from "./conversationUsage.ts";
import { loadFactory } from "./FactoryManifest.ts";
import { execFileSync } from "node:child_process";
import { recoveryCounts, downgradeTurns } from "./turnRecovery.ts";

void test("owner approval and terminal child outbox recovery are bound to both Pi files", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "child-service-"));
    const db = path.join(dir, "agents.sqlite");
    let store = new AgentStore(db);
    const a = store.create("@owner:test", "key", "Agent", "");
    store.token(a.id, "fixture");
    store.room(a.id, "!dm:test");
    const agent = store.get(a.id)!;
    const factory = await loadFactory(path.join(import.meta.dirname, "factories"), "principal");
    const model = fauxProvider({ provider: "openai-codex", models: [{ id: "gpt-6.1-sol" }] });
    const open = PiConversation.open.bind(PiConversation);
    const access = path.join(dir, "fixture-access.json");
    writeFileSync(access, JSON.stringify({ access: "fixture-only", expires: Date.now() + 3_600_000 }), { mode: 0o600 });
    const oauth = path.join(dir, "own", "oauth.json");
    await new ServiceCodexCredentials(oauth, access).installLogin({
        access: "own-synthetic",
        refresh: "fixture-refresh",
        expires: Date.now() + 3600000,
    });
    const authUses: boolean[] = [];
    const resolver = t.mock.method(ServiceCodexCredentials, "fromEnv");
    t.mock.method(globalThis, "fetch", async () => {
        throw new Error("unexpected_network");
    });
    const install = (_env?: NodeJS.ProcessEnv, strict = false) => {
        const result = createInstallationModels(
            {
                PI_PROVIDER: "openai-codex",
                PI_CODEX_ACCESS_FILE: access,
                PI_CODEX_OAUTH_FILE: oauth,
            },
            strict,
        );
        const provider = result.models.getProvider(result.provider)!;
        result.models.setProvider({
            ...provider,
            streamSimple: (m, c, o) => {
                authUses.push(JSON.stringify(o).includes("own-synthetic"));
                return model.provider.streamSimple(m, c, o);
            },
        });
        return result;
    };
    const root = path.resolve(import.meta.dirname, "../../..");
    const old = path.join(dir, "base");
    mkdirSync(old);
    const archive = execFileSync(
        "git",
        ["archive", "f2519417db7129d3e6d75f62ed15c58a32615842", "apps/agents/src", "apps/agents/package.json"],
        { cwd: root },
    );
    execFileSync("tar", ["-xf", "-", "-C", old], { input: archive });
    const app = path.join(old, "apps/agents");
    symlinkSync(path.resolve(import.meta.dirname, "../node_modules"), path.join(app, "node_modules"));
    const { AgentStore: OldStore } = await import(path.join(app, "src/store.ts"));
    const { AgentManager: OldManager } = await import(path.join(app, "src/matrix.ts"));
    const { PiConversation: OldPi } = await import(path.join(app, "src/pi.ts"));
    const actual = OldPi.open.bind(OldPi);
    OldPi.open = (...args: Parameters<typeof PiConversation.open>) => {
        args[6] = install;
        return actual(...args);
    };
    mkdirSync(path.join(dir, a.id), { recursive: true });
    const parentFile = path.join(dir, a.id, "pi.sqlite");
    const baseWorkspace = { machine: { ensure: async () => {} }, record: () => {} };
    const original = await OldPi.open(
        parentFile,
        "Original",
        "persisted :5 instructions",
        "gpt-6.1-sol",
        baseWorkspace,
    );
    let initialTools: string[] = [];
    model.setResponses([
        async (ctx) => {
            initialTools = ctx.messages
                .flatMap((msg) => (msg.role === "system" ? (msg.toolsAdded ?? []).map((tool) => tool.name) : []))
                .sort();
            return fauxAssistantMessage("baseline");
        },
    ]);
    assert.equal(await original.reply("$baseline", "sample"), "baseline");
    assert.ok(initialTools.includes("restart_machine"));
    await original.close();
    authUses.length = 0;
    const configText = () => {
        const pi = new DatabaseSync(parentFile, { readOnly: true });
        try {
            return pi
                .prepare(
                    `SELECT content FROM document_revisions r JOIN documents d ON d.id=r.document_id WHERE d.kind='"pi.agent"' ORDER BY r.seq DESC LIMIT 1`,
                )
                .get()?.content;
        } finally {
            pi.close();
        }
    };
    const baseConfig = configText();
    assert.ok(typeof baseConfig === "string" && baseConfig.includes("persisted :5 instructions"));
    const copy = (name: string) => {
        const target = path.join(dir, name);
        mkdirSync(path.join(target, a.id), { recursive: true });
        store.database.prepare("VACUUM INTO ?").run(path.join(target, "agents.sqlite"));
        const child = store.delegations(a.id)[0];
        const files = ["pi.sqlite", `child-${child.id}.sqlite`];
        for (const f of files) {
            const file = path.join(dir, a.id, f);
            if (!existsSync(file) || (name === "unproved" && f === "pi.sqlite")) continue;
            const pi = new DatabaseSync(file, { readOnly: true });
            try {
                pi.prepare("VACUUM INTO ?").run(path.join(target, a.id, f));
            } finally {
                pi.close();
            }
        }
    };
    t.mock.method(PiConversation, "open", (...args: Parameters<typeof PiConversation.open>) => {
        if (args[9] && args[0].startsWith(path.join(dir, a.id))) {
            copy("reserved");
            copy("unproved");
        }
        args[6] = install;
        return open(...args).then((pi) => {
            if (args[9] && args[0].startsWith(path.join(dir, a.id))) {
                const reply = pi.reply.bind(pi);
                pi.reply = async (e, text) => {
                    const answer = await reply(e, text);
                    copy("terminal");
                    copy("wrong-child");
                    const wrong = new DatabaseSync(path.join(dir, "wrong-child", a.id, path.basename(args[0])));
                    wrong.exec("UPDATE submissions SET request_id=char(120)");
                    wrong.close();
                    const file = path.join(dir, "terminal", a.id, path.basename(args[0]));
                    assert.equal((await import("./pi.ts")).finalPiAnswer(file, e, text), answer);
                    return answer;
                };
            }
            return pi;
        });
    });
    const config = {
        model: "gpt-6.1-sol",
        homeserver: "https://invalid.test",
        serverName: "test",
        adminToken: "",
        delegation: new Map([[a.id, factory]]),
    };
    const sent: string[] = [];
    const clear = new Map<string, { type: string; content: Record<string, unknown> }>();
    const offline = (Client: typeof AgentMatrixClient) => {
        const c = new Client("https://invalid.test", "synthetic");
        t.mock.method(c, "start", async () => {});
        t.mock.method(c, "stop", () => {});
        t.mock.method(c, "getJoinedRoomMembers", async () => [a.owner, `@clawdia_${a.id.replaceAll("-", "")}:test`]);
        Object.defineProperty(c, "crypto", {
            value: {
                onRoomEvent: async () => {},
                updateSyncData: async () => {},
                isRoomEncrypted: async () => true,
                decryptRoomEvent: async (e: { raw: { event_id: string } }) => {
                    const data = clear.get(e.raw.event_id);
                    if (!data) throw new Error("synthetic_missing_key");
                    return { raw: { ...e.raw, ...data } };
                },
                encryptRoomEvent: async (_r: string, _t: string, body: unknown) => body,
            },
        });
        t.mock.method(c, "doRequest", async (_m: string, _p: string, _q: unknown, b: { body: string }) => {
            sent.push(b.body);
            return {};
        });
        return c;
    };
    const client = offline(AgentMatrixClient);
    const batch = (id: string, sender = a.owner, type = "m.room.encrypted") => ({
        next_batch: "batch:" + id,
        rooms: {
            join: {
                [agent.room_id!]: {
                    timeline: { limited: true, events: [{ event_id: id, sender, type, content: {} }] },
                },
            },
        },
    });
    const sync = async (c: AgentMatrixClient, id: string, sender = a.owner) => {
        await Reflect.get(c, "processSync").call(c, batch(id, sender));
    };
    class Manager extends AgentManager {
        protected override machine() {
            return undefined;
        }
        protected override createClient(): AgentMatrixClient {
            return client as unknown as AgentMatrixClient;
        }
    }
    let manager = new Manager({ ...config, stateDir: dir }, store);
    try {
        const args = {
            role: "analista",
            station: "entregar",
            objective: "SYNTHETIC_BRIEF",
            inputs: ["SYNTHETIC_INPUT"],
            evidence: "SYNTHETIC_EVIDENCE",
        };
        model.setResponses([
            fauxAssistantMessage(fauxToolCall("delegate", args), { stopReason: "toolUse" }),
            fauxAssistantMessage("pai"),
            async (ctx, opts, _s, m) => {
                assert.equal(
                    ctx.messages.flatMap((msg) => (msg.role === "system" ? (msg.toolsAdded ?? []) : [])).length,
                    0,
                );
                assert.ok(!JSON.stringify(ctx).includes("PARENT_PRIVATE"));
                assert.deepEqual(
                    recoveryCounts(dir)
                        .filter((r) => r.scope === "child")
                        .map((r) => r.classification),
                    ["execution_unconfirmed"],
                );
                copy("dispatch");
                await opts?.onProviderStreamEvent?.(
                    { type: "response.completed", response: { usage: { input_tokens: 17, output_tokens: 5 } } },
                    m,
                );
                return fauxAssistantMessage("filho");
            },
        ]);
        const bot = await manager.recover(agent);
        await manager.drain(agent, bot);
        client.emit("room.message", agent.room_id, {
            event_id: "$turn",
            sender: a.owner,
            content: { msgtype: "m.text", body: "PARENT_PRIVATE" },
        });
        await manager.drain(agent, bot);
        const id = store.delegations(a.id)[0].id;
        new DelegationCommands(a.id, store, factory.hash, async () => {}).handle(
            "$approve",
            "!clawdia aprovar " + id,
            true,
        );
        copy("approved");
        copy("wrong-event");
        const wrong = new DatabaseSync(path.join(dir, "wrong-event", "agents.sqlite"));
        wrong.prepare("UPDATE messages SET body=? WHERE event_id=?").run("different original", "$turn");
        wrong.close();
        copy("approvedMissingParent");
        (await import("node:fs")).unlinkSync(path.join(dir, "approvedMissingParent", a.id, "pi.sqlite"));
        await manager.drain(agent, bot);
        assert.deepEqual(authUses, [true, true, true]);
        assert.equal(resolver.mock.callCount(), 3);
        const rows = usageCounts(dir);
        assert.deepEqual(
            rows.map((r) => [
                r.scope,
                r.model_calls,
                r.tool_calls,
                r.input_tokens,
                r.output_tokens,
                r.provider,
                r.model,
                r.cost,
            ]),
            [
                ["child", 1, 0, 17, 5, "openai-codex", "gpt-6.1-sol", "unavailable"],
                ["dm", 2, 1, null, null, "openai-codex", "gpt-6.1-sol", "unavailable"],
            ],
        );
        assert.notEqual(rows[0].conversation, rows[1].conversation);
        const unresolved = "$ordinary-encrypted";
        await sync(client, unresolved);
        const decoy = {
            type: "m.room.message",
            content: { msgtype: "m.text", body: "!clawdia aprovar " + id },
            event_id: unresolved,
        };
        client.emit("room.decrypted_event", agent.room_id, { ...decoy, sender: "@other:test" });
        client.emit("room.decrypted_event", "!another:test", { ...decoy, sender: a.owner });
        await t.test("unclassified owner ciphertext blocks both downgrade paths", async () => {
            assert.ok(recoveryCounts(dir).some((r) => r.classification === "unresolved_ciphertext" && r.total === 1));
            for (const mode of [true, false]) await assert.rejects(downgradeTurns(dir, mode), /unresolved/);
        });
        // Successful decryption before ordinary DM admission; a crash here must not consume the DM.
        const plain = { type: "m.room.message", content: { msgtype: "m.text", body: "ordinary synthetic DM" } };
        clear.set(unresolved, plain);
        client.emit("room.decrypted_event", agent.room_id, { ...plain, event_id: unresolved, sender: a.owner });
        await sync(client, "$other", "@other:test");
        clear.set("$nonmessage", { type: "m.reaction", content: {} });
        await sync(client, "$nonmessage");
        clear.set("$ignored", {
            type: "m.room.message",
            content: { msgtype: "m.text", body: "!clawdia aprovar " + id },
        });
        await sync(client, "$ignored");
        await manager.close();
        store.close();
        await t.test("f2519417db replays old commands without writes and continues the actual parent Pi", async () => {
            const tables = (db: DatabaseSync): Record<string, Record<string, unknown>[]> =>
                Object.fromEntries(
                    db
                        .prepare(
                            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
                        )
                        .all()
                        .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
                );
            const snapshot = (file: string) => {
                const db = new DatabaseSync(file, { readOnly: true });
                try {
                    return tables(db);
                } finally {
                    db.close();
                }
            };
            const parent = path.join(dir, a.id, "pi.sqlite"),
                child = path.join(dir, a.id, `child-${id}.sqlite`);
            const prior = snapshot(db),
                parentBefore = snapshot(parent),
                childBefore = snapshot(child);
            await downgradeTurns(dir, true);
            assert.equal(configText(), baseConfig);
            const projected = snapshot(db),
                projectedPi = snapshot(parent);
            for (const event of [unresolved, "$other", "$nonmessage"]) {
                for (const table of ["messages", "room_controls"])
                    assert.ok(!projected[table].some((r) => r.event_id === event));
            }
            for (const [table, rows] of Object.entries(prior))
                for (const row of rows)
                    assert.ok(
                        projected[table].some((x) => JSON.stringify(x) === JSON.stringify(row)),
                        `prior ${table}`,
                    );
            for (const [table, rows] of Object.entries(parentBefore))
                for (const row of rows) {
                    if (projectedPi[table].some((x) => JSON.stringify(x) === JSON.stringify(row))) continue;
                    assert.equal(table, "document_revisions");
                    assert.ok(
                        projectedPi.factory_projected_configs.some(
                            (x) => x.document_id === row.document_id && x.seq === row.seq && x.content === row.content,
                        ),
                    );
                }
            assert.deepEqual(snapshot(child), childBefore);
            await downgradeTurns(dir, true);
            assert.deepEqual(snapshot(db), projected);
            assert.deepEqual(snapshot(parent), projectedPi);
            const oldStore = new OldStore(db);
            let tools = 0;
            const { AgentMatrixClient: LegacyClient } = await import(path.join(app, "src/AgentMatrixClient.ts"));
            const oldClient = offline(LegacyClient);
            class Base extends (OldManager as typeof AgentManager) {
                protected override createClient() {
                    return oldClient;
                }
                protected override machine() {
                    return {
                        ensure: async () => {},
                        request: async () => {
                            tools++;
                            return {};
                        },
                    } as unknown as import("./FirecrackerMachine.ts").FirecrackerMachine;
                }
            }
            oldStore.confirmMachine(a.id);
            const legacy = new Base({ ...config, stateDir: dir }, oldStore);
            try {
                client.removeAllListeners();
                const b = await legacy.recover(agent);
                await legacy.drain(agent, b);
                const emit = (id: string, body: string) => {
                    const event = {
                        type: "m.room.message",
                        event_id: id,
                        sender: a.owner,
                        content: { msgtype: "m.text", body },
                    };
                    oldClient.emit("room.decrypted_event", agent.room_id, event);
                    oldClient.emit("room.message", agent.room_id, event);
                };
                const before = tables(oldStore.database),
                    calls = model.state.callCount,
                    count = sent.length;
                emit("$approve", "!clawdia aprovar " + id);
                emit("$turn", "PARENT_PRIVATE");
                await sync(oldClient, "$ignored");
                await legacy.drain(agent, b);
                assert.deepEqual(tables(oldStore.database), before);
                assert.equal(sent.length, count);
                assert.equal(model.state.callCount, calls);
                model.setResponses([
                    async (ctx) => {
                        assert.ok(JSON.stringify(ctx.messages).includes("pending_owner_approval"));
                        const tools = new Set<string>();
                        let instructions = "";
                        for (const msg of ctx.messages) {
                            if (msg.role !== "system") continue;
                            for (const tool of msg.toolsRemoved ?? []) tools.delete(tool.name);
                            for (const tool of msg.toolsAdded ?? []) tools.add(tool.name);
                            instructions = msg.sections?.instructions ?? instructions;
                        }
                        assert.deepEqual([...tools].sort(), initialTools);
                        assert.ok(tools.has("restart_machine"));
                        assert.ok(!tools.has("delegate"));
                        assert.ok(instructions.includes("persisted :5 instructions"));
                        assert.ok(!instructions.includes("Use the delegate tool"));
                        return fauxAssistantMessage(fauxToolCall("restart_machine", {}), { stopReason: "toolUse" });
                    },
                    fauxAssistantMessage("resposta :5"),
                ]);
                await sync(oldClient, unresolved);
                await legacy.drain(agent, b);
                assert.equal(tools, 1);
                assert.equal(sent.at(-1), "resposta :5");
                assert.equal(sent.length, count + 1);
                assert.equal(model.state.callCount, calls + 2);
                await sync(oldClient, unresolved);
                await legacy.drain(agent, b);
                assert.equal(sent.length, count + 1);
                assert.equal(model.state.callCount, calls + 2);
            } finally {
                await legacy.close();
                oldStore.close();
            }
            const upgraded = new AgentStore(db);
            try {
                for (const e of ["$approve", "$turn", unresolved])
                    assert.equal(
                        upgraded.database.prepare("SELECT delivered FROM messages WHERE event_id=?").get(e)?.delivered,
                        1,
                    );
                upgraded.assertFactoryBindings();
                assert.equal(upgraded.delegation(a.id, id)?.state, "done");
                assert.deepEqual(snapshot(child), childBefore);
                const after = snapshot(parent);
                for (const table of ["entries", "tasks", "submissions"])
                    for (const row of parentBefore[table])
                        assert.ok(after[table].some((x) => JSON.stringify(x) === JSON.stringify(row)));
                assert.ok(
                    after.submissions.some(
                        (row) => row.request_id === JSON.stringify(unresolved) && row.status === "done",
                    ),
                );
            } finally {
                upgraded.close();
            }
        });
        for (const cut of [
            "approved",
            "approvedMissingParent",
            "reserved",
            "dispatch",
            "terminal",
            "unproved",
            "wrong-event",
            "wrong-child",
        ])
            await t.test(cut, async () => {
                const stateDir = path.join(dir, cut);
                const beforeSent = sent.length;
                const calls = model.state.callCount;
                model.setResponses([fauxAssistantMessage("recuperado")]);
                for (let replay = 0; replay < 2; replay++) {
                    store = new AgentStore(path.join(stateDir, "agents.sqlite"));
                    manager = new Manager({ ...config, stateDir }, store);
                    client.removeAllListeners();
                    const recovered = await manager.recover(agent);
                    await manager.drain(agent, recovered);
                    await manager.close();
                    store.close();
                }
                if (cut === "dispatch") {
                    const report: ReturnType<typeof recoveryCounts> = JSON.parse(
                        execFileSync(
                            process.execPath,
                            [path.join(import.meta.dirname, "turnRecovery.ts"), "status", stateDir],
                            { encoding: "utf8" },
                        ),
                    );
                    assert.deepEqual(
                        report.filter((r) => r.scope === "dm"),
                        [{ scope: "dm", classification: "execution_lost", total: 1 }],
                    );
                }
                const dispatch = cut === "approved" || cut === "reserved";
                const complete = dispatch || cut === "terminal";
                assert.equal(model.state.callCount - calls, Number(dispatch));
                assert.deepEqual(
                    sent.slice(beforeSent).filter((v) => ["recuperado", "filho"].includes(v)),
                    complete ? [dispatch ? "recuperado" : "filho"] : [],
                );
                assert.deepEqual(
                    recoveryCounts(stateDir)
                        .filter((r) => r.scope === "child")
                        .map((r) => r.classification),
                    complete ? [] : ["execution_lost"],
                );
            });
    } finally {
        await manager.close().catch(() => {});
        try {
            store.close();
        } catch {}
        rmSync(dir, { recursive: true, force: true });
    }
});
