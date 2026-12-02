/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentMatrixClient } from "./AgentMatrixClient.ts";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";
import { AgentManager } from "./matrix.ts";
import { PiConversation } from "./pi.ts";
import { AgentStore } from "./store.ts";
import { StatusBoard, statusTexts, TypingQueue, matrixTyping, type StatusSink } from "./TurnStatus.ts";

const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

void test("typing: a delayed true is never overtaken by the false that ends the turn", async () => {
    const sent: boolean[] = [];
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
        release = resolve;
    });
    const queue = new TypingQueue(async (typing) => {
        if (typing && sent.length === 0) await delayed;
        sent.push(typing);
    });
    const end = queue.begin(async () => {});
    await flush();
    // Ending queues false without waiting for anything, even while the first true is stuck.
    end();
    end();
    assert.deepEqual(sent, []);
    release();
    await queue.idle();
    assert.deepEqual(sent, [true, false]);
});

void test("typing: renewed every 20 s while authorized; after revocation only false goes out", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
    const sent: boolean[] = [];
    let allowed = true;
    const queue = new TypingQueue(async (typing) => void sent.push(typing));
    const end = queue.begin(async () => {
        if (!allowed) throw new Error("room_access_revoked");
    });
    await flush();
    assert.deepEqual(sent, [true]);
    t.mock.timers.tick(20_000);
    await flush();
    assert.deepEqual(sent, [true, true]);
    allowed = false;
    t.mock.timers.tick(20_000);
    await flush();
    assert.deepEqual(sent, [true, true, false]);
    t.mock.timers.tick(60_000);
    end();
    await queue.idle();
    // No positive signal after the failed check; clearing needs no authorization.
    assert.deepEqual(sent, [true, true, false, false]);
});

void test("typing: the deadline goes to the transport, and an uncertain request is cleared before the next true", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const calls: [string, boolean, number | undefined, number][] = [];
    let fail = true;
    const queue = matrixTyping(
        {
            typing: async (room: string, typing: boolean, timeout: number | undefined, deadline: number) => {
                calls.push([room, typing, timeout, deadline]);
                if (fail) {
                    fail = false;
                    // Aborted by the transport at its deadline: applied or not, nobody knows.
                    throw new Error("ETIMEDOUT");
                }
            },
        },
        "!dm:test",
    );
    const end = queue.begin(async () => {});
    await flush();
    t.mock.timers.tick(20_000);
    await flush();
    end();
    await queue.idle();
    assert.deepEqual(calls, [
        ["!dm:test", true, 30_000, 10_000],
        ["!dm:test", false, undefined, 10_000],
        ["!dm:test", true, 30_000, 10_000],
        ["!dm:test", false, undefined, 10_000],
    ]);
    // A client without the typing request sends nothing and never throws.
    const silent = matrixTyping({}, "!dm:test");
    silent.begin(async () => {})();
    await silent.idle();
});

function sink(overrides: Partial<StatusSink> = {}) {
    const sent: { transaction: string; content: Record<string, unknown> }[] = [];
    let serial = 0;
    const value: StatusSink & { sent: typeof sent } = {
        sent,
        audience: async () => true,
        busy: () => false,
        encrypt: async (content) => content,
        send: async (transaction, encrypted) => {
            sent.push({ transaction, content: encrypted as Record<string, unknown> });
            return `$status${++serial}`;
        },
        ...overrides,
    };
    return value;
}

function storeFixture(t: TestContext) {
    const dir = mkdtempSync(path.join(tmpdir(), "turn-status-"));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const agent = store.create("@owner:test", "key", "Agent", "");
    t.after(() => {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    });
    return { dir, store, agent };
}

const texts = (sent: { content: Record<string, unknown> }[]): string[] =>
    sent.map(({ content }) => ((content["m.new_content"] as { body?: string })?.body ?? content.body) as string);

void test("status: a short turn without tools sends nothing", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const { store, agent } = storeFixture(t);
    const matrix = sink();
    const board = new StatusBoard(agent.id, store, matrix);
    store.admit(agent, "$turn", "oi");
    const observer = board.begin("$turn", "turn");
    t.mock.timers.tick(19_000);
    observer.stop();
    t.mock.timers.tick(60_000);
    observer.end();
    await board.idle();
    assert.deepEqual(matrix.sent, []);
});

