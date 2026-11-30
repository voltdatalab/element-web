/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter, once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { downgradeTurns, recoveryCounts } from "./turnRecovery.ts";
import { AgentStore } from "./store.ts";
import { beginTurnActivity, pulseInterval, turnSample } from "./TurnActivity.ts";
import { AgentManager } from "./matrix.ts";
import type { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { PiConversation } from "./pi.ts";
import { roomRevisionFolder, roomTurnPrompt } from "./roomTurnFiles.ts";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

async function cliStatus(state: string): Promise<{ scope: string; classification: string; total: number }[]> {
    const { stdout } = await promisify(execFile)(process.execPath, [
        path.join(import.meta.dirname, "turnRecovery.ts"),
        "status",
        state,
    ]);
    return JSON.parse(stdout);
}

void test(
    "SIGKILL stops the live event counter even when the reservation and slot survive",
    { timeout: 30000 },
    async (t) => {
        const folder = mkdtempSync(path.join(tmpdir(), "turn-kill-"));
        t.after(() => rmSync(folder, { recursive: true, force: true }));
        const file = path.join(folder, "agents.sqlite");
        const writer = spawn(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `
        import { mkdirSync } from 'node:fs'; import path from 'node:path';
        import { AgentStore } from './store.ts'; import { beginTurnActivity } from './TurnActivity.ts';
        const folder = process.argv[1]; const s = new AgentStore(path.join(folder, 'agents.sqlite'));
        const agent = s.create('owner', 'key', 'Agent', ''); mkdirSync(path.join(folder, agent.id), {mode:0o700});
        for (const e of ['one','two']) { s.admit(agent, e, 'test'); s.beginExecution(e); }
        if (!beginTurnActivity(folder, agent.id, 'two')) throw new Error('test_setup');
        process.stdout.write('ready'); setInterval(()=>{}, 1000);
    `,
                folder,
            ],
            { cwd: import.meta.dirname, stdio: ["ignore", "pipe", "inherit"] },
        );
        const exited = once(writer, "exit");
        try {
            assert.equal(String((await Promise.race([once(writer.stdout, "data"), exited]))[0]), "ready");
            assert.deepEqual(await cliStatus(folder), [
                { scope: "dm", classification: "executing", total: 1 },
                { scope: "dm", classification: "execution_unconfirmed", total: 1 },
            ]);
        } finally {
            writer.kill("SIGKILL");
            await exited;
        }
        for (let i = 0; i < 3; i++) {
            assert.deepEqual(await cliStatus(folder), [
                { scope: "dm", classification: "execution_unconfirmed", total: 2 },
            ]);
            new AgentStore(file).close();
        }
    },
);

