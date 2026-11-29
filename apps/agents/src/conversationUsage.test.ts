/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { AgentStore } from "./store.ts";
import { ConversationUsage, usageCounts } from "./conversationUsage.ts";
import { downgradeTurns } from "./turnRecovery.ts";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { PiConversation, guardRoomModels } from "./pi.ts";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";

void test("Pi compaction uses the same metered dispatch; its tokens belong to the conversation", async (t) => {
    const folder = mkdtempSync(path.join(tmpdir(), "usage-"));
    const store = new AgentStore(path.join(folder, "agents.sqlite"));
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    const usage = new ConversationUsage(store.database, "private-agent");
    usage.observe(models, "faux");
    faux.setResponses([
        fauxAssistantMessage("answer"),
        async (_ctx, opts, _state, m) => {
            await opts?.onProviderStreamEvent?.(
                { type: "response.completed", response: { usage: { input_tokens: 12, output_tokens: 2 } } },
                m,
            );
            return fauxAssistantMessage("summary");
        },
    ]);
    const ctx = BACKGROUND_CONTEXT;
    const harness = await Harness.open(
        await openNodeSqliteStorage(path.join(folder, "pi.sqlite")),
        { models, registry: createRegistry() },
        ctx,
    );
    t.after(async () => {
        await harness.close(ctx);
        store.close();
        rmSync(folder, { recursive: true, force: true });
    });
    const root = await harness.root(ctx, {
        agent: { model: { provider: "faux", modelId: "faux-1" }, compaction: { keepRecentTokens: 1 } },
    });
    const pi = new PiConversation(harness, undefined, undefined, usage);
    assert.equal(await pi.reply("$synthetic", "synthetic input"), "answer");
    await root.compact(undefined, ctx);
    await harness.waitForIdle(ctx);
    const [row] = usageCounts(folder);
    assert.equal(faux.state.callCount, 2);
    assert.equal(row.model_calls, 2);
    assert.equal(row.input_tokens, 12);
    assert.equal(row.output_tokens, 2);
    assert.equal(row.input_unknown, 1);
    assert.equal(row.output_unknown, 1);
});

void test("invalid tool requests are not invocations; a tool that runs and fails is an invocation", async (t) => {
    const folder = mkdtempSync(path.join(tmpdir(), "usage-"));
    const store = new AgentStore(path.join(folder, "agents.sqlite"));
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    faux.setResponses([
        fauxAssistantMessage([fauxToolCall("write_file", {}), fauxToolCall("restart_machine", {})], {
            stopReason: "toolUse",
        }),
        fauxAssistantMessage("done"),
    ]);
    let calls = 0;
    const pi = await PiConversation.open(
        path.join(folder, "pi.sqlite"),
        "private-name",
        "",
        "faux-1",
        {
            prepare: async () => {},
            machine: {
                request: async () => {
                    calls++;
                    throw new Error("private-error");
                },
            } as unknown as FirecrackerMachine,
            record: () => {},
        },
        undefined,
        () => ({ models, provider: "faux" }),
        new ConversationUsage(store.database, "private-agent"),
    );
    t.after(async () => {
        await pi.close();
        store.close();
        rmSync(folder, { recursive: true, force: true });
    });
    assert.equal(await pi.reply("$synthetic", "synthetic input"), "done");
    const [row] = usageCounts(folder);
    assert.equal(calls, 1);
    assert.equal(row.tool_calls, 1);
    assert.equal(row.model_calls, 2);
    assert.equal(row.input_tokens, null);
    assert.equal(row.output_tokens, null);
});

void test("Responses adapter counts past the final room guard, even on transport errors", async (t) => {
    const folder = mkdtempSync(path.join(tmpdir(), "usage-"));
    const store = new AgentStore(path.join(folder, "agents.sqlite"));
    t.after(() => {
        store.close();
        rmSync(folder, { recursive: true, force: true });
    });
    const models = createModels();
    models.setProvider(openaiProvider());
    const model = models.getModels("openai")[0];
    const usage = new ConversationUsage(store.database, "agent", { room_id: "room", revision: 1 });
    usage.observe(models, "openai");
    usage.begin("event");
    let checks = 0;
    guardRoomModels(models, async () => {
        if (++checks === 2) throw new Error("revoked");
    });
    let fetches = 0;
    const request = () =>
        models.completeSimple(
            model,
            { messages: [] },
            {
                apiKey: "synthetic",
                maxRetries: 0,
                fetch: async () => {
                    if (++fetches === 1) return new Response("", { status: 400 });
                    const event = {
                        type: "response.completed",
                        response: { status: "completed", usage: { input_tokens: 0, output_tokens: 3 } },
                    };
                    return new Response(`data: ${JSON.stringify(event)}\n\n`, {
                        headers: { "content-type": "text/event-stream" },
                    });
                },
            },
        );
    assert.equal((await request()).stopReason, "error");
    assert.equal(fetches, 0);
    assert.deepEqual(usageCounts(folder), []);
    assert.equal((await request()).stopReason, "error");
    assert.equal((await request()).stopReason, "stop");
    const [row] = usageCounts(folder);
    assert.equal(row.model_calls, 2);
    assert.equal(row.model_errors, 1);
    assert.equal(row.input_tokens, 0);
    assert.equal(row.output_tokens, 3);
    assert.equal(row.input_unknown, 1);
});