void test("status: shown after 20 s, edited at most every 10 s, with the returned path only after success", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const { store, agent } = storeFixture(t);
    const matrix = sink();
    const board = new StatusBoard(agent.id, store, matrix);
    store.admit(agent, "$turn", "oi");
    store.beginExecution("$turn");
    const observer = board.begin("$turn", "turn");
    t.mock.timers.tick(20_000);
    await board.idle();
    assert.deepEqual(texts(matrix.sent), ["Trabalhando · 20 s"]);
    observer.toolStarted("write_file");
    observer.toolStarted("unknown_tool");
    t.mock.timers.tick(5_000);
    await board.idle();
    assert.equal(matrix.sent.length, 1);
    t.mock.timers.tick(5_000);
    await board.idle();
    observer.toolResult("relatorios/2026/dezembro/relatorio-final-de-atividades-do-piloto.md");
    t.mock.timers.tick(10_000);
    await board.idle();
    assert.deepEqual(texts(matrix.sent), [
        "Trabalhando · 20 s",
        "Trabalhando · 30 s · ferramenta: write_file · 1 ferramenta",
        "Trabalhando · 40 s · ferramenta: write_file (relatorios/2026/dezembro/relatorio-fina…) · 1 ferramenta",
    ]);
    // The first message replies to the request; edits replace it with stable, distinct transactions.
    assert.deepEqual(matrix.sent[0].content["m.relates_to"], { "m.in_reply_to": { event_id: "$turn" } });
    assert.deepEqual(matrix.sent[2].content["m.relates_to"], { rel_type: "m.replace", event_id: "$status1" });
    assert.equal(new Set(matrix.sent.map((s) => s.transaction)).size, 3);
    assert.equal(matrix.sent[0].content.msgtype, "m.notice");
    observer.stop();
    store.answer("$turn", "resposta");
    store.beginDelivery("$turn");
    store.delivered("$turn");
    t.mock.timers.tick(30_000);
    observer.end();
    await board.idle();
    assert.equal(texts(matrix.sent).at(-1), "Concluído · 40 s · 1 ferramenta");
    assert.equal(store.turnStatus(agent.id, "$turn")?.state, "final");
});

void test("status: a tool call shows it at once; the audience is checked again between encrypting and the PUT", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const { store, agent } = storeFixture(t);
    let checks = 0;
    const matrix = sink({ audience: async () => ++checks === 1 });
    const board = new StatusBoard(agent.id, store, matrix);
    const observer = board.begin("$turn", "turn");
    observer.toolStarted("restart_machine");
    await board.idle();
    assert.equal(checks, 2);
    assert.deepEqual(matrix.sent, []);
    // A failed send stops the status, including later edits.
    t.mock.timers.tick(30_000);
    await board.idle();
    assert.deepEqual(matrix.sent, []);
    assert.equal(store.turnStatus(agent.id, "$turn"), undefined);
});