void test("a higher counter from a replacement generation does not prove execution", async (t) => {
    const folder = mkdtempSync(path.join(tmpdir(), "turn-replacement-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const store = new AgentStore(path.join(folder, "agents.sqlite"));
    const agent = store.create("owner", "key", "Agent", "");
    store.admit(agent, "event", "test");
    assert.ok(store.beginExecution("event"));
    store.close();
    mkdirSync(path.join(folder, agent.id));
    const slot = path.join(folder, agent.id, ".turn-activity");
    t.mock.timers.enable({ apis: ["setInterval"] });
    const next = beginTurnActivity(folder, agent.id, "event");
    assert.ok(next);
    t.after(next);
    t.mock.timers.tick(pulseInterval);
    const replacement = turnSample(folder, agent.id, "event")!;
    renameSync(slot, `${slot}.next`);
    const first = beginTurnActivity(folder, agent.id, "event");
    assert.ok(first);
    t.after(first);
    const original = turnSample(folder, agent.id, "event")!;
    assert.notEqual(original.generation, replacement.generation);
    assert.ok(replacement.count > original.count);

    // Swap valid slots at the CLI's sampling boundary rather than racing a wall-clock timeout.
    const preload = `import timers from 'node:timers/promises'; import {syncBuiltinESMExports} from 'node:module';
        import {renameSync} from 'node:fs'; timers.setTimeout = async () => renameSync(${JSON.stringify(`${slot}.next`)}, ${JSON.stringify(slot)});
        syncBuiltinESMExports();`;
    const { stdout } = await promisify(execFile)(process.execPath, [
        "--import",
        `data:text/javascript,${encodeURIComponent(preload)}`,
        path.join(import.meta.dirname, "turnRecovery.ts"),
        "status",
        folder,
    ]);
    assert.deepEqual(turnSample(folder, agent.id, "event"), replacement);
    assert.deepEqual(JSON.parse(stdout), [{ scope: "dm", classification: "execution_unconfirmed", total: 1 }]);
});

for (const cut of [
    "admission",
    "ensure",
    "ready",
    "pi-done",
    "ambiguous",
    "model",
    "tool",
    "upload",
    "uploaded",
    "file",
    "file-confirmed",
    "text",
    "acknowledged",
]) {
    void test(`DM crash snapshot at ${cut} survives repeated startup and Matrix replay`, async (t) => {
        const folder = mkdtempSync(path.join(tmpdir(), "turn-"));
        t.after(() => rmSync(folder, { recursive: true, force: true }));
        const live = path.join(folder, "agents.sqlite");
        const restart = path.join(folder, "restart");
        mkdirSync(restart);
        const copy = path.join(restart, "agents.sqlite");
        const store = new AgentStore(live);
        const agent = store.create("@owner:test", "key", "Agent", "");
        store.room(agent.id, "!dm:test");
        store.token(agent.id, "fixture");
        // This device completed its original machine provisioning before the turn under test.
        store.confirmMachine(agent.id);
        const ready = store.get(agent.id)!;
        const config = {
            homeserver: "https://invalid.invalid",
            serverName: "test",
            adminToken: "fixture",
            stateDir: folder,
            model: "faux-1",
        };
        let copied = false;
        let observed: unknown;

        const snapshot = (at: string) => {
            if (at !== cut || copied) return;
            copied = true;
            if (["model", "tool", "pi-done"].includes(at)) {
                assert.deepEqual(
                    recoveryCounts(folder)
                        .filter((r) => r.scope === "dm")
                        .map((r) => r.classification),
                    [at === "pi-done" ? "result_recorded" : "execution_unconfirmed"],
                );
            }
            store.database.prepare("VACUUM INTO ?").run(copy);
            if (at !== "admission") {
                const db = new DatabaseSync(path.join(folder, agent.id, "pi.sqlite"), { readOnly: true });
                try {
                    db.prepare("VACUUM INTO ?").run(path.join(folder, "snapshot-pi.sqlite"));
                } finally {
                    db.close();
                }
            }
        };
        const saveAnswer = store.answer.bind(store);
        t.mock.method(store, "answer", (event: string, answer: string) => {
            if (cut === "pi-done") observed = recoveryCounts(folder).map((r) => ({ ...r }));
            snapshot("pi-done");
            snapshot("ambiguous");
            saveAnswer(event, answer);
        });
        let tools = 0;
        let preparations = 0;
        const model = fauxProvider();
        const install = () => {
            const models = createModels();
            models.setProvider(model.provider);
            return { models, provider: "faux" };
        };
        model.setResponses([
            async () => {
                if (cut === "model") observed = await cliStatus(folder);
                snapshot("model");
                return fauxAssistantMessage(fauxToolCall("write_file", { path: "a.txt", content: "fixture" }), {
                    stopReason: "toolUse",
                });
            },
            fauxAssistantMessage("answer"),
        ]);
        const machine = {
            ensure: async () => {
                preparations++;
                snapshot("ensure");
            },
            file: async () => {
                tools++;
                if (cut === "tool") observed = await cliStatus(folder);
                snapshot("tool");
                return { path: "a.txt", content: "fixture", sha256: "digest" };
            },
        } as unknown as FirecrackerMachine;
        const open = PiConversation.open.bind(PiConversation);
        let current = store;
        const opens = t.mock.method(PiConversation, "open", async (...args: Parameters<typeof PiConversation.open>) =>
            open(args[0], args[1], args[2], args[3], args[4], args[5], install, args[7]),
        );
        const effects: string[] = [];
        const client = Object.assign(new EventEmitter(), {
            start: async () => {},
            stop: () => {},
            getJoinedRoomMembers: async () => [agent.owner],
            crypto: {
                encryptMedia: async () => {
                    snapshot("ready");
                    return { file: {}, buffer: Buffer.alloc(0) };
                },
                encryptRoomEvent: async (_r: string, _t: string, content: { msgtype: string }) => {
                    snapshot(content.msgtype === "m.file" ? "uploaded" : "file-confirmed");
                    return content;
                },
            },
            uploadContent: async () => {
                effects.push("upload");
                snapshot("upload");
                return "mxc://test/file";
            },
            doRequest: async (_m: string, _p: string, _q: unknown, body: { msgtype: string }) => {
                const kind = body.msgtype === "m.file" ? "file" : "text";
                effects.push(kind);
                snapshot(kind);
                return {};
            },
        });
        class Manager extends AgentManager {
            protected override machine() {
                return machine;
            }
            protected override createClient(): AgentMatrixClient {
                return client as unknown as AgentMatrixClient;
            }
        }
        const event = { event_id: "$event", sender: agent.owner, content: { msgtype: "m.text", body: "request" } };
        const manager = new Manager(config, store);
        const bot = await manager.recover(ready);
        await manager.drain(ready, bot);
        client.emit("room.message", ready.room_id, event);
        snapshot("admission");
        await manager.drain(ready, bot);
        snapshot("acknowledged");
        if (["model", "tool", "pi-done"].includes(cut)) {
            assert.deepEqual(
                observed,
                cut === "pi-done"
                    ? [
                          { scope: "artifact", classification: "result_recorded", total: 1 },
                          { scope: "dm", classification: "result_recorded", total: 1 },
                      ]
                    : [{ scope: "dm", classification: "executing", total: 1 }],
            );
            assert.deepEqual(await cliStatus(folder), []);
        }
        assert.ok(copied);
        const totals = store.database
            .prepare("SELECT kind,count(*) AS n FROM usage_calls GROUP BY kind ORDER BY kind")
            .all();
        assert.deepEqual(
            totals.map((r) => [r.kind, r.n]),
            [
                ["model", 2],
                ["tool", 1],
            ],
        );
        await manager.close();
        store.close();
        client.removeAllListeners();
        const priorOpens = opens.mock.callCount();
        const before = model.state.callCount;
        const restartConfig = { ...config, stateDir: path.join(folder, "restart") };
        if (cut !== "admission") {
            const dir = path.join(restartConfig.stateDir, agent.id);
            mkdirSync(dir, { recursive: true });
            copyFileSync(path.join(folder, "snapshot-pi.sqlite"), path.join(dir, "pi.sqlite"));
            if (cut === "ambiguous") {
                const db = new DatabaseSync(path.join(dir, "pi.sqlite"));
                db.exec(`INSERT INTO submissions SELECT id+100,conversation_id,request_id,status,
                    json_set(record,'$.id',id+100) FROM submissions`);
                db.close();
            }
        }
        if (cut === "model" || cut === "tool") {
            const rollback = path.join(folder, "rollback");
            mkdirSync(rollback);
            const drained = new AgentStore(path.join(rollback, "agents.sqlite"));
            const registered = drained.create("owner", "key", "agent", "");
            drained.close();
            const piDir = path.join(rollback, registered.id);
            mkdirSync(piDir);
            copyFileSync(path.join(folder, "snapshot-pi.sqlite"), path.join(piDir, "pi.sqlite"));
            await assert.rejects(downgradeTurns(rollback), /pi_execution_quarantined/);
            for (let i = 0; i < 2; i++)
                await assert.rejects(
                    open(
                        path.join(folder, "snapshot-pi.sqlite"),
                        "A",
                        "",
                        "faux-1",
                        { machine, record: () => {} },
                        undefined,
                        install,
                    ),
                    /pi_execution_quarantined/,
                );
        }
        if (cut === "admission") model.setResponses([fauxAssistantMessage("recovered")]);
        effects.length = 0;
        for (let i = 0; i < 2; i++) {
            current = new AgentStore(copy);
            const manager = new Manager(restartConfig, current);
            const bot = await manager.recover(ready);
            client.emit("room.message", ready.room_id, event);
            await manager.drain(ready, bot);
            assert.equal(current.database.prepare("SELECT body FROM messages").get()?.body, "request");
            if (cut === "pi-done")
                assert.equal(current.database.prepare("SELECT answer FROM messages").get()?.answer, "answer");
            const classification = current.database
                .prepare("SELECT classification FROM turn_recovery_counts WHERE scope='dm'")
                .get()?.classification;
            assert.equal(
                classification,
                ["ensure", "model", "tool", "ambiguous"].includes(cut)
                    ? "execution_lost"
                    : ["upload", "file", "text"].includes(cut)
                      ? "delivery_uncertain"
                      : undefined,
            );
            if (["ensure", "model", "tool", "ambiguous"].includes(cut)) {
                assert.deepEqual(
                    recoveryCounts(restart)
                        .filter((r) => r.scope === "dm")
                        .map((r) => r.classification),
                    ["execution_unconfirmed"],
                );
            }
            const rows = current.database.prepare("SELECT kind,outcome FROM usage_calls").all();
            const expectedModels = cut === "ensure" ? 0 : ["admission", "model", "tool"].includes(cut) ? 1 : 2;
            assert.equal(rows.filter((r) => r.kind === "model").length, expectedModels);
            assert.equal(
                rows.filter((r) => r.kind === "tool").length,
                ["admission", "ensure", "model"].includes(cut) ? 0 : 1,
            );
            assert.equal(rows.filter((r) => r.kind === "model" && r.outcome === null).length, cut === "model" ? 1 : 0);
            await manager.close();
            current.close();
            client.removeAllListeners();
        }
        assert.equal(model.state.callCount - before, cut === "admission" ? 1 : 0);
        assert.equal(opens.mock.callCount() - priorOpens, cut === "admission" ? 1 : 0);
        assert.equal(model.state.deferredFetchCount, 0);
        assert.equal(tools, 1);
        assert.equal(preparations, cut === "admission" ? 2 : 1);
        assert.deepEqual(
            effects,
            cut === "admission" || cut === "file-confirmed"
                ? ["text"]
                : cut === "uploaded"
                  ? ["file", "text"]
                  : cut === "ready" || cut === "pi-done"
                    ? ["upload", "file", "text"]
                    : [],
        );
    });
}

void test("room persisted before machine ensure is not a provisioning receipt", async (t) => {
    const folder = mkdtempSync(path.join(tmpdir(), "provision-"));
    const store = new AgentStore(path.join(folder, "agents.sqlite"));
    const agent = store.create("@owner:test", "key", "Agent", "");
    store.token(agent.id, "fixture");
    let calls = 0;
    let fail = true;
    const bot = Object.assign(new EventEmitter(), {
        resolveRoom: async () => "!dm:test",
        start: async () => {},
        stop() {},
    });
    class Manager extends AgentManager {
        protected override createClient() {
            return bot as unknown as AgentMatrixClient;
        }
        protected override machine() {
            return {
                ensure: async () => {
                    calls++;
                    if (fail) throw new Error("unavailable");
                },
            } as unknown as FirecrackerMachine;
        }
    }
    const manager = new Manager(
        { homeserver: "", serverName: "test", adminToken: "", stateDir: folder, model: "faux-1" },
        store,
    );
    t.after(async () => {
        await manager.close();
        store.close();
        rmSync(folder, { recursive: true, force: true });
    });
    await assert.rejects(manager.ensure(store.get(agent.id)!), /unavailable/);
    assert.equal(store.get(agent.id)?.room_id, "!dm:test");
    await assert.rejects(manager.ensure(store.get(agent.id)!), /unavailable/);
    assert.equal(store.get(agent.id)?.status, "failed");
    await assert.rejects(manager.recover(store.get(agent.id)!), /unavailable/);
    fail = false;
    await manager.ensure(store.get(agent.id)!);
    assert.equal(calls, 4);
    assert.equal(store.get(agent.id)?.status, "ready");
});

void test("a failed Pi open leaves model order intact and drains ready DM text", async (t) => {
    const folder = mkdtempSync(path.join(tmpdir(), "dm-order-"));
    const store = new AgentStore(path.join(folder, "agents.sqlite"));
    const agent = store.create("@owner:test", "key", "Agent", "");
    store.token(agent.id, "fixture");
    store.room(agent.id, "!dm:test");
    for (const id of ["$a", "$b", "$c"]) store.admit(agent, id, id);
    store.beginExecution("$b");
    store.answer("$b", "ready B");
    const sent: string[] = [],
        calls: string[] = [];
    const client = Object.assign(new EventEmitter(), {
        start: async () => {},
        stop() {},
        getJoinedRoomMembers: async () => [agent.owner],
        crypto: { encryptRoomEvent: async (_room: string, _type: string, content: object) => content },
        doRequest: async (_m: string, _p: string, _q: unknown, body: { body: string }) => {
            sent.push(body.body);
        },
    });
    let ensures = 0;
    class Manager extends AgentManager {
        protected override createClient() {
            return client as unknown as AgentMatrixClient;
        }
        protected override machine() {
            return {
                ensure: async () => {
                    ensures++;
                },
            } as unknown as FirecrackerMachine;
        }
    }
    const manager = new Manager(
        { homeserver: "", serverName: "test", adminToken: "", stateDir: folder, model: "faux-1" },
        store,
    );
    t.after(async () => {
        await manager.close();
        store.close();
        rmSync(folder, { recursive: true, force: true });
    });
    let fail = true;
    const deliveriesAtOpen: number[] = [];
    const opens = t.mock.method(PiConversation, "open", async () => {
        deliveriesAtOpen.push(sent.length);
        if (fail) throw new Error("model_not_supported");
        return {
            reply: async (id: string) => {
                calls.push(id);
                return id;
            },
            close: async () => {},
        };
    });
    const registered = store.get(agent.id)!;
    const bot = await manager.recover(registered);
    await manager.drain(registered, bot);
    assert.deepEqual(sent, ["ready B"]);
    assert.deepEqual(calls, []);
    assert.equal(ensures, 0);
    assert.notEqual(store.get(agent.id)?.status, "ready");
    fail = false;
    await manager.drain(registered, bot);
    assert.deepEqual(calls, ["$a", "$c"]);
    assert.deepEqual(sent, ["ready B", "$a", "$c"]);
    await manager.ensure(registered);
    assert.equal(ensures, 1);
    assert.equal(store.get(agent.id)?.status, "ready");
    assert.ok(opens.mock.callCount() >= 2);
    assert.equal(deliveriesAtOpen[0], 1);
});

void test("only the originating Pi execution can authorize a recovered PUT", async (t) => {
    const folder = mkdtempSync(path.join(tmpdir(), "pi-origin-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const source = path.join(folder, "source.sqlite");
    const model = fauxProvider();
    const models = createModels();
    models.setProvider(model.provider);
    model.setResponses([fauxAssistantMessage("A1"), fauxAssistantMessage("A2")]);
    const prompt = "identical input";
    const pi = await PiConversation.open(source, "Agent", "", "faux-1", undefined, undefined, () => ({
        models,
        provider: "faux",
    }));
    try {
        assert.equal(await pi.reply("$one", prompt), "A1");
        assert.equal(await pi.reply("$two", prompt), "A2");
    } finally {
        await pi.close();
    }
    const opens = t.mock.method(PiConversation, "open", () => {
        throw new Error("unexpected open");
    });
    for (const scenario of [
        "copied",
        "earlier",
        "later",
        "input",
        "producer",
        "result",
        "unfinished",
        "failed",
        "intact-first",
        "intact",
    ]) {
        await t.test(scenario, async (t) => {
            const store = new AgentStore(":memory:");
            const agent = store.create("@owner:test", "key", "Agent", "");
            store.room(agent.id, "!dm:test");
            store.token(agent.id, "fixture");
            const event = scenario === "later" || scenario === "intact-first" ? "$one" : "$two";
            store.admit(agent, event, prompt);
            assert.ok(store.beginExecution(event));
            const dir = path.join(folder, agent.id);
            mkdirSync(dir);
            const file = path.join(dir, "pi.sqlite");
            copyFileSync(source, file);
            const db = new DatabaseSync(file);
            try {
                const [one, two] = db
                    .prepare(`SELECT s.id, json_extract(s.record,'$.entry') AS input,
                    a.id AS answer, json_extract(a.record,'$.byTaskId') AS producer FROM submissions s
                    JOIN entries a ON a.id=json_extract(s.record,'$.answer') ORDER BY s.id`)
                    .all();
                if (scenario === "copied") {
                    db.prepare(`UPDATE submissions SET record=json_set(record,'$.answer',?) WHERE id=?`).run(
                        one.answer,
                        two.id,
                    );
                } else if (scenario === "earlier" || scenario === "later") {
                    // Swap both pointers: neither uniqueness nor matching prompt text proves ownership.
                    db.prepare(
                        `UPDATE submissions SET record=json_set(record,'$.answer',CASE id WHEN ? THEN ? ELSE ? END)`,
                    ).run(one.id, two.answer, one.answer);
                } else if (scenario === "input") {
                    db.prepare(`UPDATE submissions SET record=json_set(record,'$.entry',?) WHERE id=?`).run(
                        one.input,
                        two.id,
                    );
                } else if (scenario === "producer") {
                    db.prepare(`UPDATE entries SET record=json_set(record,'$.byTaskId',?) WHERE id=?`).run(
                        one.producer,
                        two.answer,
                    );
                } else if (scenario === "result") {
                    db.prepare(
                        `UPDATE tasks SET record=json_set(record,'$.state.outcome.result.entryId',?) WHERE id=?`,
                    ).run(one.answer, two.producer);
                } else if (scenario === "unfinished") {
                    db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(two.producer);
                } else if (scenario === "failed") {
                    db.prepare(
                        `UPDATE tasks SET record=json_set(record,'$.state.outcome.status','failed') WHERE id=?`,
                    ).run(two.producer);
                }
            } finally {
                db.close();
            }
            const sent: string[] = [];
            const client = Object.assign(new EventEmitter(), {
                start: async () => {},
                stop() {},
                getJoinedRoomMembers: async () => [agent.owner],
                crypto: { encryptRoomEvent: async (_r: string, _t: string, content: object) => content },
                doRequest: async (method: string, _p: string, _q: unknown, body: { body: string }) => {
                    sent.push(`${method}:${body.body}`);
                },
            });
            class Manager extends AgentManager {
                protected override machine() {
                    return undefined;
                }
                protected override createClient() {
                    return client as unknown as AgentMatrixClient;
                }
            }
            const manager = new Manager(
                { homeserver: "", serverName: "test", adminToken: "", stateDir: folder, model: "faux-1" },
                store,
            );
            t.after(async () => {
                await manager.close();
                store.close();
            });
            const registered = store.get(agent.id)!;
            const bot = await manager.recover(registered);
            await manager.drain(registered, bot);
            assert.deepEqual(sent, scenario === "intact" ? ["PUT:A2"] : scenario === "intact-first" ? ["PUT:A1"] : []);
            assert.equal(
                store.database.prepare("SELECT classification FROM turn_recovery_counts WHERE scope='dm'").get()
                    ?.classification,
                scenario.startsWith("intact") ? undefined : "execution_lost",
            );
            assert.equal(opens.mock.callCount(), 0);
            assert.equal(model.state.callCount, 2);
        });
    }
});

/** A real Pi receipt for one DM input in the given file, produced by the deterministic model. */
async function piReceipt(file: string, event: string, body: string, answer: string): Promise<void> {
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage(answer)]);
    const models = createModels();
    models.setProvider(faux.provider);
    const harness = await Harness.open(
        await openNodeSqliteStorage(file),
        { models, registry: createRegistry() },
        BACKGROUND_CONTEXT,
    );
    try {
        await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
        assert.equal(await new PiConversation(harness).reply(event, body), answer);
    } finally {
        await harness.close(BACKGROUND_CONTEXT);
    }
}

for (const [ran, restarted] of [
    ["pi-anthropic.sqlite", "openai-codex"],
    ["pi.sqlite", "anthropic"],
] as const) {
    void test(`a terminal receipt in ${ran} is recovered after restarting in ${restarted}`, async (t) => {
        const folder = mkdtempSync(path.join(tmpdir(), "turn-provider-"));
        t.after(() => rmSync(folder, { recursive: true, force: true }));
        const store = new AgentStore(path.join(folder, "agents.sqlite"));
        t.after(() => store.close());
        const agent = store.create("@owner:test", "key", "Agent", "");
        store.room(agent.id, "!dm:test");
        store.token(agent.id, "fixture");
        store.admit(agent, "$event", "request");
        assert.ok(store.beginExecution("$event", ran));
        const dir = path.join(folder, agent.id);
        mkdirSync(dir, { mode: 0o700 });
        await piReceipt(path.join(dir, ran), "$event", "request", "recorded answer");
        // The other provider's file holds unrelated history and no receipt for this event.
        const other = ran === "pi.sqlite" ? "pi-anthropic.sqlite" : "pi.sqlite";
        await piReceipt(path.join(dir, other), "$other", "unrelated", "other answer");
        t.mock.property(process, "env", { ...process.env, PI_PROVIDER: restarted });
        const expected = [{ scope: "dm", classification: "result_recorded", total: 1 }];
        assert.deepEqual(
            recoveryCounts(folder).map((r) => ({ ...r })),
            expected,
        );
        assert.deepEqual(await cliStatus(folder), expected);
        // Matrix recovery imports the answer from the recorded file; no model runs.
        const client = Object.assign(new EventEmitter(), { start: async () => {}, stop: () => {} });
        class Manager extends AgentManager {
            protected override machine() {
                return undefined;
            }
            protected override createClient(): AgentMatrixClient {
                return client as unknown as AgentMatrixClient;
            }
        }
        const opens = t.mock.method(PiConversation, "open", () => Promise.reject(new Error("unexpected_open")));
        const manager = new Manager(
            {
                homeserver: "https://invalid.invalid",
                serverName: "test",
                adminToken: "fixture",
                stateDir: folder,
                model: "faux-1",
            },
            store,
        );
        await manager.recover(store.get(agent.id)!);
        await manager.close();
        assert.equal(opens.mock.callCount(), 0);
        assert.deepEqual(
            store.pending(agent.id).map((row) => ({ ...row })),
            [{ event_id: "$event", body: "request", answer: "recorded answer" }],
        );
    });
}

void test("drain and downgrade inspect both provider files of DMs and room revisions", async (t) => {
    for (const where of ["dm", "room"] as const) {
        const folder = mkdtempSync(path.join(tmpdir(), "turn-provider-drain-"));
        t.after(() => rmSync(folder, { recursive: true, force: true }));
        const store = new AgentStore(path.join(folder, "agents.sqlite"));
        const agent = store.create("owner", "key", "Agent", "");
        store.close();
        const dir =
            where === "dm" ? path.join(folder, agent.id) : path.join(folder, agent.id, "rooms", "a".repeat(64), "1");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const file = path.join(dir, "pi-anthropic.sqlite");
        await piReceipt(file, "$event", "request", "answer");
        const pi = new DatabaseSync(file);
        pi.exec("UPDATE tasks SET status='running'");
        pi.close();
        await assert.rejects(downgradeTurns(folder), /pi_execution_quarantined/);
        await assert.rejects(downgradeTurns(folder, true), /pi_execution_quarantined/);
    }
});

void test("status reads a room turn's receipt from its revision's recorded file, before and after a restart", async (t) => {
    const folder = mkdtempSync(path.join(tmpdir(), "turn-room-provider-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    let store = new AgentStore(path.join(folder, "agents.sqlite"));
    const agent = store.create("owner", "key", "Agent", "");
    store.database
        .prepare("INSERT INTO room_grants (agent_id,room_id,revision,state,audience_json) VALUES (?,?,?,?,?)")
        .run(agent.id, "!room:test", 1, "active", "[]");
    const grant = store.grant(agent.id, "!room:test")!;
    for (const event of ["$recorded", "$lost"]) store.admitRoom(grant, event, "@sender:test", `body ${event}`);
    for (const turn of store.roomTurns(grant)) assert.ok(store.beginRoomExecution(turn, "pi-anthropic.sqlite"));
    store.close();
    const dir = roomRevisionFolder(path.join(folder, agent.id, "rooms"), "!room:test", 1);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const prompt = roomTurnPrompt({ sender: "@sender:test", body: "body $recorded" });
    await piReceipt(path.join(dir, "pi-anthropic.sqlite"), "$recorded", prompt, "room answer");
    // A Codex file in the same revision has no receipt for it.
    await piReceipt(path.join(dir, "pi.sqlite"), "$other", "unrelated", "other answer");
    t.mock.property(process, "env", { ...process.env, PI_PROVIDER: "openai-codex" });
    const counts = () => recoveryCounts(folder).map((r) => ({ ...r }));
    assert.deepEqual(counts(), [
        { scope: "room", classification: "execution_unconfirmed", total: 1 },
        { scope: "room", classification: "result_recorded", total: 1 },
    ]);
    assert.deepEqual(await cliStatus(folder), counts());
    // Reopening marks interrupted room turns execution_lost; the recorded receipt still counts as a result.
    store = new AgentStore(path.join(folder, "agents.sqlite"));
    store.close();
    assert.deepEqual(counts(), [
        { scope: "room", classification: "execution_lost", total: 1 },
        { scope: "room", classification: "result_recorded", total: 1 },
    ]);
});