for (const cut of ["INSERT", "UPDATE OF input_tokens", "UPDATE OF outcome"]) {
    void test(`guarded Responses adapter preserves success and original failure when usage ${cut} fails`, async (t) => {
        const store = new AgentStore(":memory:");
        t.after(() => store.close());
        store.database.exec(
            `CREATE TRIGGER break_usage BEFORE ${cut} ON usage_calls BEGIN SELECT RAISE(FAIL,'private diagnostic'); END`,
        );
        const warnings = t.mock.method(console, "error", () => {});
        const models = createModels();
        models.setProvider(openaiProvider());
        const model = models.getModels("openai")[0];
        const usage = new ConversationUsage(store.database, "agent");
        usage.observe(models, "openai");
        const agent = store.create("owner", "key", "A", "");
        store.admit(agent, "event", "prompt");
        assert.ok(store.beginExecution("event"));
        assert.equal(store.beginExecution("event"), false);
        usage.begin("event");
        let checks = 0,
            fetches = 0;
        guardRoomModels(models, async () => {
            if (++checks === 2) throw new Error("revoked");
        });
        const request = () =>
            models.completeSimple(
                model,
                { messages: [] },
                {
                    apiKey: "synthetic",
                    maxRetries: 0,
                    fetch: async () => {
                        if (++fetches === 2)
                            return new Response(JSON.stringify({ error: { message: "original provider failure" } }), {
                                status: 400,
                                headers: { "Content-Type": "application/json" },
                            });
                        const event = {
                            type: "response.completed",
                            response: { status: "completed", usage: { input_tokens: 3, output_tokens: 1 } },
                        };
                        const item = {
                            type: "response.output_item.done",
                            output_index: 0,
                            item: {
                                type: "message",
                                id: "item",
                                content: [{ type: "output_text", text: "original answer" }],
                            },
                        };
                        return new Response([item, event].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
                            headers: { "content-type": "text/event-stream" },
                        });
                    },
                },
            );
        assert.match((await request()).errorMessage ?? "", /revoked/);
        assert.equal(fetches, 0);
        const success = await request();
        assert.equal(success.stopReason, "stop");
        assert.equal(success.content.find((p) => p.type === "text")?.text, "original answer");
        assert.match((await request()).errorMessage ?? "", /original provider failure/);
        assert.equal(fetches, 2);
        assert.deepEqual(
            warnings.mock.calls.map((c) => c.arguments),
            [["Usage counts may be incomplete"]],
        );
    });
}