void test("status: orphaned statuses are settled from the durable receipt; uncertainty never asks to resend", async (t) => {
    const { store, agent } = storeFixture(t);
    const message = (id: string, answer: string | null, delivered: number) =>
        store.database
            .prepare("INSERT INTO messages (event_id,agent_id,body,answer,delivered) VALUES (?,?,?,?,?)")
            .run(id, agent.id, "pedido", answer, delivered);
    const delegation = (id: string, approval: string, state: string, refusal: string | null, phase?: string) => {
        store.database
            .prepare(
                `INSERT INTO delegations (agent_id,id,request_event_id,first_task_id,task_id,factory_id,factory_hash,role,
                station,model_tier,args_sha256,needs_owner,state,approval_event_id,preview,inputs_chars,evidence_chars,refusal)
                VALUES (?,?,'$origin','1',NULL,'principal','h','analista','entregar','hard','a',1,?,?,'',0,0,?)`,
            )
            .run(agent.id, id, state, approval, refusal);
        if (phase) store.database.prepare("INSERT INTO child_work VALUES (?,?,'{}',?)").run(agent.id, id, phase);
    };
    const cases: [string, "turn" | "approval", () => void, string | undefined, string][] = [
        ["$answered", "turn", () => message("$answered", "resposta", 0), statusTexts.answered, "working"],
        ["$imported", "turn", () => message("$imported", "do Pi", 0), statusTexts.answered, "working"],
        ["$delivered", "turn", () => message("$delivered", "resposta", 1), statusTexts.delivered, "final"],
        ["$uncertain", "turn", () => message("$uncertain", "resposta", -3), statusTexts.deliveryUncertain, "final"],
        ["$lost", "turn", () => message("$lost", null, -2), statusTexts.executionUncertain, "final"],
        [
            "$approval-lost",
            "approval",
            () => {
                message("$approval-lost", null, -2);
                delegation("aaaa0001", "$approval-lost", "failed", "execution_lost", "dispatch");
            },
            statusTexts.delegationUncertain,
            "final",
        ],
        [
            "$approval-running",
            "approval",
            () => {
                message("$approval-running", null, 0);
                delegation("aaaa0002", "$approval-running", "running", null, "dispatch");
            },
            statusTexts.delegationUncertain,
            "final",
        ],
        [
            "$approval-resumes",
            "approval",
            () => {
                message("$approval-resumes", null, 0);
                delegation("aaaa0003", "$approval-resumes", "running", null, "reserved");
            },
            undefined,
            "working",
        ],
        [
            "$approval-approved",
            "approval",
            () => {
                message("$approval-approved", null, 0);
                delegation("aaaa0004", "$approval-approved", "approved", null, "reserved");
            },
            undefined,
            "working",
        ],
        [
            // Recovery finished the child and recorded its answer: the receipt in messages wins.
            "$approval-recovered",
            "approval",
            () => {
                message("$approval-recovered", "resultado", 0);
                delegation("aaaa0005", "$approval-recovered", "done", null, "dispatch");
            },
            statusTexts.answered,
            "working",
        ],
    ];
    for (const [id, kind, setup] of cases) {
        setup();
        store.statusSent(agent.id, id, kind, `$status-of-${id}`, "Trabalhando · 30 s", Date.now() - 60_000);
    }
    // Without a private DM nothing changes.
    const closed = sink({ audience: async () => false });
    const offline = new StatusBoard(agent.id, store, closed);
    offline.capture();
    offline.reconcile();
    await offline.idle();
    assert.deepEqual(closed.sent, []);
    assert.equal(store.workingStatuses(agent.id).length, cases.length);
    const matrix = sink();
    const board = new StatusBoard(agent.id, store, matrix);
    board.capture();
    board.reconcile();
    await board.idle();
    const edits = new Map(
        matrix.sent.map(({ content }) => [
            (content["m.relates_to"] as { event_id: string }).event_id.replace("$status-of-", ""),
            (content["m.new_content"] as { body: string }).body,
        ]),
    );
    for (const [id, , , text, state] of cases) {
        assert.equal(edits.get(id), text, id);
        assert.equal(store.turnStatus(agent.id, id)?.state, state, id);
    }
    for (const text of edits.values()) assert.doesNotMatch(text, /reenvie|envie de novo/iu);
});

