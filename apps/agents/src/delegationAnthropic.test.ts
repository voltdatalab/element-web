/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { usageCounts } from "./conversationUsage.ts";
import { FactoryChildren } from "./FactoryChildren.ts";
import { loadFactory } from "./FactoryManifest.ts";
import { delegationId } from "./delegation.ts";
import type { Delegation } from "./delegationTypes.ts";
import { AgentManager } from "./matrix.ts";
import { assertTierModels, ModelTiersError, readModelTiers, tierModel } from "./modelTiers.ts";
import { childConversationFileName, createInstallationModels, PiConversation } from "./pi.ts";
import { AgentStore } from "./store.ts";
import { downgradeTurns, recoveryCounts } from "./turnRecovery.ts";

const PROXY_KEY = "element-agents-proxy-key-0123456789abcdef";
const PARENT_MODEL = "claude-opus-5-5";
const CHILD_MODEL = "claude-sonnet-5-5";
const ARGS = {
    role: "analista",
    station: "executar",
    objective: "SYNTHETIC_BRIEF",
    inputs: ["SYNTHETIC_INPUT"],
    evidence: "SYNTHETIC_EVIDENCE",
};

function proxyEnv(url: string): NodeJS.ProcessEnv {
    return {
        ...process.env,
        PI_PROVIDER: "anthropic",
        PI_ANTHROPIC_AUTH: "proxy",
        ANTHROPIC_PROXY_URL: url,
        ANTHROPIC_PROXY_KEY: PROXY_KEY,
    };
}

