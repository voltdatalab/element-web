/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { presentStream } from "./commandOutput.ts";
import type { FirecrackerMachine, WorkerRunState } from "./FirecrackerMachine.ts";
import {
    blockedTurnAnswer,
    commandCallId,
    MachineCommands,
    runCommandAgents,
    type CommandMachine,
} from "./machineCommands.ts";
import { createMachineTools } from "./machineTools.ts";
import { AgentManager } from "./matrix.ts";
import { PiConversation } from "./pi.ts";
import { AgentStore, type Agent } from "./store.ts";
import { downgradeTurns, recoveryCounts } from "./turnRecovery.ts";

// Split so secret scanners do not flag this file.
const github = ["ghp_", "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5b"].join("");

function recorded(stdout = "oi\n", stderr = ""): WorkerRunState {
    return {
        state: "recorded",
        result: {
            outcome: "completed",
            exit_code: 0,
            run_ms: 7,
            boot_ms: 0,
            wait_ms: 1,
            stdout_meta: { bytes: Buffer.byteLength(stdout), truncated: false },
            stderr_meta: { bytes: Buffer.byteLength(stderr), truncated: false },
        },
        stdout,
        stderr,
    };
}

function fakeMachine(overrides: Partial<CommandMachine> = {}) {
    const calls: string[] = [];
    const base: CommandMachine = {
        run: async () => recorded(),
        cancel: async () => ({ state: "recorded" }),
        runStatus: async () => recorded(),
        release: async () => ({ release: "released" }),
        ack: async () => undefined,
    };
    const machine = Object.fromEntries(
        (Object.keys(base) as (keyof CommandMachine)[]).map((name) => [
            name,
            async (...args: unknown[]) => {
                calls.push(name);
                return ((overrides[name] ?? base[name]) as (...a: unknown[]) => Promise<unknown>)(...args);
            },
        ]),
    ) as unknown as CommandMachine;
    return { machine, calls };
}