function managerFixture(
    t: TestContext,
    statusSend?: () => Promise<unknown>,
    encrypt: (content: { msgtype?: string }) => Promise<unknown> = async (content) => content,
    /** Each membership lookup takes one turn of the event loop, as a real request would. */
    slowMembers = false,
    /** `ELEMENT_AGENTS_TURN_STATUS`: these tests cover the status itself, so it is on unless a test turns it off. */
    turnStatus = true,
) {
    const dir = mkdtempSync(path.join(tmpdir(), "turn-status-dm-"));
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
    const log: string[] = [];
    let serial = 0;
    const client = Object.assign(new EventEmitter(), {
        start: async () => {},
        stop: () => {},
        getJoinedRoomMembers: async () => {
            if (slowMembers) await new Promise<void>((resolve) => setImmediate(resolve));
            return [agent.owner, self];
        },
        typing: async (_room: string, typing: boolean) => void log.push(`typing:${typing}`),
        crypto: { encryptRoomEvent: async (_r: string, _t: string, body: { msgtype?: string }) => encrypt(body) },
        doRequest: async (
            _m: string,
            _p: string,
            _q: unknown,
            b: { "msgtype": string; "body": string; "m.new_content"?: { body: string } },
        ) => {
            if (b.msgtype === "m.notice") {
                await statusSend?.();
                log.push(`status:${b["m.new_content"]?.body ?? b.body}`);
                return { event_id: `$status${++serial}` };
            }
            log.push(`answer:${b.body}`);
            return { event_id: `$answer${++serial}` };
        },
    });
    class Manager extends AgentManager {
        protected override createClient(): AgentMatrixClient {
            return client as unknown as AgentMatrixClient;
        }
        protected override machine(): FirecrackerMachine {
            return {
                ensure: async () => {},
                request: async () => ({ path: "relatorio.md" }),
            } as unknown as FirecrackerMachine;
        }
    }
    const manager = new Manager(
        {
            stateDir: dir,
            model: "faux-1",
            homeserver: "https://invalid.test",
            serverName: "test",
            adminToken: "",
            turnStatus,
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
    return { dir, store, agent, faux, log, manager, emit };
}

void test("DM turn: typing stops before the answer; a tool shows the status, settled after the delivery", async (t) => {
    const f = managerFixture(t);
    f.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("restart_machine", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage("resposta"),
    ]);
    // The final text waits 10 s after the first status; move the clock instead of waiting.
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const bot = await f.manager.recover(f.agent);
    f.emit("$turn", "reinicie a máquina");
    await f.manager.drain(f.agent, bot);
    for (let i = 0; i < 100 && !f.log.some((entry) => entry.startsWith("status:Concluído")); i++) {
        t.mock.timers.tick(1_000);
        await flush();
    }
    const answer = f.log.indexOf("answer:resposta");
    assert.ok(f.log.indexOf("typing:true") < f.log.indexOf("typing:false"));
    assert.ok(f.log.indexOf("typing:false") < answer);
    assert.match(
        f.log.find((entry) => entry.startsWith("status:Trabalhando"))!,
        /ferramenta: restart_machine/u,
    );
    assert.match(f.log.at(-1)!, /^status:Concluído · \d+ s · 1 ferramenta$/u);
    assert.ok(f.log.indexOf(f.log.at(-1)!) > answer);
    assert.equal(f.log.filter((entry) => entry === "answer:resposta").length, 1);
});

void test("DM turn: a status send that never returns neither delays nor blocks the answer", async (t) => {
    let attempts = 0;
    const f = managerFixture(t, () => {
        attempts += 1;
        return new Promise(() => {});
    });
    f.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("restart_machine", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage("resposta"),
    ]);
    const bot = await f.manager.recover(f.agent);
    f.emit("$turn", "reinicie a máquina");
    await f.manager.drain(f.agent, bot);
    assert.deepEqual(
        f.log.filter((entry) => entry.startsWith("answer:")),
        ["answer:resposta"],
    );
    assert.equal(f.store.database.prepare("SELECT delivered FROM messages").get()?.delivered, 1);
    // The status was attempted and is still pending.
    assert.equal(attempts, 1);
});

void test("DM restart: a recorded answer goes out once and first; only then its status is settled as done", async (t) => {
    const f = managerFixture(t);
    f.store.admit(f.agent, "$turn", "pedido");
    f.store.beginExecution("$turn");
    f.store.answer("$turn", "resposta pronta");
    f.store.statusSent(f.agent.id, "$turn", "turn", "$old-status", "Trabalhando · 30 s", Date.now() - 60_000);
    const bot = await f.manager.recover(f.agent);
    await f.manager.drain(f.agent, bot);
    for (let i = 0; i < 100 && f.store.turnStatus(f.agent.id, "$turn")?.state !== "final"; i++) await flush();
    // The pending answer has priority: no intermediate text is encrypted before it, and the status ends done.
    assert.deepEqual(f.log, ["answer:resposta pronta", "status:Concluído"]);
    assert.equal(f.store.turnStatus(f.agent.id, "$turn")?.state, "final");
    assert.equal(f.store.turnStatus(f.agent.id, "$turn")?.sent_text, "Concluído");
    assert.equal(f.faux.state.callCount, 0);
});