function sse(events: Record<string, unknown>[]): string {
    return events.map((data) => `event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

function message(content: Record<string, unknown>[], stop: string): string {
    type Event = Record<string, any>;
    const start = {
        type: "message_start",
        message: {
            id: "msg_fixture",
            type: "message",
            role: "assistant",
            model: "fixture",
            content: [],
            stop_reason: null,
            usage: { input_tokens: 11, output_tokens: 0 },
        },
    };
    const blocks: Event[] = content.flatMap((block, index): Event[] =>
        block.type === "tool_use"
            ? [
                  {
                      type: "content_block_start",
                      index,
                      content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
                  },
                  {
                      type: "content_block_delta",
                      index,
                      delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
                  },
                  { type: "content_block_stop", index },
              ]
            : [
                  { type: "content_block_start", index, content_block: { type: "text", text: "" } },
                  { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
                  { type: "content_block_stop", index },
              ],
    );
    return sse([
        start,
        ...blocks,
        { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 3 } },
        { type: "message_stop" },
    ]);
}

interface Seen {
    model: string;
    tools: string[];
    key: string | undefined;
}

/**
 * A stand-in for the Anthropic proxy: the parent first calls `delegate`, the child (no tools) answers, then the parent
 * answers after the tool result.
 */
async function fakeProxy(t: TestContext): Promise<{ url: string; seen: Seen[] }> {
    const seen: Seen[] = [];
    const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                model: string;
                tools?: { name: string }[];
                messages: { role: string; content: unknown }[];
            };
            const tools = (body.tools ?? []).map((tool) => tool.name);
            seen.push({ model: body.model, tools, key: request.headers["x-api-key"] as string | undefined });
            // Pi ends the list with its own (empty) system message: look at the last user turn.
            const last = JSON.stringify(body.messages.findLast((entry) => entry.role === "user")?.content ?? "");
            response.writeHead(200, { "content-type": "text/event-stream" });
            if (!tools.includes("delegate")) response.end(message([{ type: "text", text: "filho" }], "end_turn"));
            else if (last.includes("tool_result")) response.end(message([{ type: "text", text: "pai" }], "end_turn"));
            else
                response.end(
                    message([{ type: "tool_use", id: "toolu_fixture", name: "delegate", input: ARGS }], "tool_use"),
                );
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function matrixStub(owner: string, bot: string): { client: EventEmitter; sent: string[] } {
    const sent: string[] = [];
    const client = Object.assign(new EventEmitter(), {
        start: async () => {},
        stop: () => {},
        getJoinedRoomMembers: async () => [owner, bot],
        crypto: { encryptRoomEvent: async (_r: string, _t: string, body: unknown) => body },
        doRequest: async (_m: string, _p: string, _q: unknown, b: { body: string }) => {
            // The DM activity status (TurnStatus.test.ts) is not under test here.
            if (!b.body.startsWith("Trabalhando · ")) sent.push(b.body);
            return {};
        },
    });
    return { client, sent };
}

void test("delegation with Anthropic through the proxy: Opus parent, Sonnet child, own child file, factory-off", async (t) => {
    const { url, seen } = await fakeProxy(t);
    t.mock.property(process, "env", proxyEnv(url));
    const dir = mkdtempSync(path.join(tmpdir(), "anthropic-factory-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const created = store.create("@owner:test", "key", "Agent", "");
    store.token(created.id, "fixture");
    store.room(created.id, "!dm:test");
    const agent = store.get(created.id)!;
    const factory = await loadFactory(path.join(import.meta.dirname, "factories"), "principal");
    const { client, sent } = matrixStub(agent.owner, `@clawdia_${agent.id.replaceAll("-", "")}:test`);
    class Manager extends AgentManager {
        protected override machine() {
            return undefined;
        }
        protected override createClient(): AgentMatrixClient {
            return client as unknown as AgentMatrixClient;
        }
    }
    // When the child opens, keep a copy of the state at its reservation (before any child work).
    const reserved = path.join(dir, "reserved");
    const open = PiConversation.open.bind(PiConversation);
    t.mock.method(PiConversation, "open", (...args: Parameters<typeof PiConversation.open>) => {
        if (args[9] && !existsSync(reserved)) {
            mkdirSync(path.join(reserved, agent.id), { recursive: true });
            store.database.prepare("VACUUM INTO ?").run(path.join(reserved, "agents.sqlite"));
            const parent = new DatabaseSync(path.join(dir, agent.id, "pi-anthropic.sqlite"), { readOnly: true });
            try {
                parent.prepare("VACUUM INTO ?").run(path.join(reserved, agent.id, "pi-anthropic.sqlite"));
            } finally {
                parent.close();
            }
        }
        return open(...args);
    });
    const config = {
        model: PARENT_MODEL,
        modelTiers: { hard: CHILD_MODEL, simple: CHILD_MODEL, search: CHILD_MODEL, orchestrator: PARENT_MODEL },
        homeserver: "https://invalid.test",
        serverName: "test",
        adminToken: "",
        delegation: new Map([[agent.id, factory]]),
    };
    const manager = new Manager(
        {
            model: PARENT_MODEL,
            modelTiers: { hard: CHILD_MODEL, simple: CHILD_MODEL, search: CHILD_MODEL, orchestrator: PARENT_MODEL },
            homeserver: "https://invalid.test",
            serverName: "test",
            adminToken: "",
            stateDir: dir,
            delegation: new Map([[agent.id, factory]]),
        },
        store,
    );
    try {
        const bot = await manager.recover(agent);
        await manager.drain(agent, bot);
        client.emit("room.message", agent.room_id, {
            event_id: "$turn",
            sender: agent.owner,
            content: { msgtype: "m.text", body: "PARENT_PRIVATE" },
        });
        await manager.drain(agent, bot);
        assert.deepEqual(sent, ["pai"]);
        // Parent on PI_MODEL with the delegate tool; the child on its tier's model, with no tools; both via the proxy.
        assert.deepEqual(
            seen.map((call) => [call.model, call.tools.includes("delegate"), call.tools.length > 0]),
            [
                [PARENT_MODEL, true, true],
                [CHILD_MODEL, false, false],
                [PARENT_MODEL, true, true],
            ],
        );
        assert.ok(seen.every((call) => call.key === PROXY_KEY));
        const [child] = store.delegations(agent.id);
        assert.equal(child.state, "done");
        assert.equal(child.model_tier, "hard");
        const folder = path.join(dir, agent.id);
        assert.ok(existsSync(path.join(folder, `child-${child.id}-anthropic.sqlite`)));
        assert.ok(!existsSync(path.join(folder, `child-${child.id}.sqlite`)));
        assert.ok(existsSync(path.join(folder, "pi-anthropic.sqlite")));
        assert.ok(!existsSync(path.join(folder, "pi.sqlite")));
        assert.deepEqual(
            usageCounts(dir).map((row) => [row.scope, row.provider, row.model, row.model_calls]),
            [
                ["child", "anthropic", CHILD_MODEL, 1],
                ["dm", "anthropic", PARENT_MODEL, 2],
            ],
        );
    } finally {
        await manager.close();
        store.close();
    }
    // Drained: factory-off accepts the Anthropic parent and child files and restores the parent's root.
    assert.deepEqual(recoveryCounts(dir), []);
    await downgradeTurns(dir, true);
    const pi = new DatabaseSync(path.join(dir, agent.id, "pi-anthropic.sqlite"), { readOnly: true });
    try {
        assert.equal(pi.prepare("SELECT count(*) AS n FROM factory_root_restored").get()?.n, 1);
    } finally {
        pi.close();
    }
    // Recovery of the copy taken at reservation proves the parent from its Anthropic file and runs the child once.
    const calls = seen.length;
    for (let replay = 0; replay < 2; replay++) {
        const copy = new AgentStore(path.join(reserved, "agents.sqlite"));
        const again = new Manager({ ...config, stateDir: reserved }, copy);
        try {
            client.removeAllListeners();
            const recovered = await again.recover(agent);
            await again.drain(agent, recovered);
        } finally {
            await again.close();
            copy.close();
        }
    }
    assert.deepEqual(
        seen.slice(calls).map((call) => call.model),
        [CHILD_MODEL],
    );
    assert.deepEqual(
        recoveryCounts(reserved).filter((row) => row.scope === "child"),
        [],
    );
});

/** An idle Pi file with one answered turn. */
async function idlePi(file: string): Promise<void> {
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage("answer")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const harness = await Harness.open(
        await openNodeSqliteStorage(file),
        { models, registry: createRegistry() },
        BACKGROUND_CONTEXT,
    );
    try {
        await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
        await new PiConversation(harness).reply("$x", "x");
    } finally {
        await harness.close(BACKGROUND_CONTEXT);
    }
}

/** A delegation row reserved by a parent turn recorded under `piFile`. */
function reserve(
    store: AgentStore,
    agent: string,
    id: string,
    piFile: string,
    state: string,
    factoryHash: string,
    phase = "dispatch",
): void {
    const event = `$request-${id}`;
    store.database
        .prepare("INSERT INTO messages(agent_id,event_id,body,delivered) VALUES (?,?,?,1)")
        .run(agent, event, "r");
    store.database.prepare("INSERT INTO turn_pi_files VALUES (?,?,?)").run(agent, event, piFile);
    store.database
        .prepare(
            `INSERT INTO delegations (agent_id,id,request_event_id,first_task_id,task_id,factory_id,factory_hash,role,station,
            model_tier,args_sha256,needs_owner,state,preview,inputs_chars,evidence_chars) VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,?,0,0)`,
        )
        .run(
            agent,
            id,
            event,
            "task",
            "task",
            "principal",
            factoryHash,
            "analista",
            "executar",
            "hard",
            "0".repeat(64),
            state,
            "p",
        );
    store.database.prepare("INSERT INTO child_work VALUES (?,?,?,?)").run(agent, id, JSON.stringify(ARGS), phase);
}

void test("factory-off drains children of both providers and checks each one's own file", async (t) => {
    const make = async (): Promise<{ dir: string; folder: string }> => {
        const dir = mkdtempSync(path.join(tmpdir(), "factory-both-"));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const store = new AgentStore(path.join(dir, "agents.sqlite"));
        const agent = store.create("@owner:test", "key", "Agent", "");
        reserve(store, agent.id, "aaaaaaaa", "pi.sqlite", "done", "h");
        reserve(store, agent.id, "bbbbbbbb", "pi-anthropic.sqlite", "done", "h");
        store.close();
        const folder = path.join(dir, agent.id);
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        for (const name of [
            "pi.sqlite",
            "pi-anthropic.sqlite",
            "child-aaaaaaaa.sqlite",
            "child-bbbbbbbb-anthropic.sqlite",
        ])
            await idlePi(path.join(folder, name));
        return { dir, folder };
    };
    const ok = await make();
    await downgradeTurns(ok.dir, true);

    const missing = await make();
    unlinkSync(path.join(missing.folder, "child-bbbbbbbb-anthropic.sqlite"));
    // A Codex-named file does not stand in for the Anthropic child.
    await idlePi(path.join(missing.folder, "child-bbbbbbbb.sqlite"));
    await assert.rejects(downgradeTurns(missing.dir, true), /missing_child_file/);

    const busy = await make();
    const pi = new DatabaseSync(path.join(busy.folder, "child-bbbbbbbb-anthropic.sqlite"));
    pi.exec("UPDATE tasks SET status='running'");
    pi.close();
    await assert.rejects(downgradeTurns(busy.dir, true), /pi_execution_quarantined/);

    const stray = await make();
    writeFileSync(path.join(stray.folder, "child-cccccccc-other.sqlite"), "");
    await assert.rejects(downgradeTurns(stray.dir, true), /invalid_child_path/);

    const parentless = await make();
    unlinkSync(path.join(parentless.folder, "pi-anthropic.sqlite"));
    await assert.rejects(downgradeTurns(parentless.dir, true), /ENOENT|invalid_parent_path/);
});

void test("a child reserved under Anthropic is never resumed under Codex, and the switch is refused at startup", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "factory-switch-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const created = store.create("@owner:test", "key", "Agent", "");
    store.room(created.id, "!dm:test");
    const factory = await loadFactory(path.join(import.meta.dirname, "factories"), "principal");
    reserve(store, created.id, "dddddddd", "pi-anthropic.sqlite", "running", factory.hash, "reserved");
    const config = {
        model: "gpt-6.1-sol",
        homeserver: "https://invalid.test",
        serverName: "test",
        adminToken: "",
        stateDir: dir,
        delegation: new Map([[created.id, factory]]),
    };
    const env = { ...process.env, PI_PROVIDER: "openai-codex" };
    t.mock.property(process, "env", env);
    assert.throws(() => new AgentManager(config, store), { message: "delegation_provider_drain_required" });
    // Even past that guard, the child is left alone: recovery skips it and a run refuses without losing it.
    const opens = t.mock.method(PiConversation, "open", () => Promise.reject(new Error("unexpected_open")));
    const children = new FactoryChildren(store, created.id, path.join(dir, created.id), factory, "m", async () => true);
    await children.recover();
    await assert.rejects(children.run("dddddddd"), { message: "model_mismatch_existing_conversation" });
    assert.equal(store.delegation(created.id, "dddddddd")?.state, "running");
    assert.equal(store.delegation(created.id, "dddddddd")?.refusal, null);
    assert.equal(opens.mock.callCount(), 0);
    // Back on Anthropic the service starts and the child is still pending.
    env.PI_PROVIDER = "anthropic";
    const manager = new AgentManager(config, store);
    await manager.close();
    store.close();
    assert.deepEqual(
        recoveryCounts(dir)
            .filter((row) => row.scope === "child")
            .map((row) => ({ ...row })),
        [{ scope: "child", classification: "resumable", total: 1 }],
    );
});

void test("PI_MODEL_TIERS: format, catalog check and fallback to PI_MODEL", () => {
    assert.deepEqual(readModelTiers({}), {});
    assert.deepEqual(readModelTiers({ PI_MODEL_TIERS: "" }), {});
    assert.deepEqual(
        readModelTiers({ PI_MODEL_TIERS: JSON.stringify({ hard: CHILD_MODEL, orchestrator: PARENT_MODEL }) }),
        {
            hard: CHILD_MODEL,
            orchestrator: PARENT_MODEL,
        },
    );
    for (const raw of [
        "{",
        "[]",
        "null",
        '"x"',
        '{"fast":"m"}',
        '{"hard":""}',
        '{"hard":42}',
        '{"hard":"a b"}',
        '{"hard":"-x"}',
    ])
        assert.throws(
            () => readModelTiers({ PI_MODEL_TIERS: raw }),
            (error) => error instanceof ModelTiersError && error.code === "model_tiers_invalid",
            raw,
        );
    const { models, provider } = createInstallationModels(proxyEnv("http://anthropic-proxy:8788"));
    const known = (id: string) => !!models.getModel(provider, id);
    assertTierModels({ hard: CHILD_MODEL, orchestrator: PARENT_MODEL }, known);
    assert.throws(
        () => assertTierModels({ hard: "gpt-6.1-sol" }, known),
        (error) => error instanceof ModelTiersError && error.code === "model_not_supported",
    );
    assert.equal(tierModel({ hard: CHILD_MODEL }, "hard", PARENT_MODEL), CHILD_MODEL);
    assert.equal(tierModel({ hard: CHILD_MODEL }, "simple", PARENT_MODEL), PARENT_MODEL);
    assert.equal(tierModel(undefined, "hard", PARENT_MODEL), PARENT_MODEL);
    assert.equal(tierModel({ hard: CHILD_MODEL }, "unknown", PARENT_MODEL), PARENT_MODEL);
});

void test("delegation opens under Anthropic in both modes and stays refused for plain OpenAI", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "anthropic-child-open-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const envs: [NodeJS.ProcessEnv, string | undefined][] = [
        [proxyEnv("http://anthropic-proxy:8788"), undefined],
        [{ PI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-api03-test-only" }, undefined],
        [{ PI_PROVIDER: "openai", OPENAI_API_KEY: "unused" }, "delegation_requires_service_codex"],
    ];
    for (const [env, refusal] of envs) {
        const file = path.join(dir, `${env.PI_PROVIDER}-${env.PI_ANTHROPIC_AUTH ?? "key"}.sqlite`);
        const opening = PiConversation.open(
            file,
            "analista",
            "",
            env.PI_PROVIDER === "openai" ? "gpt-6.1-sol" : CHILD_MODEL,
            undefined,
            undefined,
            () => createInstallationModels(env, true),
            undefined,
            undefined,
            4,
        );
        if (refusal) await assert.rejects(opening, { message: refusal });
        else await (await opening).close();
    }
    assert.equal(childConversationFileName("0123abcd", "pi.sqlite"), "child-0123abcd.sqlite");
    assert.equal(childConversationFileName("0123abcd", "pi-anthropic.sqlite"), "child-0123abcd-anthropic.sqlite");
    assert.throws(() => childConversationFileName("0123abcd", "other.sqlite"), { message: "unsafe_pi_path" });
    assert.throws(() => childConversationFileName("../x", "pi.sqlite"), { message: "invalid_child_id" });
});

void test("startup: Anthropic delegation and tiers are accepted, bad tiers and pending children of another provider are refused", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "anthropic-start-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const stateDir = path.join(dir, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const store = new AgentStore(path.join(stateDir, "agents.sqlite"));
    const agent = store.create("@owner:test", "key", "Agent", "");
    const factory = await loadFactory(path.join(import.meta.dirname, "factories"), "principal");
    store.close();
    const stub =
        "import { Server } from 'node:http'; Server.prototype.listen=function(port,host){console.log('LISTEN',port,host);throw Error('offline_stop')};";
    const start = (env: NodeJS.ProcessEnv): { listened: boolean; stderr: string } => {
        const run = spawnSync(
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
                    TMPDIR: tmpdir(),
                    HOME: dir,
                    ELEMENT_AGENTS_STATE_DIR: stateDir,
                    ELEMENT_AGENTS_ALLOWED_USERS: "@owner:test",
                    MATRIX_ADMIN_TOKEN: "fixture",
                    MATRIX_SERVER_NAME: "test",
                    MATRIX_HOMESERVER: "https://invalid.test",
                    PI_MODEL: PARENT_MODEL,
                    PI_PROVIDER: "anthropic",
                    PI_ANTHROPIC_AUTH: "proxy",
                    ANTHROPIC_PROXY_URL: "http://anthropic-proxy:8788",
                    ANTHROPIC_PROXY_KEY: PROXY_KEY,
                    ELEMENT_AGENTS_DELEGATION: "1",
                    ELEMENT_AGENTS_FACTORY_BINDINGS: JSON.stringify({ [agent.id]: "principal" }),
                    ...env,
                },
            },
        );
        return { listened: run.stdout.includes("LISTEN"), stderr: run.stderr };
    };
    const tiers = JSON.stringify({
        hard: CHILD_MODEL,
        simple: CHILD_MODEL,
        search: CHILD_MODEL,
        orchestrator: PARENT_MODEL,
    });
    assert.equal(start({ PI_MODEL_TIERS: tiers }).listened, true);
    // Under Anthropic the Codex store is never touched, even with a Codex path it would refuse.
    assert.equal(start({ PI_CODEX_OAUTH_FILE: "relative/oauth.json" }).listened, true);
    assert.equal(start({ PI_ANTHROPIC_AUTH: "api_key", ANTHROPIC_API_KEY: "sk-ant-api03-test-only" }).listened, true);
    const malformed = start({ PI_MODEL_TIERS: '{"fast":"x"}' });
    assert.equal(malformed.listened, false);
    assert.match(malformed.stderr, /model_tiers_invalid/);
    const foreign = start({ PI_MODEL_TIERS: JSON.stringify({ hard: "gpt-6.1-sol" }) });
    assert.equal(foreign.listened, false);
    assert.match(foreign.stderr, /model_not_supported/);
    assert.equal(start({ PI_PROVIDER: "openai", OPENAI_API_KEY: "unused", PI_MODEL: "gpt-6.1-sol" }).listened, false);
    // A child still awaiting the owner from a Codex turn keeps Anthropic delegation from starting.
    const pending = new AgentStore(path.join(stateDir, "agents.sqlite"));
    reserve(pending, agent.id, "eeeeeeee", "pi.sqlite", "awaiting_owner", factory.hash, "reserved");
    pending.close();
    const refused = start({});
    assert.equal(refused.listened, false);
    assert.match(refused.stderr, /delegation_provider_drain_required/);
    assert.equal(start({ ELEMENT_AGENTS_DELEGATION: "0", ELEMENT_AGENTS_FACTORY_BINDINGS: "" }).listened, false);
});

/** A DM turn reserved under `piFile` (or, with `legacy`, from before turns recorded their file). */
function turn(store: AgentStore, agent: string, event: string, piFile: string, legacy = false): void {
    store.database
        .prepare("INSERT INTO messages(agent_id,event_id,body,delivered) VALUES (?,?,?,?)")
        .run(agent, event, "request", legacy ? -2 : 0);
    if (!legacy) assert.ok(store.beginExecution(event, piFile));
}

/** The claim the `delegate` tool makes for parent task `taskId` of turn `event`. */
function claim(
    store: AgentStore,
    agent: string,
    event: string,
    taskId: string,
    args = ARGS,
): ReturnType<AgentStore["claimDelegation"]> {
    const json = JSON.stringify(args);
    return store.claimDelegation({
        agentId: agent,
        id: delegationId(agent, taskId, store.turnPiFile(agent, event)),
        requestEventId: event,
        taskId,
        factoryId: "principal",
        factoryHash: "hash",
        role: "analista",
        station: "executar",
        modelTier: "hard",
        argumentsJson: json,
        argsSha256: createHash("sha256").update(json).digest("hex"),
        needsOwner: false,
        preview: "",
        inputsChars: 0,
        evidenceChars: 0,
        maxChildrenPerRequest: 4,
        maxParallelChildren: 2,
    });
}

void test("the same task number in the other provider's Pi file is a new delegation; a replay in the same file is not", async (t) => {
    for (const [first, second] of [
        ["pi.sqlite", "pi-anthropic.sqlite"],
        ["pi-anthropic.sqlite", "pi.sqlite"],
        ["legacy", "pi-anthropic.sqlite"],
    ] as const) {
        const dir = mkdtempSync(path.join(tmpdir(), "delegation-ids-"));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const store = new AgentStore(path.join(dir, "agents.sqlite"));
        try {
            const agent = store.create("@owner:test", "key", "Agent", "").id;
            turn(store, agent, "$first", "pi.sqlite", first === "legacy");
            if (first === "pi-anthropic.sqlite") {
                store.database.prepare("DELETE FROM turn_pi_files WHERE event_id='$first'").run();
                store.database.prepare("INSERT INTO turn_pi_files VALUES (?,?,?)").run(agent, "$first", first);
            }
            const earlier = claim(store, agent, "$first", "12");
            assert.equal(earlier.kind, "run", first);
            const id = earlier.kind === "run" ? earlier.delegation.id : "";
            // Codex and legacy rows keep the original `<agent>:<task>` ID.
            if (first !== "pi-anthropic.sqlite")
                assert.equal(id, createHash("sha256").update(`${agent}:12`).digest("hex").slice(0, 8));
            assert.ok(store.finishDelegation(agent, id, "done"));
            // Replays of task 12 of the same turn find the same, finished row and open nothing.
            assert.deepEqual(claim(store, agent, "$first", "12"), { kind: "refused", code: "delegation_conflict" });
            assert.equal(store.delegations(agent).length, 1);
            // The other provider's file also numbers a task 12, with different arguments: a new delegation.
            turn(store, agent, "$second", second);
            const later = claim(store, agent, "$second", "12", { ...ARGS, objective: "OTHER_BRIEF" });
            assert.equal(later.kind, "run", `${first} -> ${second}`);
            assert.notEqual(later.kind === "run" && later.delegation.id, id);
            // And its own replay returns its own row, running, without a second one.
            const replay = claim(store, agent, "$second", "12", { ...ARGS, objective: "OTHER_BRIEF" });
            assert.equal(replay.kind === "run" && replay.delegation.id, later.kind === "run" && later.delegation.id);
            assert.equal(store.delegations(agent).length, 2);
        } finally {
            store.close();
        }
    }
});

void test("Anthropic delegation runs after a finished Codex delegation with the same parent task number", async (t) => {
    // Discover the task number the Anthropic parent uses for its `delegate` call in a fresh file.
    const first = await runAnthropicDelegation(t);
    assert.equal(first.state, "done");
    // Same agent, same task number, a finished Codex delegation already in the store: the Anthropic call still runs.
    const second = await runAnthropicDelegation(t, (store, agent) => {
        const json = JSON.stringify(ARGS);
        store.database
            .prepare("INSERT INTO messages(agent_id,event_id,body,delivered) VALUES (?,?,?,1)")
            .run(agent, "$codex", "earlier");
        store.database
            .prepare(
                `INSERT INTO delegations (agent_id,id,request_event_id,first_task_id,task_id,factory_id,factory_hash,role,station,
                model_tier,args_sha256,needs_owner,state,preview,inputs_chars,evidence_chars) VALUES (?,?,?,?,?,?,?,?,?,?,?,0,'done','',0,0)`,
            )
            .run(
                agent,
                createHash("sha256").update(`${agent}:${first.first_task_id}`).digest("hex").slice(0, 8),
                "$codex",
                first.first_task_id,
                first.first_task_id,
                "principal",
                "hash",
                "analista",
                "executar",
                "hard",
                createHash("sha256").update(json).digest("hex"),
            );
    });
    assert.equal(second.state, "done");
    assert.equal(second.first_task_id, first.first_task_id);
});

/** One Anthropic DM turn that delegates, end to end through the fake proxy; returns its delegation row. */
async function runAnthropicDelegation(
    t: TestContext,
    seed?: (store: AgentStore, agent: string) => void,
): Promise<Delegation> {
    const { url } = await fakeProxy(t);
    const dir = mkdtempSync(path.join(tmpdir(), "anthropic-run-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const previous = process.env;
    process.env = proxyEnv(url);
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    try {
        const created = store.create("@owner:test", "key", "Agent", "");
        store.token(created.id, "fixture");
        store.room(created.id, "!dm:test");
        const agent = store.get(created.id)!;
        seed?.(store, agent.id);
        const factory = await loadFactory(path.join(import.meta.dirname, "factories"), "principal");
        const { client, sent } = matrixStub(agent.owner, `@clawdia_${agent.id.replaceAll("-", "")}:test`);
        class Manager extends AgentManager {
            protected override machine() {
                return undefined;
            }
            protected override createClient(): AgentMatrixClient {
                return client as unknown as AgentMatrixClient;
            }
        }
        const manager = new Manager(
            {
                model: PARENT_MODEL,
                modelTiers: { hard: CHILD_MODEL },
                homeserver: "https://invalid.test",
                serverName: "test",
                adminToken: "",
                stateDir: dir,
                delegation: new Map([[agent.id, factory]]),
            },
            store,
        );
        try {
            const bot = await manager.recover(agent);
            await manager.drain(agent, bot);
            client.emit("room.message", agent.room_id, {
                event_id: "$turn",
                sender: agent.owner,
                content: { msgtype: "m.text", body: "PARENT_PRIVATE" },
            });
            await manager.drain(agent, bot);
            assert.deepEqual(sent, ["pai"]);
        } finally {
            await manager.close();
        }
        const row = store.delegations(agent.id).find((item) => item.request_event_id === "$turn");
        assert.ok(row, "the Anthropic turn reserved its own delegation");
        return { ...row };
    } finally {
        store.close();
        process.env = previous;
    }
}

void test("factory-off refuses a dispatched child whose delegation is missing, with or without a child file", async (t) => {
    for (const withFile of [false, true]) {
        const dir = mkdtempSync(path.join(tmpdir(), "factory-orphan-"));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const store = new AgentStore(path.join(dir, "agents.sqlite"));
        const agent = store.create("@owner:test", "key", "Agent", "");
        store.database.prepare("INSERT INTO child_work VALUES (?,?,?,'dispatch')").run(agent.id, "ffffffff", "{}");
        store.close();
        const folder = path.join(dir, agent.id);
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        if (withFile) await idlePi(path.join(folder, "child-ffffffff.sqlite"));
        await assert.rejects(downgradeTurns(dir, true), /orphan_child_work/);
        await assert.rejects(downgradeTurns(dir), /orphan_child_work/);
    }
});

void test("a provider switch with delegation is refused while any factory delivery is pending", async (t) => {
    const cases: [string, (store: AgentStore, agent: string) => void][] = [
        [
            "approved answer not delivered",
            (store, agent) => {
                reserve(store, agent, "a1a1a1a1", "pi.sqlite", "done", "h");
                store.database
                    .prepare("INSERT INTO messages(agent_id,event_id,body,answer,delivered) VALUES (?,?,?,?,0)")
                    .run(agent, "$approval", "!clawdia aprovar a1a1a1a1", "child answer");
                store.database
                    .prepare("UPDATE delegations SET approval_event_id='$approval' WHERE id='a1a1a1a1'")
                    .run();
            },
        ],
        [
            "warning not delivered",
            (store, agent) =>
                void store.database
                    .prepare(
                        "INSERT INTO owner_notices (agent_id,event_id,delegation_id,kind) VALUES (?,?,'','warning')",
                    )
                    .run(agent, "$intruder"),
        ],
        [
            "notice in uncertain delivery",
            (store, agent) => {
                reserve(store, agent, "b2b2b2b2", "pi.sqlite", "done", "h");
                store.database
                    .prepare("INSERT INTO owner_notices VALUES (?,?,?,'approved',-3)")
                    .run(agent, "$request-b2b2b2b2", "b2b2b2b2");
            },
        ],
        [
            "child awaiting the owner",
            (store, agent) => reserve(store, agent, "c3c3c3c3", "pi.sqlite", "awaiting_owner", "h", "reserved"),
        ],
    ];
    for (const [name, pending] of cases) {
        const dir = mkdtempSync(path.join(tmpdir(), "factory-switch-pending-"));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const store = new AgentStore(path.join(dir, "agents.sqlite"));
        try {
            const agent = store.create("@owner:test", "key", "Agent", "").id;
            // The factory last ran under Codex.
            store.assertDelegationProvider("pi.sqlite");
            pending(store, agent);
            // Same provider: pending work is normal and the service starts.
            store.assertDelegationProvider("pi.sqlite");
            assert.throws(
                () => store.assertDelegationProvider("pi-anthropic.sqlite"),
                {
                    message: "delegation_provider_drain_required",
                },
                name,
            );
            // Refused: the recorded provider is still Codex.
            assert.equal(store.database.prepare("SELECT file FROM factory_provider").get()?.file, "pi.sqlite", name);
        } finally {
            store.close();
        }
    }
    // Fully drained: the switch is accepted and recorded, in both directions.
    const dir = mkdtempSync(path.join(tmpdir(), "factory-switch-clean-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    try {
        const agent = store.create("@owner:test", "key", "Agent", "").id;
        reserve(store, agent, "d4d4d4d4", "pi.sqlite", "done", "h");
        store.assertDelegationProvider("pi.sqlite");
        store.assertDelegationProvider("pi-anthropic.sqlite");
        assert.equal(store.database.prepare("SELECT file FROM factory_provider").get()?.file, "pi-anthropic.sqlite");
        store.assertDelegationProvider("pi.sqlite");
    } finally {
        store.close();
    }
});

void test("startup checks PI_MODEL against the catalog for Anthropic and Codex; plain OpenAI is unchanged", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "model-start-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const stub =
        "import { Server } from 'node:http'; Server.prototype.listen=function(port,host){console.log('LISTEN',port,host);throw Error('offline_stop')};";
    const start = (env: NodeJS.ProcessEnv): { listened: boolean; stderr: string } => {
        const run = spawnSync(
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
                    TMPDIR: tmpdir(),
                    HOME: dir,
                    ELEMENT_AGENTS_STATE_DIR: path.join(dir, "state"),
                    ELEMENT_AGENTS_ALLOWED_USERS: "@owner:test",
                    MATRIX_ADMIN_TOKEN: "fixture",
                    MATRIX_SERVER_NAME: "test",
                    MATRIX_HOMESERVER: "https://invalid.test",
                    ...env,
                },
            },
        );
        return { listened: run.stdout.includes("LISTEN"), stderr: run.stderr };
    };
    const anthropic = {
        PI_PROVIDER: "anthropic",
        PI_ANTHROPIC_AUTH: "proxy",
        ANTHROPIC_PROXY_URL: "http://p:8788",
        ANTHROPIC_PROXY_KEY: PROXY_KEY,
    };
    assert.equal(start({ ...anthropic, PI_MODEL: PARENT_MODEL }).listened, true);
    const badAnthropic = start({ ...anthropic, PI_MODEL: "claude-nonexistent-9" });
    assert.equal(badAnthropic.listened, false);
    assert.match(badAnthropic.stderr, /model_not_supported/);
    // Production's Codex model is in Pi's Codex catalog, so Codex production still starts.
    const codex = { PI_PROVIDER: "openai-codex", PI_CODEX_OAUTH_FILE: path.join(dir, "codex", "oauth.json") };
    assert.equal(start({ ...codex, PI_MODEL: "gpt-6.1-sol" }).listened, true);
    const badCodex = start({ ...codex, PI_MODEL: "gpt-nonexistent" });
    assert.equal(badCodex.listened, false);
    assert.match(badCodex.stderr, /model_not_supported/);
    // Plain OpenAI keeps checking only when a conversation opens (its :5 contract runs a synthetic model).
    assert.equal(start({ PI_PROVIDER: "openai", OPENAI_API_KEY: "fixture", PI_MODEL: "synthetic" }).listened, true);
});

void test("the provider guard looks at each pending item's own origin, not only at the recorded provider", async (t) => {
    const open = (): { store: AgentStore; agent: string } => {
        const dir = mkdtempSync(path.join(tmpdir(), "factory-origin-"));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const store = new AgentStore(path.join(dir, "agents.sqlite"));
        return { store, agent: store.create("@owner:test", "key", "Agent", "").id };
    };
    const refused = { message: "delegation_provider_drain_required" };

    // Rollback: the candidate ran Anthropic, :7 then left a Codex child pending (no turn file recorded by :7).
    {
        const { store, agent } = open();
        try {
            store.assertDelegationProvider("pi-anthropic.sqlite");
            reserve(store, agent, "e5e5e5e5", "pi.sqlite", "awaiting_owner", "h", "reserved");
            store.database.prepare("DELETE FROM turn_pi_files").run();
            store.assertDelegationProvider("pi.sqlite");
            assert.throws(() => store.assertDelegationProvider("pi-anthropic.sqlite"), refused);
        } finally {
            store.close();
        }
    }
    // An Anthropic child still pending blocks a Codex boot, whatever the recorded provider says.
    {
        const { store, agent } = open();
        try {
            store.assertDelegationProvider("pi.sqlite");
            reserve(store, agent, "f6f6f6f6", "pi-anthropic.sqlite", "approved", "h", "reserved");
            assert.throws(() => store.assertDelegationProvider("pi.sqlite"), refused);
            store.assertDelegationProvider("pi-anthropic.sqlite");
        } finally {
            store.close();
        }
    }
    // First switch, no record yet: an approved Codex answer in uncertain delivery (-3) and a loose warning both count.
    for (const seed of [
        (store: AgentStore, agent: string) => {
            reserve(store, agent, "a7a7a7a7", "pi.sqlite", "done", "h");
            store.database
                .prepare("INSERT INTO messages(agent_id,event_id,body,answer,delivered) VALUES (?,?,?,?,-3)")
                .run(agent, "$approval", "!clawdia aprovar a7a7a7a7", "child answer");
            store.database.prepare("UPDATE delegations SET approval_event_id='$approval' WHERE id='a7a7a7a7'").run();
        },
        (store: AgentStore, agent: string) =>
            void store.database
                .prepare("INSERT INTO owner_notices (agent_id,event_id,delegation_id,kind) VALUES (?,?,'','warning')")
                .run(agent, "$intruder"),
    ]) {
        const { store, agent } = open();
        try {
            seed(store, agent);
            assert.equal(store.database.prepare("SELECT 1 FROM factory_provider").get(), undefined);
            assert.throws(() => store.assertDelegationProvider("pi-anthropic.sqlite"), refused);
            assert.equal(store.database.prepare("SELECT 1 FROM factory_provider").get(), undefined);
            // The same pending work under the provider it came from is normal operation.
            store.assertDelegationProvider("pi.sqlite");
        } finally {
            store.close();
        }
    }
});