function storeFixture(t: TestContext) {
    const dir = mkdtempSync(path.join(tmpdir(), "run-command-"));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const agent = store.create("@owner:test", "key", "Agent", "");
    t.after(() => {
        if (store.database.isOpen) store.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const turn = (event: string): void => {
        store.admit(agent, event, "pedido");
        assert.ok(store.beginExecution(event));
    };
    return { dir, store, agent, turn };
}

void test("run_command output: a cut stream and an open private key are suppressed, credentials redacted", () => {
    assert.equal(
        presentStream("a".repeat(16_384), { bytes: 16_385, truncated: true }),
        "[saída suprimida: 16385 bytes; maior que 16 KiB]",
    );
    assert.equal(presentStream("a".repeat(16_384), { bytes: 16_384, truncated: false }), "a".repeat(16_384));
    assert.equal(
        presentStream("antes\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n", {}),
        "[saída suprimida: chave privada sem o fim do bloco]",
    );
    assert.equal(
        presentStream("a\n-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\nb", {}),
        "a\n[segredo removido: chave privada]\nb",
    );
    assert.equal(presentStream(`token=${github} fim`, {}), "token=[segredo removido: token do GitHub] fim");
    assert.equal(
        presentStream("postgres://app:s3nh4@db/x e postgres://app:password@db/x", {}),
        "[segredo removido: URL com senha]db/x e postgres://app:password@db/x",
    );
    assert.equal(presentStream("nada de segredo", {}), "nada de segredo");
});

void test("run_command output: an END of another type never closes a key; an incomplete stream is suppressed", () => {
    assert.equal(
        presentStream("-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY-----\nresto", {}),
        "[saída suprimida: chave privada sem o fim do bloco]",
    );
    assert.equal(
        presentStream("-----BEGIN EC PRIVATE KEY-----\nA\n-----END EC PRIVATE KEY-----", {}),
        "[segredo removido: chave privada]",
    );
    assert.equal(
        presentStream("cedo\n", { bytes: 5, truncated: false, incomplete: true }),
        "[saída suprimida: leitura incompleta]",
    );
});

void test("run_command switch: off unless the agent UUID is listed; anything else refuses to start", () => {
    assert.equal(runCommandAgents({}).size, 0);
    const id = "0b7a3c7e-1d2f-4a5b-8c9d-0e1f2a3b4c5d";
    assert.deepEqual([...runCommandAgents({ ELEMENT_AGENTS_RUN_COMMAND: ` ${id} ,` })], [id]);
    assert.throws(() => runCommandAgents({ ELEMENT_AGENTS_RUN_COMMAND: "todos" }), /run_command_agents_invalid/);
});

void test("run_command: a completed command records metadata only, then acknowledges it", async (t) => {
    const f = storeFixture(t);
    f.turn("$turn");
    const { machine, calls } = fakeMachine({ run: async () => recorded(`saída ${github}\n`) });
    const commands = new MachineCommands(f.store, f.agent.id, machine, () => true);
    const result = await commands.run("$turn", "pi-call-1", { command: "cat chave" });
    assert.equal(result.outcome, "completed");
    assert.equal(result.exit_code, 0);
    assert.equal(result.stdout, "saída [segredo removido: token do GitHub]\n");
    assert.equal(result.receipt, commandCallId(f.agent.id, "$turn", "pi-call-1"));
    assert.equal(result.deadline_ms, 90_000);
    assert.deepEqual(calls, ["run", "ack"]);
    const row = f.store.command(result.receipt)!;
    assert.equal(row.state, "completed");
    assert.equal(row.release_state, null);
    // Neither the raw nor the redacted output reaches the service's SQLite or WAL.
    for (const file of readdirSync(f.dir).filter((name) => name.startsWith("agents.sqlite")))
        assert.ok(!readFileSync(path.join(f.dir, file)).includes("saída"), file);
});

void test("run_command: the same Pi call never runs twice and an unknown turn never reserves", async (t) => {
    const f = storeFixture(t);
    f.turn("$turn");
    const { machine, calls } = fakeMachine();
    const commands = new MachineCommands(f.store, f.agent.id, machine, () => true);
    await commands.run("$turn", "pi-call-1", { command: "true" });
    const again = await commands.run("$turn", "pi-call-1", { command: "true" });
    assert.equal(again.outcome, "completed");
    assert.equal(again.stdout, "[saída indisponível]");
    assert.equal(calls.filter((call) => call === "run").length, 1);
    // Outside an executing DM turn: no reservation, no worker call.
    const outside = await commands.run("$room-event", "pi-call-2", { command: "true" });
    assert.deepEqual([outside.outcome, outside.reason], ["not_started", "outside_dm"]);
    const invalid = await commands.run("$turn", "pi-call-3", { command: "x".repeat(4097) });
    assert.deepEqual([invalid.outcome, invalid.reason], ["not_started", "invalid_request"]);
    assert.equal(calls.filter((call) => call === "run").length, 1);
    assert.equal(f.store.database.prepare("SELECT count(*) AS n FROM machine_commands").get()?.n, 1);
});

void test("run_command: a lost answer is cancelled with proof, never uncertain", async (t) => {
    const f = storeFixture(t);
    f.turn("$turn");
    const { machine, calls } = fakeMachine({
        run: async () => Promise.reject(new Error("machine_operation_failed")),
        cancel: async () => ({ state: "not_started", result: { outcome: "not_started", reason: "cancelled" } }),
    });
    const result = await new MachineCommands(f.store, f.agent.id, machine, () => true).run("$turn", "p", {
        command: "true",
    });
    assert.deepEqual([result.outcome, result.reason], ["not_started", "cancelled"]);
    assert.deepEqual(calls, ["run", "cancel"]);
    assert.equal(f.store.turnBlocked(f.agent.id, "$turn"), false);
});

void test("run_command: run and run_status present the same result; a running command is awaited", async (t) => {
    const f = storeFixture(t);
    f.turn("$turn");
    const direct = await new MachineCommands(f.store, f.agent.id, fakeMachine().machine, () => true).run("$turn", "a", {
        command: "echo oi",
    });
    let polls = 0;
    const { machine, calls } = fakeMachine({
        run: async () => Promise.reject(new Error("machine_operation_failed")),
        runStatus: async () => (++polls < 3 ? { state: "in_progress" } : recorded()),
    });
    let clock = 1_000;
    const later = await new MachineCommands(
        f.store,
        f.agent.id,
        machine,
        () => true,
        () => clock,
        async () => {
            clock += 1000;
        },
    ).run("$turn", "b", { command: "echo oi" });
    assert.deepEqual({ ...later, receipt: "", deadline_ms: 0 }, { ...direct, receipt: "", deadline_ms: 0 });
    assert.deepEqual(calls, ["run", "cancel", "runStatus", "runStatus", "runStatus", "ack"]);
    assert.equal(f.store.turnBlocked(f.agent.id, "$turn"), false);
});

void test("run_command: a done the worker recovers from the journal is recorded without blocking the turn", async (t) => {
    const f = storeFixture(t);
    f.turn("$turn");
    const { machine, calls } = fakeMachine({
        run: async () => ({ state: "uncertain" }),
        cancel: async () => ({ state: "uncertain" }),
        runStatus: async () => recorded("feito\n"),
    });
    const result = await new MachineCommands(f.store, f.agent.id, machine, () => true).run("$turn", "p", {
        command: "make",
    });
    assert.deepEqual([result.outcome, result.stdout], ["completed", "feito\n"]);
    assert.equal(f.store.turnBlocked(f.agent.id, "$turn"), false);
    assert.equal(f.store.command(result.receipt)!.release_state, null);
    assert.ok(!calls.includes("release"));
});

void test("run_command: doubt blocks the turn, keeps the release pending and retries it", async (t) => {
    const f = storeFixture(t);
    f.turn("$turn");
    let releases = 0;
    const { machine, calls } = fakeMachine({
        run: async () => ({ state: "uncertain" }),
        cancel: async () => ({ state: "uncertain" }),
        runStatus: async () => ({ state: "uncertain" }),
        release: async () => (++releases === 1 ? Promise.reject(new Error("timeout")) : { release: "released" }),
    });
    const commands = new MachineCommands(f.store, f.agent.id, machine, () => true);
    const result = await commands.run("$turn", "p1", { command: "sleep 30; echo x >> sentinela" });
    assert.equal(result.outcome, "execution_uncertain");
    const row = f.store.command(result.receipt)!;
    assert.deepEqual([row.state, row.release_state], ["uncertain", "pending"]);
    assert.ok(f.store.turnBlocked(f.agent.id, "$turn"));
    // The turn still runs in this process: its drain writes the final answer.
    assert.equal(f.store.database.prepare("SELECT answer FROM messages").get()?.answer, null);
    // A new reservation of the same event is refused before the worker.
    const blocked = await commands.run("$turn", "p2", { command: "true" });
    assert.equal(blocked.outcome, "turn_blocked");
    assert.deepEqual(
        recoveryCounts(f.dir)
            .filter((row) => row.scope === "command")
            .map((row) => ({ ...row })),
        [{ scope: "command", classification: "release_pending", total: 1 }],
    );
    await commands.recover();
    assert.equal(f.store.command(result.receipt)!.release_state, "done");
    assert.deepEqual(calls, ["run", "cancel", "runStatus", "release", "release"]);
});

void test("run_command: a lost acknowledgement stays pending and is sent again after a restart", async (t) => {
    const f = storeFixture(t);
    f.turn("$turn");
    const { machine, calls } = fakeMachine({ ack: async () => Promise.reject(new Error("machine_operation_failed")) });
    const result = await new MachineCommands(f.store, f.agent.id, machine, () => true).run("$turn", "p", {
        command: "true",
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.store.command(result.receipt)!.ack_state, "pending");
    assert.deepEqual(f.store.pendingAcks(f.agent.id), [result.receipt]);
    // A new process: the recovery sends it again until the worker confirms.
    const sent: string[][] = [];
    const restarted = fakeMachine({ ack: async (ids: string[]) => void sent.push(ids) });
    await new MachineCommands(f.store, f.agent.id, restarted.machine, () => false).recover();
    assert.deepEqual(sent, [[result.receipt]]);
    assert.equal(f.store.command(result.receipt)!.ack_state, "done");
    await new MachineCommands(f.store, f.agent.id, restarted.machine, () => false).recover();
    assert.equal(sent.length, 1);
    assert.deepEqual(calls, ["run", "ack"]);
});

void test("run_command: every reconciliation call shares the command's absolute window", async (t) => {
    const f = storeFixture(t);
    f.turn("$turn");
    let clock = 0;
    const seen: [string, number, number][] = [];
    const deadline = 90_000;
    const step =
        <T>(name: string, cost: number, answer: () => Promise<T>) =>
        async (_id: string, timeoutMs: number): Promise<T> => {
            seen.push([name, timeoutMs, deadline - clock]);
            clock += cost;
            return answer();
        };
    const { machine, calls } = fakeMachine({
        run: async () => {
            clock = deadline - 20_000;
            throw new Error("machine_operation_failed");
        },
        cancel: step("cancel", 4000, async () => ({ state: "uncertain" })),
        runStatus: step("runStatus", 5000, async () => ({ state: "in_progress" })),
        release: step("release", 1000, async () => ({ release: "released" })),
    });
    const result = await new MachineCommands(
        f.store,
        f.agent.id,
        machine,
        () => true,
        () => clock,
        async (ms) => {
            clock += ms;
        },
    ).run("$turn", "p", { command: "sleep 30" });
    assert.equal(result.outcome, "execution_uncertain");
    for (const [name, timeout, left] of seen) assert.ok(timeout > 0 && timeout <= left, `${name} ${timeout} ${left}`);
    assert.ok(clock <= deadline + 1000, String(clock));
    // The window ran out before the release: the block and the pending release are persisted for the recovery.
    assert.ok(!calls.includes("release"));
    const row = f.store.command(result.receipt)!;
    assert.deepEqual([row.state, row.release_state], ["uncertain", "pending"]);
    assert.ok(f.store.turnBlocked(f.agent.id, "$turn"));
});

void test("run_command: startup reconciles open reservations and settles a turn no longer running", async (t) => {
    const f = storeFixture(t);
    f.turn("$turn");
    const callId = commandCallId(f.agent.id, "$turn", "p1");
    f.store.reserveCommand(f.agent.id, "$turn", "p1", callId, Date.now() + 90_000);
    const { machine, calls } = fakeMachine({
        cancel: async () => Promise.reject(new Error("machine_operation_failed")),
        runStatus: async () => Promise.reject(new Error("machine_operation_failed")),
    });
    await new MachineCommands(f.store, f.agent.id, machine, () => false).recover();
    assert.deepEqual(calls, ["cancel", "runStatus", "release"]);
    assert.deepEqual(
        { ...f.store.database.prepare("SELECT answer,delivered FROM messages").get() },
        {
            answer: blockedTurnAnswer,
            delivered: 0,
        },
    );
    assert.equal(f.store.command(callId)!.release_state, "done");
});

void test("run_command tool: an uncertain command blocks the turn at the tool entry, then the file tools too", async (t) => {
    const f = storeFixture(t);
    f.turn("$turn");
    const { machine, calls } = fakeMachine({
        run: async () => ({ state: "uncertain" }),
        cancel: async () => ({ state: "uncertain" }),
        runStatus: async () => ({ state: "uncertain" }),
    });
    const commands = new MachineCommands(f.store, f.agent.id, machine, () => true);
    const files: string[] = [];
    const vm = {
        file: async (op: string) => {
            files.push(op);
            return { path: "a.txt", content: "", sha256: "" };
        },
    } as unknown as FirecrackerMachine;
    const models = createModels();
    const faux = fauxProvider();
    faux.setResponses([
        fauxAssistantMessage(fauxToolCall("run_command", { command: "sleep 30" }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("run_command", { command: "sleep 30" }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("write_file", { path: "a.txt", content: "x" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Tentei de novo."),
    ]);
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(
        createMachineTools(vm, () => {}, undefined, {
            commands,
            event: () => "$turn",
            blocked: (event) => f.store.turnBlocked(f.agent.id, event),
        }),
    );
    const harness = await Harness.open(
        await openNodeSqliteStorage(path.join(f.dir, "pi.sqlite")),
        { models, registry },
        BACKGROUND_CONTEXT,
    );
    t.after(() => harness.close(BACKGROUND_CONTEXT));
    await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    assert.equal(await new PiConversation(harness).reply("$turn", "rode"), "Tentei de novo.");
    assert.equal(calls.filter((call) => call === "run").length, 1);
    assert.deepEqual(files, []);
    assert.equal(f.store.database.prepare("SELECT count(*) AS n FROM machine_commands").get()?.n, 1);
});

void test("run_command tool: only an agent whose switch is on gets it", () => {
    const names = (extension: ReturnType<typeof createMachineTools>) => {
        const registry = createRegistry();
        registry.install(extension);
        return registry
            .snapshot()
            .tools()
            .map((entry) => entry.tool.name);
    };
    const vm = {} as FirecrackerMachine;
    assert.deepEqual(names(createMachineTools(vm, () => {})), ["write_file", "read_file", "restart_machine"]);
    const binding = { commands: {} as MachineCommands, event: () => undefined, blocked: () => false };
    assert.ok(names(createMachineTools(vm, () => {}, undefined, binding)).includes("run_command"));
});

function managerFixture(t: TestContext, machine: CommandMachine, enabled = true) {
    const dir = mkdtempSync(path.join(tmpdir(), "run-command-dm-"));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const created = store.create("@owner:test", "key", "Agent", "");
    store.token(created.id, "fixture");
    store.room(created.id, "!dm:test");
    store.confirmMachine(created.id);
    const agent = store.get(created.id)!;
    const self = `@clawdia_${agent.id.replaceAll("-", "")}:test`;
    const faux = fauxProvider();
    const open = PiConversation.open.bind(PiConversation);
    t.mock.method(PiConversation, "open", (...args: Parameters<typeof PiConversation.open>) => {
        args[6] = () => {
            const models = createModels();
            models.setProvider(faux.provider);
            return { models, provider: "faux" };
        };
        return open(...args);
    });
    const answers: string[] = [];
    const client = Object.assign(new EventEmitter(), {
        start: async () => {},
        stop: () => {},
        getJoinedRoomMembers: async () => [agent.owner, self],
        setTyping: async () => {},
        crypto: { encryptRoomEvent: async (_r: string, _t: string, body: unknown) => body },
        doRequest: async (_m: string, _p: string, _q: unknown, b: { msgtype: string; body: string }) => {
            if (b.msgtype === "m.text") answers.push(b.body);
            return { event_id: `$sent${answers.length}` };
        },
    });
    class Manager extends AgentManager {
        protected override createClient(): AgentMatrixClient {
            return client as unknown as AgentMatrixClient;
        }
        protected override machine(): FirecrackerMachine {
            return { ensure: async () => {}, ...machine } as unknown as FirecrackerMachine;
        }
    }
    const manager = new Manager(
        {
            stateDir: dir,
            model: "faux-1",
            homeserver: "https://invalid.test",
            serverName: "test",
            adminToken: "",
            runCommand: new Set(enabled ? [agent.id] : []),
        },
        store,
    );
    t.after(async () => {
        await manager.close();
        store.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const emit = (id: string, body: string) => {
        const event = {
            type: "m.room.message",
            event_id: id,
            sender: agent.owner,
            content: { msgtype: "m.text", body },
        };
        client.emit("room.decrypted_event", agent.room_id, event);
        client.emit("room.message", agent.room_id, event);
    };
    return { dir, store, agent: agent as Agent, faux, answers, manager, emit };
}

void test("DM turn: an uncertain command replaces the model's answer with the fixed notice, once", async (t) => {
    const { machine, calls } = fakeMachine({
        run: async () => ({ state: "uncertain" }),
        cancel: async () => ({ state: "uncertain" }),
        runStatus: async () => ({ state: "uncertain" }),
    });
    const f = managerFixture(t, machine);
    f.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("run_command", { command: "make" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Pronto, compilei tudo."),
    ]);
    const bot = await f.manager.recover(f.agent);
    f.emit("$turn", "compile");
    await f.manager.drain(f.agent, bot);
    assert.deepEqual(f.answers, [blockedTurnAnswer]);
    assert.doesNotMatch(blockedTurnAnswer, /reenvie|envie de novo|tente de novo/iu);
    assert.deepEqual(calls, ["run", "cancel", "runStatus", "release"]);
});

void test("DM restart: with the switch turned off, pending releases are still retried", async (t) => {
    const { machine, calls } = fakeMachine();
    const f = managerFixture(t, machine, false);
    f.store.admit(f.agent, "$turn", "compile");
    f.store.beginExecution("$turn");
    const callId = commandCallId(f.agent.id, "$turn", "p1");
    f.store.reserveCommand(f.agent.id, "$turn", "p1", callId, Date.now() + 90_000);
    f.store.commandUncertain(callId, blockedTurnAnswer, false);
    const bot = await f.manager.recover(f.agent);
    await f.manager.drain(f.agent, bot);
    for (let i = 0; i < 100 && f.store.command(callId)!.release_state !== "done"; i++)
        await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ["release"]);
    assert.equal(f.store.command(callId)!.release_state, "done");
    assert.deepEqual(f.answers, [blockedTurnAnswer]);
});

void test("DM turn: with the switch off the model cannot reach the worker", async (t) => {
    const { machine, calls } = fakeMachine();
    const f = managerFixture(t, machine, false);
    f.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("run_command", { command: "id" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Não tenho essa ferramenta."),
    ]);
    const bot = await f.manager.recover(f.agent);
    f.emit("$turn", "rode id");
    await f.manager.drain(f.agent, bot);
    assert.deepEqual(calls, []);
    assert.equal(f.answers.length, 1);
});

void test("DM restart: a turn blocked before the crash gets the fixed notice instead of staying lost", async (t) => {
    const { machine } = fakeMachine();
    const f = managerFixture(t, machine);
    f.store.admit(f.agent, "$turn", "compile");
    f.store.beginExecution("$turn");
    const callId = commandCallId(f.agent.id, "$turn", "p1");
    f.store.reserveCommand(f.agent.id, "$turn", "p1", callId, Date.now() + 90_000);
    f.store.commandUncertain(callId, blockedTurnAnswer, false);
    const bot = await f.manager.recover(f.agent);
    await f.manager.drain(f.agent, bot);
    assert.deepEqual(f.answers, [blockedTurnAnswer]);
    assert.equal(f.faux.state.callCount, 0);
});

void test("run_command store: additive tables; the :7 binary delivers a settled notice", async (t) => {
    const f = storeFixture(t);
    f.turn("$turn");
    const callId = commandCallId(f.agent.id, "$turn", "p1");
    f.store.reserveCommand(f.agent.id, "$turn", "p1", callId, Date.now() + 90_000);
    f.store.commandUncertain(callId, blockedTurnAnswer, true);
    f.store.releaseDone(callId);
    f.store.close();
    const root = path.resolve(import.meta.dirname, "../../..");
    const old = path.join(f.dir, "seven");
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
    const store = new OldStore(path.join(f.dir, "agents.sqlite")) as AgentStore;
    assert.deepEqual(
        store.pending(f.agent.id).map((row) => [row.event_id, row.answer]),
        [["$turn", blockedTurnAnswer]],
    );
    store.close();
    const reopened = new AgentStore(path.join(f.dir, "agents.sqlite"));
    assert.equal(reopened.command(callId)?.state, "uncertain");
    assert.ok(reopened.turnBlocked(f.agent.id, "$turn"));
    reopened.close();
});

void test("run_command store: a first-round store gains ack_state once, pending for commands that ran", (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "run-command-r1-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "agents.sqlite");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE machine_commands (
        call_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, event_id TEXT NOT NULL, pi_call_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('reserved','completed','timed_out','not_started','uncertain')),
        release_state TEXT CHECK(release_state IN ('pending','done')), deadline INTEGER NOT NULL,
        result_json TEXT, created INTEGER NOT NULL)`);
    const insert = old.prepare("INSERT INTO machine_commands VALUES (?,'a','$e','p',?,NULL,0,NULL,?)");
    ["completed", "timed_out", "not_started", "uncertain", "reserved"].forEach((state, i) =>
        insert.run(state, state, i),
    );
    old.close();
    let store = new AgentStore(file);
    assert.deepEqual(store.pendingAcks("a"), ["completed", "timed_out"]);
    store.ackDone(["completed"]);
    store.close();
    store = new AgentStore(file);
    t.after(() => store.close());
    assert.deepEqual(store.pendingAcks("a"), ["timed_out"]);
    assert.equal(store.command("not_started")?.ack_state, null);
});

void test("run_command store: only the full downgrade waits for open commands and pending releases", async (t) => {
    const f = storeFixture(t);
    f.turn("$turn");
    const callId = commandCallId(f.agent.id, "$turn", "p1");
    f.store.reserveCommand(f.agent.id, "$turn", "p1", callId, Date.now() + 90_000);
    f.store.commandUncertain(callId, blockedTurnAnswer, true);
    assert.ok(f.store.beginDelivery("$turn"));
    f.store.delivered("$turn");
    // factory-off keeps this binary, which still reconciles and releases.
    await downgradeTurns(f.dir, true);
    await assert.rejects(downgradeTurns(f.dir), /machine_commands_not_drained/);
    f.store.releaseDone(callId);
    await downgradeTurns(f.dir);
});