void test("status: nothing is encrypted while a reply of the DM is pending; a deferred final text goes out after it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const { store, agent } = storeFixture(t);
    let pending = true;
    let encryptions = 0;
    const matrix = sink({
        busy: () => pending,
        encrypt: async (content) => {
            encryptions += 1;
            return content;
        },
    });
    const board = new StatusBoard(agent.id, store, matrix);
    store.admit(agent, "$turn", "oi");
    store.beginExecution("$turn");
    store.answer("$turn", "resposta");
    store.statusSent(agent.id, "$turn", "turn", "$status", "Trabalhando · 30 s", Date.now() - 60_000);
    board.capture();
    board.reconcile();
    await board.idle();
    const observer = board.begin("$other", "turn");
    observer.toolStarted("read_file");
    await board.idle();
    assert.equal(encryptions, 0);
    pending = false;
    t.mock.timers.tick(1000);
    await board.idle();
    assert.deepEqual(texts(matrix.sent), [statusTexts.answered]);
    observer.stop();
});

void test("DM restart: a key request held by the status never holds the pending answer", async (t) => {
    // The SDK encrypts under shared locks; a status encryption whose key request hangs keeps them.
    let locked: Promise<unknown> = Promise.resolve();
    let release!: () => void;
    const keys = new Promise<void>((resolve) => {
        release = resolve;
    });
    // Startup reconciliation is queued before the drain, and the drain looks the members up twice before
    // encrypting: without the priority rule the status encrypts first.
    const f = managerFixture(
        t,
        undefined,
        (content) => {
            const run = locked.then(async () => {
                if (content.msgtype === "m.notice") await keys;
                return content;
            });
            locked = run.catch(() => undefined);
            return run;
        },
        true,
    );
    f.store.admit(f.agent, "$turn", "pedido");
    f.store.beginExecution("$turn");
    f.store.answer("$turn", "resposta pronta");
    f.store.statusSent(f.agent.id, "$turn", "turn", "$old-status", "Trabalhando · 30 s", Date.now() - 60_000);
    try {
        const bot = await f.manager.recover(f.agent);
        await Promise.race([f.manager.drain(f.agent, bot), new Promise((resolve) => setTimeout(resolve, 500))]);
        assert.deepEqual(f.log, ["answer:resposta pronta"]);
    } finally {
        release();
    }
});

void test("status: an approval resumed by this process is never settled from a stale startup reading", async (t) => {
    const { store, agent } = storeFixture(t);
    store.database
        .prepare(
            "INSERT INTO messages (event_id,agent_id,body,answer,delivered) VALUES ('$approval',?,'aprovado',NULL,0)",
        )
        .run(agent.id);
    store.database
        .prepare(
            `INSERT INTO delegations (agent_id,id,request_event_id,first_task_id,task_id,factory_id,factory_hash,role,
            station,model_tier,args_sha256,needs_owner,state,approval_event_id,preview,inputs_chars,evidence_chars,refusal)
            VALUES (?,'aaaa0001','$origin','1','$approval','principal','h','analista','entregar','hard','a',1,'running','$approval','',0,0,NULL)`,
        )
        .run(agent.id);
    store.database.prepare("INSERT INTO child_work VALUES (?,'aaaa0001','{}','reserved')").run(agent.id);
    store.statusSent(agent.id, "$approval", "approval", "$status", "Trabalhando · 30 s", Date.now() - 60_000);
    const matrix = sink();
    const board = new StatusBoard(agent.id, store, matrix);
    // Classified before the device starts: the approval will resume, so nothing to edit.
    board.capture();
    // The local turn dispatches the child before a delayed reconciliation runs.
    store.database.prepare("UPDATE child_work SET phase='dispatch'").run();
    board.reconcile();
    await board.idle();
    assert.deepEqual(matrix.sent, []);
    assert.equal(store.turnStatus(agent.id, "$approval")?.state, "working");
    // The same holds for a status the startup reading would edit but this process now runs.
    store.database.prepare("UPDATE child_work SET phase='reserved'").run();
    store.database.prepare("UPDATE delegations SET state='failed',refusal='execution_lost'").run();
    board.capture();
    board.begin("$approval", "approval").stop();
    board.reconcile();
    await board.idle();
    assert.deepEqual(matrix.sent, []);
});

