/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
import type { MatrixClient } from "matrix-bot-sdk";
import { AgentManager } from "./matrix.ts";
import { createInstallationModels, finalPiAnswer, guardRoomModels, PiConversation } from "./pi.ts";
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

function textResponse(id: string): Response {
    return sse(
        start(id) +
            packet("content_block_start", { index: 0, content_block: { type: "text", text: "answer" } }) +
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
        if (mode === "background") {
            assert.deepEqual(calls.toSorted(), ["completeSimple", "streamSimple", "streamSimple"]);
        } else {
            assert.deepEqual(
                calls,
                mode === "manual"
                    ? ["completeSimple", "streamSimple"]
                    : ["completeSimple", "streamSimple", "streamSimple"],
            );
        }
        assert.equal(reads, mode === "manual" ? 3 : 4);
        assert.deepEqual(
            f
                .query(`SELECT json_extract(record,'$.input.reason') AS kind FROM tasks WHERE kind='"pi.compaction"'`)
                .map(({ kind }) => kind),
            [mode === "background" ? "threshold" : mode],
        );
        assert.equal(soul.dispatches.length, mode === "background" ? 4 : 3);
        t.diagnostic(
            `real ${mode} task settled; one summary request without SOUL; loader attempts ${reads - 3} after seeding`,
        );
    });
}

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

        let denied = false;
        const authorize = async () => {
            sequence.push("authorize");
            if (denied && sequence.filter((at) => at === "authorize").length === 4)
                throw new Error("room_revoked_in_payload");
        };
        const roomSoul = wrapped
            ? new SoulDispatchPrototype(() => {
                  sequence.push("load");
                  return { version: 9, name: "Ada", soul: "guard fixture" };
              })
            : undefined;
        const room = await f.open({ prototype: roomSoul, file: path.join(f.dir, "room.sqlite"), auth: authorize });
        f.closes.push(() => room.close());
        sequence.length = 0;
        assert.equal(await room.reply("$room", "public"), "answer");
        const roomOrder = wrapped
            ? ["authorize", "authorize", "load", "authorize", "authorize", "fetch"]
            : ["authorize", "authorize", "authorize", "authorize", "fetch"];
        assert.deepEqual(sequence.splice(0), roomOrder);
        denied = true;
        await assert.rejects(room.reply("$revoked", "no network"), { message: "model_turn_failed" });
        assert.deepEqual(sequence, roomOrder.slice(0, -1));
        assert.equal(f.requests.length, 2);
        assert.equal(f.requests[1].system.includes(marker), wrapped);
        if (wrapped) assert.equal(roomSoul?.dispatches.length, 1);
        t.diagnostic(`room order ${roomOrder.join(" -> ")}; revocation at final check prevents all provider I/O`);
    });
}

void test("failed assembly settles both service queues, returns the fixed text, and sends zero model requests", async (t) => {
    const f = fixture(t);
    const store = new AgentStore(path.join(f.dir, "agents.sqlite"));
    f.closes.push(() => store.close());
    const owner = "@owner:test";
    const dm = "!dm:test";
    const room = "!room:test";
    const { id } = store.create(owner, "key", "Ada", "description");
    store.room(id, dm);
    const agent = store.get(id)!;
    const botId = `@clawdia_${id.replaceAll("-", "")}:test`;
    const sent: string[] = [];
    const members = [owner, botId].sort();
    const bot = {
        getJoinedRoomMembers: async () => members,
        getRoomState: async () => [
            { type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } },
            { type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
            ...members.map((user) => ({ type: "m.room.member", state_key: user, content: { membership: "join" } })),
        ],
        crypto: { encryptRoomEvent: async (_room: string, _type: string, body: { body: string }) => body.body },
        doRequest: async (_method: string, _endpoint: string, _query: unknown, body: string) => {
            sent.push(body);
        },
    } as unknown as MatrixClient;
    let builds = 0;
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
    const manager = new AgentManager(config, store);
    f.closes.push(() => manager.close());
    manager["openConversation"].set(id, () => f.open({ prototype: new SoulDispatchPrototype(fail) }));

    let roomFile = "";
    const sharing = new RoomSharing(agent, bot, store, config, (file, auth) => {
        roomFile = file;
        return f.open({ file, auth, prototype: new SoulDispatchPrototype(fail) });
    });
    f.closes.push(() => sharing.close());
    store.roomControl(id, "$share", room, "share");
    const checking = store.grant(id, room)!;
    store.roomAlreadyJoined(checking);
    store.roomSync(checking, "sync");
    assert.ok(store.activateRoom(checking, members));
    const grant = store.grant(id, room)!;
    store.controlReply(id, "$share", "fixture");
    assert.ok(store.beginControlDelivery(id, "$share"));
    store.controlDelivered(id, "$share");

    store.admit(agent, "$fail-dm", "hi");
    store.admitRoom(grant, "$fail-room", owner, "hi");
    await manager.drain(agent, bot);
    await sharing.tick();
    assert.deepEqual(sent, [messageUnavailable, messageUnavailable]);

    // Redelivery of the original input does not turn an answered queue item back into executable work.
    store.admit(agent, "$fail-dm", "hi");
    store.admitRoom(grant, "$fail-room", owner, "hi");
    await manager.drain(agent, bot);
    await sharing.tick();
    assert.deepEqual(sent, [messageUnavailable, messageUnavailable]);
    assert.equal(builds, 2);
    assert.equal(f.requests.length, 0);
    assert.equal(store.database.prepare("SELECT delivered FROM messages").get()?.delivered, 1);
    assert.equal(store.database.prepare("SELECT state FROM room_turns").get()?.state, "delivered");
    assert.deepEqual(store.roomTurns(grant, "execution_lost"), []);

    for (const file of [f.file, roomFile]) {
        using db = new DatabaseSync(file, { readOnly: true });
        const rows = db.prepare("SELECT record FROM submissions").all();
        assert.equal(rows.length, 1);
        const record = JSON.parse(String(rows[0].record));
        assert.equal(record.status, "unanswered");
        assert.equal(record.detail, "instructions_unavailable");
        assert.equal(finalPiAnswer(file, record.requestId, "hi"), undefined);
        assert.doesNotMatch(JSON.stringify(rows), /private fixture source detail|model_turn_failed|execution_lost/u);
    }
    t.diagnostic(
        "DM + room: 2 terminal Pi submissions, 2 fixed notices, 2 assembly attempts, 0 provider requests after replay",
    );
});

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
    t.diagnostic(
        `Pi assistant entries ${seen.map((item) => `${item.assistant}:v${item.version}`).join(", ")}; final dispatch v12`,
    );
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