void test("reopened Pi attributes tools to the requesting generation, including after a metrics write failure", async (t) => {
    const folder = mkdtempSync(path.join(tmpdir(), "usage-"));
    const store = new AgentStore(path.join(folder, "agents.sqlite"));
    t.after(() => {
        store.close();
        rmSync(folder, { recursive: true, force: true });
    });
    const old = fauxProvider({ provider: "old", models: [{ id: "original" }] });
    const next = fauxProvider({ provider: "new", models: [{ id: "replacement" }] });
    let calls = 0;
    const workspace = {
        prepare: async () => {},
        machine: {
            request: async () => {
                calls++;
                if (calls === 3) throw new Error("original tool failure");
                return "tool succeeded";
            },
        } as unknown as FirecrackerMachine,
        record: () => {},
    };
    const open = (first: boolean) =>
        PiConversation.open(
            path.join(folder, "pi.sqlite"),
            "A",
            "",
            first ? "original" : "replacement",
            workspace,
            undefined,
            () => {
                const models = createModels();
                models.setProvider(old.provider);
                models.setProvider(next.provider);
                return { models, provider: first ? "old" : "new" };
            },
            new ConversationUsage(store.database, "agent"),
        );
    const fresh = await open(true);
    await fresh.close();
    const pi = await open(false);
    t.after(() => pi.close());
    const tool = () => fauxAssistantMessage(fauxToolCall("restart_machine", {}), { stopReason: "toolUse" });
    old.setResponses([
        tool(),
        fauxAssistantMessage("answer"),
        tool(),
        (ctx) => {
            const result = ctx.messages.findLast((m) => m.role === "toolResult");
            return fauxAssistantMessage(result?.role === "toolResult" && !result.isError ? "success" : "tool failed");
        },
        tool(),
        (ctx) => {
            const result = ctx.messages.findLast((m) => m.role === "toolResult");
            return fauxAssistantMessage(
                result?.role === "toolResult" &&
                    result.isError &&
                    JSON.stringify(result.content).includes("original tool failure")
                    ? "expected error"
                    : "wrong error",
            );
        },
    ]);
    assert.equal(await pi.reply("one", "prompt"), "answer");
    const rows = usageCounts(folder);
    assert.deepEqual(
        rows.map((r) => [r.provider, r.model, r.model_calls, r.tool_calls]),
        [["old", "original", 2, 1]],
    );
    store.database.exec(
        `CREATE TRIGGER break_tool BEFORE INSERT ON usage_calls WHEN NEW.kind='tool' BEGIN SELECT RAISE(FAIL,'private diagnostic'); END`,
    );
    const warnings = t.mock.method(console, "error", () => {});
    assert.equal(await pi.reply("two", "prompt"), "success");
    assert.equal(await pi.reply("three", "prompt"), "expected error");
    assert.equal(calls, 3);
    assert.equal(old.state.callCount, 6);
    assert.equal(next.state.callCount, 0);
    assert.deepEqual(
        warnings.mock.calls.map((c) => c.arguments),
        [["Usage counts may be incomplete"]],
    );
});

void test("partition by UTC dispatch day, Pi conversation, catalog provider and model", async (t) => {
    const folder = mkdtempSync(path.join(tmpdir(), "usage-"));
    const store = new AgentStore(path.join(folder, "agents.sqlite"));
    t.after(() => {
        store.close();
        rmSync(folder, { recursive: true, force: true });
    });
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-02-01T23:59:59Z") });
    const dm = new ConversationUsage(store.database, "agent");
    dm.begin("e");
    dm.tool("p", "m", 1);
    t.mock.timers.tick(1000);
    dm.tool("p", "m", 2);
    dm.tool("p", "n", 3);
    dm.tool("q", "m", 4);
    for (const revision of [1, 2]) {
        const room = new ConversationUsage(store.database, "agent", { room_id: "!x:private", revision });
        room.begin("e");
        room.tool("p", "m", 1);
    }
    const rows = usageCounts(folder);
    assert.deepEqual(
        rows.map((r) => [r.day, r.scope, r.provider, r.model, r.tool_calls]),
        [
            ["2026-02-01", "dm", "p", "m", 1],
            ["2026-02-02", "dm", "p", "m", 1],
            ["2026-02-02", "dm", "p", "n", 1],
            ["2026-02-02", "dm", "q", "m", 1],
            ["2026-02-02", "room", "p", "m", 1],
            ["2026-02-02", "room", "p", "m", 1],
        ],
    );
    assert.equal(new Set(rows.map((r) => r.conversation)).size, 3);
});

void test("counts CLI is read-only and the drained turnRecovery downgrade preserves its independent table", async (t) => {
    const folder = mkdtempSync(path.join(tmpdir(), "usage-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const file = path.join(folder, "agents.sqlite");
    const cli = (...args: string[]) =>
        spawnSync(
            process.execPath,
            ["--no-warnings", path.join(import.meta.dirname, "conversationUsage.ts"), ...args],
            { encoding: "utf8" },
        );
    assert.equal(cli("counts", folder).status, 1);
    assert.ok(!existsSync(file));
    const store = new AgentStore(file);
    const a = new ConversationUsage(store.database, "agent");
    a.begin("event");
    a.tool("openai-codex", "synthetic", 3);
    a.tool("openai-codex", "synthetic", 3);
    store.close();
    const before = readFileSync(file);
    const result = cli("counts", folder);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(JSON.parse(result.stdout)[0].tool_calls, 1);
    assert.equal(JSON.parse(result.stdout)[0].cost, "unavailable");
    assert.deepEqual(readFileSync(file), before);
    const invalid = cli("downgrade", folder);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.equal(invalid.stderr.trim(), "Usage counts unavailable");
    await downgradeTurns(folder);
    assert.equal(cli("counts", folder).stdout, result.stdout);
    new AgentStore(file).close();
    assert.equal(cli("counts", folder).stdout, result.stdout);
});