void test("status: one edit per text across reconciliations, the same transaction on retry, 10 s before the final text", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
    const { store, agent } = storeFixture(t);
    store.admit(agent, "$turn", "oi");
    store.beginExecution("$turn");
    store.answer("$turn", "resposta");
    store.statusSent(agent.id, "$turn", "turn", "$status", "Trabalhando · 30 s", Date.now() - 60_000);
    // The first reconciliation loses the receipt of its edit; the second retries the same transaction.
    let lose = true;
    const first = sink({
        send: async () => {
            if (lose) {
                lose = false;
                throw new Error("receipt_lost");
            }
            return "$unused";
        },
    });
    const attempts: string[] = [];
    const record = (matrix: ReturnType<typeof sink>) => ({
        ...matrix,
        send: async (transaction: string, encrypted: unknown) => {
            attempts.push(transaction);
            return matrix.send(transaction, encrypted);
        },
    });
    for (const matrix of [first, sink(), sink()]) {
        const board = new StatusBoard(agent.id, store, record(matrix));
        board.capture();
        board.reconcile();
        await board.idle();
    }
    // Lost, retried with the same transaction, and no third edit of the same text.
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0], attempts[1]);
    assert.equal(store.turnStatus(agent.id, "$turn")?.sent_text, statusTexts.answered);
    // A final text right after an edit waits for the 10 s interval.
    const matrix = sink();
    const board = new StatusBoard(agent.id, store, matrix);
    const observer = board.begin("$next", "turn");
    store.admit(agent, "$next", "oi");
    store.beginExecution("$next");
    observer.toolStarted("read_file");
    await board.idle();
    t.mock.timers.tick(2_000);
    observer.stop();
    store.answer("$next", "resposta");
    store.beginDelivery("$next");
    store.delivered("$next");
    observer.end();
    await board.idle();
    assert.equal(matrix.sent.length, 1);
    t.mock.timers.tick(8_000);
    await board.idle();
    assert.deepEqual(texts(matrix.sent), [
        "Trabalhando · 0 s · ferramenta: read_file · 1 ferramenta",
        "Concluído · 2 s · 1 ferramenta",
    ]);
});

