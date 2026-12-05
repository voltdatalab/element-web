/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { AgentManager } from "./matrix.ts";
import { conversationFile, createInstallationModels, finalPiAnswer, guardRoomModels, PiConversation } from "./pi.ts";
import { roomTurnPrompt } from "./roomTurnFiles.ts";
import { RoomSharing } from "./RoomSharing.ts";
import { SoulDispatchPrototype } from "./soulDispatchPrototype.ts";
import { AgentStore } from "./store.ts";

const modelId = "claude-sonnet-4-6";
const ctx = BACKGROUND_CONTEXT;
const marker = "<agent-instructions>";
const messageUnavailable = "não consegui carregar as instruções deste agente; tente de novo";

function packet(event: string, data: object = {}): string {
    return `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
}

function start(id: string): string {
    return packet("message_start", {
        message: { id, type: "message", role: "assistant", model: modelId, content: [], usage: { input_tokens: 3 } },
    });
}

function finish(stop_reason: string): string {
    return packet("message_delta", { delta: { stop_reason }, usage: { output_tokens: 2 } }) + packet("message_stop");
}

function sse(body: string): Response {
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function textResponse(id: string, text = "answer"): Response {
    return sse(
        start(id) +
            packet("content_block_start", { index: 0, content_block: { type: "text", text } }) +
            packet("content_block_stop", { index: 0 }) +
            finish("end_turn"),
    );
}

function toolResponse(id: string, callId: string): Response {
    return sse(
        start(id) +
            packet("content_block_start", {
                index: 0,
                content_block: { type: "tool_use", name: "propor_soul", id: callId, input: {} },
            }) +
            packet("content_block_delta", {
                index: 0,
                delta: { type: "input_json_delta", partial_json: '{"soul":"fixture proposal"}' },
            }) +
            packet("content_block_stop", { index: 0 }) +
            finish("tool_use"),
    );
}

function fixture(t: TestContext) {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-soul-prototype-"));
    const file = path.join(dir, "pi.sqlite");
    const closes: (() => Promise<void> | void)[] = [];
    t.after(async () => {
        try {
            for (const close of closes.reverse()) await close();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
    const requests: { system: string; body: Record<string, unknown> }[] = [];
    let respond = (index: number): Response => textResponse(`response-${index}`);
    t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
        assert.equal(new URL(url instanceof Request ? url.url : url).origin, "http://soul-fixture.invalid");
        assert.equal(typeof init?.body, "string");
        const body = JSON.parse(init!.body as string);
        requests.push({ system: JSON.stringify(body.system), body });
        return respond(requests.length);
    });
    const installation = () =>
        createInstallationModels({
            PI_PROVIDER: "anthropic",
            PI_ANTHROPIC_AUTH: "proxy",
            ANTHROPIC_PROXY_URL: "http://soul-fixture.invalid",
            ANTHROPIC_PROXY_KEY: "fixture-placeholder-with-no-access",
        });
    async function open(
        options: {
            prototype?: SoulDispatchPrototype;
            auth?: () => Promise<void>;
            child?: number;
            models?: ReturnType<typeof installation>;
            file?: string;
        } = {},
    ) {
        return PiConversation.open(
            options.file ?? file,
            "Legacy Ada",
            "Legacy description",
            modelId,
            undefined,
            options.auth,
            () => options.models ?? installation(),
            undefined,
            undefined,
            options.child,
            options.prototype,
        );
    }
    function query(sql: string) {
        using db = new DatabaseSync(file, { readOnly: true });
        return db.prepare(sql).all();
    }
    return {
        dir,
        file,
        closes,
        requests,
        installation,
        open,
        query,
        respondWith: (f: typeof respond) => {
            respond = f;
        },
    };
}

void test("SOUL is assembled on each generation, stays out of Pi SQLite, and is excluded from children", async (t) => {
    const f = fixture(t);
    let reads = 0;
    const soul = new SoulDispatchPrototype(() => ({
        version: ++reads,
        name: "New Ada",
        soul: `fixture-soul-${reads}`,
    }));
    const dm = await f.open({ prototype: soul });
    f.closes.push(() => dm.close());
    await dm.reply("$first", "hello");
    await dm.reply("$second", "again");
    const child = await f.open({ file: path.join(f.dir, "child.sqlite"), prototype: soul, child: 2 });
    f.closes.push(() => child.close());
    assert.equal(await child.reply("$child", "a child task"), "answer");
    assert.match(f.requests[0].system, /Legacy description.*<agent-instructions>.*New Ada.*fixture-soul-1/u);
    assert.match(f.requests[1].system, /fixture-soul-2/u);
    assert.doesNotMatch(JSON.stringify(f.requests[1].body), /fixture-soul-1/u);
    assert.doesNotMatch(JSON.stringify(f.requests[2].body), /agent-instructions|New Ada|fixture-soul/u);
    assert.equal(reads, 2);
    assert.deepEqual(
        soul.dispatches.map(({ eventId, version }) => [eventId, version]),
        [
            ["$first", 1],
            ["$second", 2],
        ],
    );

    await dm["harness"].waitForIdle(ctx);
    for (const suffix of ["", "-wal"]) {
        const bytes = readFileSync(f.file + suffix);
        assert.ok(!bytes.includes(Buffer.from("fixture-soul-")));
        assert.ok(!bytes.includes(Buffer.from(marker)));
    }
    t.diagnostic("dispatches: DM v1, DM v2, child unwrapped; SQLite and WAL contain no SOUL marker/text");
});

for (const mode of ["manual", "threshold", "background"] as const) {
    void test(`real Pi 1.5.2 ${mode} compaction bypasses the SOUL loader and follows completeSimple -> streamSimple`, async (t) => {
        const f = fixture(t);
        f.respondWith((index) =>
            textResponse(
                `response-${index}`,
                f.requests.at(-1)?.system.includes("You are a context summarization assistant")
                    ? "fixture summary persisted"
                    : "answer",
            ),
        );
        for (const pkg of ["pi-ai", "pi-durable"]) {
            const entry = fileURLToPath(import.meta.resolve(`@earendil-works/${pkg}`));
            assert.equal(
                JSON.parse(readFileSync(path.join(path.dirname(entry), "../package.json"), "utf8")).version,
                "1.5.2",
            );
        }

        let reads = 0;
        let lock = false;
        const soul = new SoulDispatchPrototype(() => {
            ++reads;
            if (lock) throw new Error("fixture unavailable");
            return { version: 7, name: "Ada", soul: "compaction-excluded" };
        });
        const installation = f.installation();
        const calls: string[] = [];
        const complete = installation.models.completeSimple.bind(installation.models);
        installation.models.completeSimple = (...args) => {
            calls.push("completeSimple");
            return complete(...args);
        };
        const stream = installation.models.streamSimple.bind(installation.models);
        installation.models.streamSimple = (...args) => {
            calls.push("streamSimple");
            return stream(...args);
        };
        const conversation = await f.open({ prototype: soul, models: installation });
        f.closes.push(() => conversation.close());
        for (let i = 0; i < 3; i++) await conversation.reply(`$history-${i}`, "Long history. ".repeat(250));
        assert.deepEqual(calls.splice(0), ["streamSimple", "streamSimple", "streamSimple"]);
        const root = await conversation["harness"].root(ctx);
        await root.configure(
            {
                compaction: {
                    enabled: true,
                    keepRecentTokens: 30,
                    ...(mode !== "manual" && {
                        reserveTokens:
                            installation.models.getModel("anthropic", modelId)!.contextWindow -
                            (mode === "threshold" ? 100 : 10_000),
                        backgroundTokens: mode === "background" ? 9_900 : 0,
                    }),
                },
            },
            ctx,
        );
        lock = mode !== "background";
        if (mode === "manual") {
            const task = await root.compact(undefined, ctx);
            const settled = await conversation["harness"].waitForTask(task, ctx);
            assert.equal(settled.state.outcome.status, "completed");
        } else if (mode === "background") {
            assert.equal(await conversation.reply("$auto", "Summarize this. ".repeat(250)), "answer");
        } else {
            // Blocking compaction succeeds even though the next generation cannot build the block.
            await assert.rejects(conversation.reply("$auto", "Summarize this. ".repeat(250)), {
                message: "instructions_unavailable",
            });
        }
        await conversation["harness"].waitForIdle(ctx);
        assert.equal(f.requests.length, mode === "background" ? 5 : 4);
        const summary = f.requests
            .slice(3)
            .filter(({ system }) => system.includes("You are a context summarization assistant"));
        assert.equal(summary.length, 1);
        assert.doesNotMatch(JSON.stringify(summary[0].body), /agent-instructions|compaction-excluded/u);
        if (mode === "background") {
            const generation = f.requests.slice(3).find((request) => request !== summary[0]);
            assert.match(generation!.system, /compaction-excluded/u);
        }
        const expectedCalls = ["completeSimple", "streamSimple"];
        if (mode === "background") expectedCalls.push("streamSimple");
        assert.deepEqual(mode === "background" ? calls.toSorted() : calls, expectedCalls);
        assert.equal(reads, mode === "manual" ? 3 : 4);
        assert.deepEqual(
            f
                .query(
                    `SELECT json_extract(record,'$.input.reason') AS kind, json_extract(record,'$.state.outcome.status') AS outcome FROM tasks WHERE kind='"pi.compaction"'`,
                )
                .map(({ kind, outcome }) => [kind, outcome]),
            [[mode === "background" ? "threshold" : mode, "completed"]],
        );
        const summaries = f.query(`SELECT json_extract(record,'$.model[0].content[0].text') AS text
            FROM entries WHERE json_extract(record,'$.kind')='pi.compaction'`);
        assert.equal(summaries.length, 1);
        assert.match(String(summaries[0].text), /fixture summary persisted/u);
        assert.equal(soul.dispatches.length, mode === "background" ? 4 : 3);
        t.diagnostic(
            `real ${mode} task settled; one summary request without SOUL; loader attempts ${reads - 3} after seeding`,
        );
    });
}

void test("an ordinary dispatch with the real summarizer system text still loads SOUL", async (t) => {
    const f = fixture(t);
    const { models, provider } = f.installation();
    // Capture the exact system message through a real manual compaction, then reuse it in a direct dispatch.
    let captured: Parameters<typeof models.streamSimple>[1] | undefined;
    const stream = models.streamSimple.bind(models);
    models.streamSimple = (model, context, options) => {
        if (
            context.messages.some(
                (message) =>
                    message.role === "system" &&
                    typeof message.content === "string" &&
                    message.content.startsWith("You are a context summarization assistant"),
            )
        )
            captured = context;
        return stream(model, context, options);
    };
    const soul = new SoulDispatchPrototype(() => ({ version: 6, name: "Ada", soul: "ordinary generation" }));
    const conversation = await f.open({ prototype: soul, models: { models, provider } });
    f.closes.push(() => conversation.close());
    for (let i = 0; i < 3; i++) await conversation.reply(`$lookalike-${i}`, "Long history. ".repeat(250));
    const harness = conversation["harness"];
    const root = await harness.root(ctx);
    await root.configure({ compaction: { keepRecentTokens: 30 } }, ctx);
    const task = await root.compact(undefined, ctx);
    assert.equal((await harness.waitForTask(task, ctx)).state.outcome.status, "completed");
    assert.ok(captured);
    assert.doesNotMatch(f.requests.at(-1)!.system, /ordinary generation/u);
    await models.streamSimple(models.getModel(provider, modelId)!, captured).result();
    assert.match(f.requests.at(-1)!.system, /ordinary generation/u);
});

void test("deferred Pi poll uses streamDeferred and never reloads the instructions", async (t) => {
    const f = fixture(t);
    const faux = fauxProvider({
        provider: "anthropic",
        models: [{ id: modelId }],
        deferred: { pendingFetches: 1, pollAfterMs: 1 },
    });
    const models = createModels();
    const baseline = faux.provider.fetchDeferred!;
    let reads = 0;
    let polls = 0;
    models.setProvider({
        ...faux.provider,
        fetchDeferred: (model, handle, options) => {
            assert.ok(options?.onPayload);
            ++polls;
            return baseline(model, handle, options);
        },
    });
    faux.setResponses([fauxAssistantMessage("deferred answer", { responseId: "deferred-answer" })]);
    const soul = new SoulDispatchPrototype(() => {
        assert.equal(++reads, 1);
        return { version: 7, name: "Ada", soul: "fixture-deferred" };
    });
    let guardChecks = 0;
    guardRoomModels(models, async () => {
        guardChecks++;
    });
    soul.install(models);
    const harness = await Harness.open(
        await openNodeSqliteStorage(f.file),
        {
            models,
            registry: createRegistry(),
            settings: { stream: { deferred: true } },
        },
        ctx,
    );
    const conversation = new PiConversation(harness, undefined, undefined, undefined, soul);
    f.closes.push(() => conversation.close());
    await harness.root(ctx, { agent: { model: { provider: "anthropic", modelId } } });
    assert.equal(await conversation.reply("$deferred", "request"), "deferred answer");
    assert.equal(reads, 1);
    assert.equal(soul.dispatches.length, 1);
    assert.equal(faux.state.callCount, 1);
    assert.equal(polls, 2);
    assert.ok(guardChecks >= 3);
    assert.equal(soul.versionForResponse("deferred-answer"), 7);
    assert.equal(soul.dispatches[0].result, "ok");
    t.diagnostic("1 generation, 2 real Pi scheduler polls via the Pi faux provider, 1 SOUL load");
});

for (const wrapped of [false, true]) {
    void test(`owner DM and room dispatch guard, wrapper ${wrapped ? "installed" : "absent"}`, async (t) => {
        const f = fixture(t);
        const sequence: string[] = [];
        f.respondWith((index) => {
            sequence.push("fetch");
            return textResponse(`guard-${index}`);
        });
        const soul = wrapped
            ? new SoulDispatchPrototype(() => {
                  sequence.push("load");
                  return { version: 9, name: "Ada", soul: "guard fixture" };
              })
            : undefined;
        const dm = await f.open({ prototype: soul });
        f.closes.push(() => dm.close());
        assert.equal(await dm.reply("$dm", "private"), "answer");
        assert.deepEqual(sequence.splice(0), wrapped ? ["load", "fetch"] : ["fetch"]);

        let phase: "headers" | "payload" | undefined;
        let denied: typeof phase;
        const authorize = async () => {
            sequence.push(phase ? `authorize-${phase}` : "authorize");
            if (denied && denied === phase) throw new Error("room_revoked");
        };
        const installation = f.installation();
        const stream = installation.models.streamSimple.bind(installation.models);
        installation.models.streamSimple = (model, context, options) =>
            stream(model, context, {
                ...options,
                transformHeaders: async (headers) => {
                    phase = "headers";
                    sequence.push(phase);
                    return (await options?.transformHeaders?.(headers)) ?? headers;
                },
                onPayload: async (payload, requestModel) => {
                    phase = "payload";
                    sequence.push(phase);
                    return options?.onPayload?.(payload, requestModel);
                },
            });
        const roomSoul = wrapped
            ? new SoulDispatchPrototype(() => {
                  sequence.push("load");
                  return { version: 9, name: "Ada", soul: "guard fixture" };
              })
            : undefined;
        const room = await f.open({
            prototype: roomSoul,
            file: path.join(f.dir, "room.sqlite"),
            auth: authorize,
            models: installation,
        });
        f.closes.push(() => room.close());
        sequence.length = 0;
        assert.equal(await room.reply("$room", "public"), "answer");
        const beforeDispatch = wrapped ? ["authorize", "authorize", "load"] : ["authorize", "authorize"];
        const roomOrder = [...beforeDispatch, "headers", "authorize-headers", "payload", "authorize-payload", "fetch"];
        assert.deepEqual(sequence.splice(0), roomOrder);
        for (const boundary of ["headers", "payload"] as const) {
            phase = undefined;
            denied = boundary;
            await assert.rejects(room.reply(`$revoked-${boundary}`, "no network"), { message: "model_turn_failed" });
            assert.deepEqual(sequence.splice(0), roomOrder.slice(0, roomOrder.indexOf(`authorize-${boundary}`) + 1));
        }

        assert.equal(f.requests.length, 2);
        assert.equal(f.requests[1].system.includes(marker), wrapped);
        if (wrapped) assert.equal(roomSoul?.dispatches.length, 1);
        t.diagnostic(`room order ${roomOrder.join(" -> ")}; revocation at final check prevents all provider I/O`);
    });
}

for (const restart of [false, true]) {
    void test(`local assembly failure ${restart ? "recovers the reply after a queue write interruption" : "wins over unavailable credentials"}`, async (t) => {
        const f = fixture(t);
        const filename = path.join(f.dir, "agents.sqlite");
        let store = new AgentStore(filename);
        const owner = "@owner:test";
        const dm = "!dm:test";
        const room = "!room:test";
        const { id } = store.create(owner, "key", "Ada", "description");
        store.room(id, dm);
        store.token(id, "fixture");
        const agent = store.get(id)!;
        const dmFile = conversationFile(path.join(f.dir, id));
        mkdirSync(path.dirname(dmFile), { recursive: true });
        const botId = `@clawdia_${id.replaceAll("-", "")}:test`;
        const sent: { room: string; body: string }[] = [];
        const members = [owner, botId].sort();
        const bot = Object.assign(new EventEmitter(), {
            start: async () => {},
            stop: () => {},
            getJoinedRoomMembers: async () => members,
            getRoomState: async () => [
                { type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } },
                { type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
                ...members.map((user) => ({ type: "m.room.member", state_key: user, content: { membership: "join" } })),
            ],
            crypto: {
                encryptRoomEvent: async (room: string, _type: string, body: { body: string }) => ({
                    room,
                    body: body.body,
                }),
            },
            doRequest: async (
                _method: string,
                _endpoint: string,
                _query: unknown,
                body: { room: string; body: string },
            ) => {
                sent.push(body);
            },
        });
        const client = bot as unknown as AgentMatrixClient;
        class Manager extends AgentManager {
            protected override createClient(): AgentMatrixClient {
                return client;
            }
        }
        let builds = 0;
        let credentialResolutions = 0;
        const fail = () => {
            builds++;
            throw new Error("private fixture source detail");
        };
        const config = {
            serverName: "test",
            stateDir: f.dir,
            model: modelId,
            homeserver: "http://matrix.invalid",
            adminToken: "",
        };
        let manager = new Manager(config, store);
        f.closes.push(async () => {
            await manager.close();
            store.close();
        });
        async function open(file: string, auth?: () => Promise<void>) {
            const installation = f.installation();
            const conversation = await f.open({
                file,
                auth,
                models: installation,
                prototype: new SoulDispatchPrototype(fail),
            });
            t.mock.method(installation.models, "getAuth", () => {
                credentialResolutions++;
                throw new Error("fixture credential unavailable");
            });
            return conversation;
        }
        manager["openConversation"].set(id, () => open(dmFile));
        let roomFile = "";
        let sharing = new RoomSharing(agent, client, store, config, (file, auth) => {
            roomFile = file;
            return open(file, auth);
        });
        manager["sharing"].set(id, sharing);
        store.roomControl(id, "$share", room, "share");
        const checking = store.grant(id, room)!;
        store.roomAlreadyJoined(checking);
        store.roomSync(checking, "sync");
        assert.ok(store.activateRoom(checking, members));
        const grant = store.grant(id, room)!;
        store.controlReply(id, "$share", "fixture");
        assert.ok(store.beginControlDelivery(id, "$share"));
        store.controlDelivered(id, "$share");

        let cuts = 0;
        if (restart) {
            const cut = () => {
                cuts++;
                throw new Error("cut before writing the service reply");
            };
            t.mock.method(store, "answer", cut);
            t.mock.method(store, "roomAnswer", cut);
        }
        store.admit(agent, "$fail-dm", "hi");
        store.admitRoom(grant, "$fail-room", owner, "hi");
        await manager.drain(agent, client);
        await sharing.tick();
        const receipts = [
            { file: dmFile, event: "$fail-dm", prompt: "hi" },
            { file: roomFile, event: "$fail-room", prompt: roomTurnPrompt({ sender: owner, body: "hi" }) },
        ];
        for (const { file, event, prompt } of receipts) {
            using db = new DatabaseSync(file, { readOnly: true });
            const rows = db.prepare("SELECT record FROM submissions").all();
            assert.equal(rows.length, 1);
            const record = JSON.parse(String(rows[0].record));
            assert.equal(record.status, "unanswered");
            assert.equal(record.detail, "instructions_unavailable");
            assert.equal(finalPiAnswer(file, event, prompt), messageUnavailable);
            assert.equal(finalPiAnswer(file, event, "other prompt"), undefined);
            assert.equal(finalPiAnswer(file, "$other-event", prompt), undefined);
            assert.doesNotMatch(
                JSON.stringify(rows),
                /private fixture source detail|model_turn_failed|execution_lost/u,
            );
        }
        if (restart) {
            assert.equal(cuts, 2);
            assert.deepEqual(sent, []);
            assert.equal(store.database.prepare("SELECT delivered FROM messages").get()?.delivered, -2);
            assert.equal(store.database.prepare("SELECT state FROM room_turns").get()?.state, "executing");
            await manager.close();
            store.close();
            store = new AgentStore(filename);
            manager = new Manager(config, store);
            assert.equal(store.roomTurns(grant, "execution_lost").length, 1);
            const openPi = t.mock.method(PiConversation, "open", () => {
                throw new Error("recovery must not open Pi");
            });
            await manager.recover(store.get(id)!);
            sharing = manager["sharing"].get(id)!;
            await manager.drain(agent, client);
            await sharing.tick();
            assert.equal(openPi.mock.callCount(), 0);
        }

        const delivered = [
            { room: dm, body: messageUnavailable },
            { room, body: messageUnavailable },
        ];
        assert.deepEqual(sent, delivered);
        store.admit(agent, "$fail-dm", "hi");
        store.admitRoom(grant, "$fail-room", owner, "hi");
        await manager.drain(agent, client);
        await sharing.tick();
        assert.deepEqual(sent, delivered);
        assert.equal(builds, 2);
        assert.equal(credentialResolutions, 0);
        assert.equal(f.requests.length, 0);
        assert.equal(store.database.prepare("SELECT delivered FROM messages").get()?.delivered, 1);
        assert.equal(store.database.prepare("SELECT state FROM room_turns").get()?.state, "delivered");
        assert.deepEqual(store.roomTurns(grant, "execution_lost"), []);
        t.diagnostic(
            `DM + room: 2 assembly attempts, 0 credential resolutions, 0 provider requests, 2 notices; restart=${restart}`,
        );
    });
}

void test("a tool joins the injected version to its actual Pi assistant entry across two rounds", async (t) => {
    const f = fixture(t);
    let version = 10;
    const soul = new SoulDispatchPrototype(() => ({ version, name: "Ada", soul: `dispatch-v${version}` }));
    f.respondWith((index) => {
        version++;
        return index < 3 ? toolResponse(`tool-response-${index}`, `call_${index}`) : textResponse("final-response");
    });
    const seen: { assistant: number; version: number | undefined }[] = [];
    const registry = createRegistry();
    registry.install(
        defineExtension({
            name: "soul-prototype-fixture",
            tools: [
                defineTool({
                    name: "propor_soul",
                    description: "Return the dispatch version for a lab proposal.",
                    parameters: { type: "object", properties: { soul: { type: "string" } }, required: ["soul"] },
                    replay: "unsafe",
                    execute: async (_args, api) => {
                        using db = new DatabaseSync(f.file, { readOnly: true });
                        const entry = db
                            .prepare(`
                    SELECT e.id, json_extract(e.record,'$.model[0].responseId') AS response
                    FROM tasks t JOIN entries e ON e.id=json_extract(t.record,'$.input.assistant')
                    AND e.conversation_id=t.conversation_id
                    WHERE t.kind='"pi.tool"' AND t.id=? AND json_extract(t.record,'$.input.callId')=?
                `)
                            .get(api.taskId, api.callId);
                        assert.ok(entry);
                        assert.equal(typeof entry.id, "number");
                        assert.equal(typeof entry.response, "string");
                        const base = soul.versionForResponse(String(entry.response));
                        seen.push({ assistant: Number(entry.id), version: base });
                        return { output: [{ type: "text", text: `Fixture proposal at v${base}` }] };
                    },
                }),
            ],
        }),
    );
    const { models, provider } = f.installation();
    soul.install(models);
    const harness = await Harness.open(await openNodeSqliteStorage(f.file), { models, registry }, ctx);
    const conversation = new PiConversation(harness, undefined, undefined, undefined, soul);
    f.closes.push(() => conversation.close());
    await harness.root(ctx, { agent: { model: { provider, modelId }, maxTurns: 4 } });
    assert.equal(await conversation.reply("$tools", "use the fixture twice"), "answer");
    assert.deepEqual(
        seen.map((item) => item.version),
        [10, 11],
    );
    assert.ok(seen[0].assistant < seen[1].assistant);
    assert.deepEqual(
        soul.dispatches.map(({ eventId, version, result }) => [eventId, version, result]),
        [
            ["$tools", 10, "ok"],
            ["$tools", 11, "ok"],
            ["$tools", 12, "ok"],
        ],
    );
    for (const [i, request] of f.requests.entries()) assert.ok(request.system.includes(`dispatch-v${10 + i}`));
    assert.equal(soul.versionForResponse("final-response"), 12);
    assert.equal(soul.versionForResponse("tool-response-1"), 10);
    assert.equal(soul.versionForResponse("tool-response-2"), 11);
    assert.equal(soul.versionForResponse(undefined), undefined);
    f.respondWith(() => textResponse("tool-response-1"));
    assert.equal(await conversation.reply("$duplicate", "fixture with a repeated response ID"), "answer");
    assert.equal(soul.versionForResponse("tool-response-1"), undefined);
    t.diagnostic(
        `Pi assistant entries ${seen.map((item) => `${item.assistant}:v${item.version}`).join(", ")}; final dispatch v12`,
    );
});

void test("a provider error with the same code cannot create a recoverable local notice", async (t) => {
    const f = fixture(t);
    f.respondWith(() =>
        sse(
            start("provider-error") +
                packet("message_delta", {
                    delta: { stop_reason: "refusal", stop_details: { explanation: "instructions_unavailable" } },
                }) +
                packet("message_stop"),
        ),
    );
    const soul = new SoulDispatchPrototype(() => ({ version: 1, name: "Ada", soul: "fixture" }));
    const conversation = await f.open({ prototype: soul });
    f.closes.push(() => conversation.close());
    await assert.rejects(conversation.reply("$provider-error", "hi"), { message: "model_turn_failed" });
    const [{ record }] = f.query("SELECT record FROM submissions");
    assert.equal(JSON.parse(String(record)).detail, "instructions_unavailable");
    assert.equal(finalPiAnswer(f.file, "$provider-error", "hi"), undefined);
    assert.equal(f.requests.length, 1);
});

void test("Anthropic transport fixtures classify refusals, billing, broken streams, network, 5xx and success", async (t) => {
    const f = fixture(t);
    const { models, provider } = f.installation();
    let version = 0;
    const soul = new SoulDispatchPrototype(() => ({ version: ++version, name: "Ada", soul: "fixture" }));
    soul.install(models);
    const model = models.getModel(provider, modelId)!;
    const errorHttp = (status: number, message: string) =>
        Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status });
    const cases: [string, string, () => Response][] = [
        ["HTTP 403", "refused_http", () => errorHttp(403, "fixture refusal")],
        [
            "SSE error event",
            "refused_stream",
            () =>
                sse(
                    start("sse-error") +
                        packet("error", { error: { type: "invalid_request_error", message: "fixture refusal" } }),
                ),
        ],
        ["SSE stop_reason", "refused_stream", () => sse(start("sse-refusal") + finish("refusal"))],
        [
            "proxy 400 with extra usage",
            "extra_usage",
            () => errorHttp(400, "Extra usage is not enabled for this account"),
        ],
        ["HTTP 503", "transport", () => errorHttp(503, "Extra usage upstream unavailable")],
        [
            "network failure",
            "transport",
            () => {
                throw new TypeError("fixture connection reset");
            },
        ],
        [
            "SSE explicit refusal with the same text as a broken stream",
            "refused_stream",
            () =>
                sse(
                    start("ambiguous") +
                        packet("message_delta", {
                            delta: {
                                stop_reason: "refusal",
                                stop_details: { explanation: "Anthropic stream ended before message_stop" },
                            },
                        }) +
                        packet("message_stop"),
                ),
        ],
        ["SSE ended before message_stop", "transport", () => sse(start("broken"))],
        [
            "SSE overload mentioning extra usage",
            "transport",
            () =>
                sse(
                    start("overload-usage") +
                        packet("error", {
                            error: { type: "overloaded_error", message: "Overload: extra usage is irrelevant" },
                        }),
                ),
        ],
        [
            "SSE overload",
            "transport",
            () =>
                sse(start("overload") + packet("error", { error: { type: "overloaded_error", message: "Overload" } })),
        ],
        [
            "SSE refusal before an interrupted stream",
            "transport",
            () => sse(start("refusal-cut") + packet("message_delta", { delta: { stop_reason: "refusal" } })),
        ],
        [
            "HTTP 403 with unstructured extra usage text",
            "refused_http",
            () => new Response("extra usage", { status: 403 }),
        ],
        ["SSE success", "ok", () => textResponse("ok")],
    ];
    const normalized = new Map<string, string | undefined>();
    for (const [label, expected, response] of cases) {
        f.respondWith(response);
        const output = await models
            .streamSimple(
                model,
                {
                    messages: [{ role: "user", content: "test", timestamp: 0 }],
                },
                { maxRetries: 0 },
            )
            .result();
        assert.equal(output.stopReason, expected === "ok" ? "stop" : "error", label);
        normalized.set(label, output.errorMessage);
        assert.equal(soul.dispatches.at(-1)?.result, expected, label);
        assert.equal(soul.dispatches.at(-1)?.version, version, label);
        t.diagnostic(`${label} -> ${output.stopReason} -> ${expected} at v${version}`);
    }
    assert.equal(version, cases.length);
    assert.equal(normalized.get("SSE ended before message_stop"), "Anthropic stream ended before message_stop");
    assert.equal(
        normalized.get("SSE explicit refusal with the same text as a broken stream"),
        normalized.get("SSE ended before message_stop"),
    );
});