void test("status off (default): no status is ever encrypted, in long, tool or recovered turns; orphans stay as they are", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const encrypted: (string | undefined)[] = [];
    const f = managerFixture(
        t,
        undefined,
        async (content) => {
            encrypted.push(content.msgtype);
            return content;
        },
        false,
        false,
    );
    // A status left working by an earlier run with the status on, whose turn has since been delivered.
    f.store.admit(f.agent, "$old", "pedido antigo");
    f.store.beginExecution("$old");
    f.store.answer("$old", "resposta antiga");
    f.store.beginDelivery("$old");
    f.store.delivered("$old");
    f.store.statusSent(f.agent.id, "$old", "turn", "$old-status", "Trabalhando · 30 s", Date.now() - 60_000);
    f.faux.setResponses([
        // A turn longer than the 20 s threshold.
        async () => {
            await new Promise((resolve) => setTimeout(resolve, 25_000));
            return fauxAssistantMessage("resposta longa");
        },
        fauxAssistantMessage(fauxToolCall("restart_machine", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage("resposta da ferramenta"),
    ]);
    const bot = await f.manager.recover(f.agent);
    f.emit("$long", "demore");
    const drained = f.manager.drain(f.agent, bot);
    for (let i = 0; i < 60 && !f.log.includes("answer:resposta longa"); i++) {
        t.mock.timers.tick(1_000);
        await flush();
    }
    await drained;
    f.emit("$tool", "reinicie a máquina");
    await f.manager.drain(f.agent, bot);
    for (let i = 0; i < 30; i++) {
        t.mock.timers.tick(1_000);
        await flush();
    }
    assert.deepEqual(
        f.log.filter((entry) => !entry.startsWith("typing:")),
        ["answer:resposta longa", "answer:resposta da ferramenta"],
    );
    assert.ok(!encrypted.includes("m.notice"));
    assert.equal(f.store.workingStatuses(f.agent.id).length, 1);
    assert.equal(f.store.turnStatus(f.agent.id, "$old")?.sent_text, "Trabalhando · 30 s");
    assert.equal(f.store.turnStatus(f.agent.id, "$long"), undefined);
    assert.equal(f.store.turnStatus(f.agent.id, "$tool"), undefined);
});

void test("typing: after an uncertain request the audience is checked again after the clearing false, before any true", async () => {
    const calls: boolean[] = [];
    let fail = true;
    let allowed = true;
    let checks = 0;
    const queue = new TypingQueue(async (typing) => {
        calls.push(typing);
        if (fail) {
            fail = false;
            throw new Error("ETIMEDOUT");
        }
        // Access is revoked while the clearing false is in flight.
        if (!typing) allowed = false;
    });
    const authorize = async (): Promise<void> => {
        checks += 1;
        if (!allowed) throw new Error("room_access_revoked");
    };
    queue.begin(authorize);
    await queue.idle();
    assert.deepEqual(calls, [true]);
    // The next turn starts after the uncertain true.
    const end = queue.begin(authorize);
    await queue.idle();
    end();
    await queue.idle();
    assert.equal(checks, 2);
    assert.ok(!calls.slice(1).includes(true), JSON.stringify(calls));
});

void test("store: a turn_status upgrade interrupted after its first column is completed on the next open", (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "turn-status-schema-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "agents.sqlite");
    new AgentStore(file).close();
    // The first version of the table, then only the first ALTER committed.
    const db = new DatabaseSync(file);
    db.exec(`DROP TABLE turn_status; CREATE TABLE turn_status (
        agent_id TEXT NOT NULL, event_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('turn','approval')),
        status_event_id TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'working' CHECK(state IN ('working','final')), PRIMARY KEY(agent_id,event_id));
        ALTER TABLE turn_status ADD COLUMN sent_text TEXT;`);
    db.close();
    const store = new AgentStore(file);
    t.after(() => store.close());
    const columns = store.database
        .prepare("SELECT name FROM pragma_table_info('turn_status')")
        .all()
        .map((row) => row.name);
    for (const name of ["sent_text", "pending_seq", "pending_text", "edited_at"])
        assert.ok(columns.includes(name), name);
    store.statusSent("agent", "$turn", "turn", "$status", "Trabalhando · 30 s", 1);
    assert.equal(store.reserveStatusEdit("agent", "$turn", "Concluído"), 1);
});

void test("status: an edit whose receipt was lost still counts for the 10 s interval", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
    const { store, agent } = storeFixture(t);
    store.admit(agent, "$turn", "oi");
    store.beginExecution("$turn");
    store.answer("$turn", "resposta");
    store.statusSent(agent.id, "$turn", "turn", "$status", "Trabalhando · 30 s", Date.now() - 60_000);
    const attempts: { at: number; text: string }[] = [];
    let lose = true;
    const matrix = sink({
        send: async (_transaction, encrypted) => {
            const content = encrypted as { "m.new_content": { body: string } };
            attempts.push({ at: Date.now(), text: content["m.new_content"].body });
            if (lose) {
                lose = false;
                throw new Error("receipt_lost");
            }
            return "$edit";
        },
    });
    const board = new StatusBoard(agent.id, store, matrix);
    board.capture();
    board.reconcile();
    await board.idle();
    assert.deepEqual(attempts, [{ at: 1_000_000, text: statusTexts.answered }]);
    // The answer goes out two seconds later; the final text waits for the interval since that attempt.
    t.mock.timers.tick(2_000);
    store.beginDelivery("$turn");
    store.delivered("$turn");
    board.settle("$turn");
    await board.idle();
    assert.equal(attempts.length, 1);
    t.mock.timers.tick(8_000);
    await board.idle();
    assert.deepEqual(attempts.at(-1), { at: 1_010_000, text: statusTexts.delivered });
});
