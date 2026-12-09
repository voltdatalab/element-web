/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { downgradeTurns, recoveryCounts } from "./turnRecovery.ts";
import { AgentStore } from "./store.ts";
import type { DelegationRequest } from "./delegationTypes.ts";

void test("creation retry recovers the same private agent and rejects a changed payload", () => {
    const store = new AgentStore(":memory:");
    try {
        const first = store.create("@owner:test", "key", "Analista", "Pesquisa");
        assert.equal(store.create("@owner:test", "key", "Analista", "Pesquisa").id, first.id);
        assert.throws(() => store.create("@owner:test", "key", "Outro", "Pesquisa"), /request_conflict/);
        assert.notEqual(store.create("@other:test", "key", "Analista", "Pesquisa").id, first.id);
        assert.equal(store.all().length, 2);
    } finally {
        store.close();
    }
});

void test("adding room access preserves the legacy DM queue without importing any row into a shared scope", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-legacy-store-"));
    const filename = path.join(dir, "agents.sqlite");
    const legacy = new DatabaseSync(filename);
    legacy.exec(`
        CREATE TABLE agents (id TEXT PRIMARY KEY,owner TEXT,request_key TEXT,name TEXT,description TEXT,
            status TEXT,password TEXT,bot_token TEXT,room_id TEXT,UNIQUE(owner,request_key));
        CREATE TABLE messages (event_id TEXT PRIMARY KEY,agent_id TEXT,body TEXT,answer TEXT,delivered INTEGER DEFAULT 0);
        INSERT INTO agents VALUES ('agent','@owner:test','key','Agent','','ready','','test-only','!private:test');
        INSERT INTO messages VALUES ('$private','agent','PRIVATE_SENTINEL','private answer',0);
    `);
    legacy.close();
    let store = new AgentStore(filename);
    try {
        assert.deepEqual(store.pending("agent"), []);
        assert.equal(store.database.prepare("SELECT body FROM messages").get()?.body, "PRIVATE_SENTINEL");
        assert.equal(
            store.database.prepare("SELECT classification FROM turn_recovery_counts").get()?.classification,
            "delivery_uncertain",
        );
        assert.deepEqual(store.grants("agent"), []);
        assert.equal(store.database.prepare("SELECT COUNT(*) AS count FROM room_turns").get()?.count, 0);
        store.close();
        store = new AgentStore(filename);
        assert.equal(store.pending("agent").length, 0);
        assert.equal(store.get("agent")?.room_id, "!private:test");
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("partial provisioning and admitted messages survive a service restart", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-store-"));
    let store = new AgentStore(path.join(dir, "agents.sqlite"));
    try {
        const agent = store.create("@owner:test", "request", "Analista", "");
        store.token(agent.id, "test-only-token");
        store.room(agent.id, "!dm:test");
        store.admit(agent, "$event", "Olá");
        store.admit(agent, "$event", "Olá");
        assert.ok(store.beginExecution("$event"));
        store.answer("$event", "Resposta confirmada");
        store.close();
        store = new AgentStore(path.join(dir, "agents.sqlite"));
        assert.equal(store.get(agent.id)?.password, "");
        assert.equal(store.get(agent.id)?.room_id, "!dm:test");
        assert.deepEqual(
            store.pending(agent.id).map((row) => ({ ...row })),
            [{ event_id: "$event", body: "Olá", answer: "Resposta confirmada" }],
        );
        assert.ok(store.beginDelivery("$event"));
        store.delivered("$event");
        assert.deepEqual(store.pending(agent.id), []);
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("artifact outbox survives reopening and never republishes a replayed call", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-artifacts-"));
    const file = { path: "report.txt", content: "Persisted file", sha256: "verified-in-client" };
    let store = new AgentStore(path.join(dir, "agents.sqlite"));
    try {
        const agent = store.create("owner", "key", "name", "");
        store.admit(agent, "$msg", "request");
        assert.ok(store.beginExecution("$msg"));
        store.answer("$msg", "answer");
        store.artifact(agent.id, "call-1", "$msg", file);
        store.artifact(agent.id, "call-1", "$msg", file);
        assert.deepEqual(store.pendingArtifacts("agent-2", "$msg"), []);
        assert.equal(store.pendingArtifacts(agent.id, "$msg").length, 1);
        assert.throws(
            () => store.artifact(agent.id, "call-1", "$msg", { ...file, sha256: "changed" }),
            /artifact_conflict/,
        );
        assert.ok(store.beginArtifact(agent.id, "call-1", "$msg"));
        store.artifactMedia(agent.id, "call-1", '{"url":"mxc://lab/file"}');
        store.close();
        store = new AgentStore(path.join(dir, "agents.sqlite"));
        assert.equal(store.pendingArtifacts(agent.id, "$msg")[0].media_json, '{"url":"mxc://lab/file"}');
        assert.ok(store.beginArtifact(agent.id, "call-1", "$msg"));
        store.artifactDelivered(agent.id, "call-1");
        store.artifact(agent.id, "call-1", "$msg", file);
        assert.deepEqual(store.pendingArtifacts(agent.id, "$msg"), []);
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
void test("downgrade gates old startup and reverses only a drained store", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "turn-downgrade-"));
    const file = path.join(dir, "agents.sqlite");
    try {
        let store = new AgentStore(file);
        const agent = store.create("owner", "key", "agent", "");
        store.admit(agent, "$id", "PRIVATE");
        store.beginExecution("$id");
        store.answer("$id", "PRIVATE ANSWER");
        store.close();
        assert.deepEqual(
            recoveryCounts(dir).map((r) => ({ ...r })),
            [{ scope: "dm", classification: "resumable", total: 1 }],
        );
        await assert.rejects(downgradeTurns(dir), /turns_not_drained/);
        const legacy = new DatabaseSync(file);
        assert.throws(() => legacy.prepare("UPDATE agents SET status='preparing'").run(), /turn_recovery_writer/);
        legacy.close();
        store = new AgentStore(file);
        store.beginDelivery("$id");
        store.close();
        await assert.rejects(downgradeTurns(dir), /turns_not_drained/);
        store = new AgentStore(file);
        store.delivered("$id");
        store.close();
        await downgradeTurns(dir);
        const old = new DatabaseSync(file);
        assert.equal(old.prepare("UPDATE agents SET status='preparing'").run().changes, 1);
        assert.equal(old.prepare("SELECT 1 FROM messages WHERE delivered=0").get(), undefined);
        assert.equal(
            old.prepare("SELECT 1 FROM pragma_table_info('artifacts') WHERE name='event_id'").get(),
            undefined,
        );
        old.close();
        store = new AgentStore(file);
        assert.equal(store.pending(agent.id).length, 0);
        store.close();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
void test("legacy rows without dispatch fences migrate conservatively without touching their payloads", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "turn-legacy-"));
    const file = path.join(dir, "agents.sqlite");
    try {
        new AgentStore(file).close();
        await downgradeTurns(dir);
        const legacy = new DatabaseSync(file);
        legacy.exec(`INSERT INTO messages VALUES ('d','a','original',NULL,0),('answered','a','q','answer',0);
            INSERT INTO artifacts VALUES ('call','a','f','content','sha',NULL,0);
            INSERT INTO room_turns VALUES ('a','r','room',1,'sender','body',NULL,'pending',NULL),
                ('a','ready','room',1,'sender','body','reply','pending',NULL),
                ('a','sending','room',1,'sender','body','reply','sending','cipher');
            INSERT INTO room_controls VALUES ('a','ack','room',1,'help','ack',0)`);
        legacy.close();
        for (let i = 0; i < 2; i++) {
            const store = new AgentStore(file);
            const counts = Object.fromEntries(
                recoveryCounts(dir).map((r) => [`${r.scope}:${r.classification}`, r.total]),
            );
            assert.deepEqual(counts, {
                "dm:execution_lost": 1,
                "dm:delivery_uncertain": 1,
                "artifact:delivery_uncertain": 1,
                "room:resumable": 1,
                "room:execution_lost": 1,
                "room:delivery_uncertain": 1,
                "control:delivery_uncertain": 1,
            });
            assert.deepEqual(store.pending("a"), []);
            assert.equal(
                store.database.prepare("SELECT body FROM messages WHERE event_id='d'").get()?.body,
                "original",
            );
            store.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

function delegationRequest(overrides: Partial<DelegationRequest> = {}): DelegationRequest {
    return {
        agentId: "agent-1",
        id: "aaaa0001",
        requestEventId: "$turn",
        taskId: "task-1",
        factoryId: "principal",
        factoryHash: "f".repeat(64),
        role: "analista",
        station: "executar",
        modelTier: "hard",
        argsSha256: "a".repeat(64),
        needsOwner: false,
        preview: "Resumir o material",
        inputsChars: 18,
        evidenceChars: 15,
        maxChildrenPerRequest: 2,
        maxParallelChildren: 1,
        ...overrides,
    };
}

void test("delegation records are idempotent per call and enforce per-request and parallel limits", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-delegations-"));
    let store = new AgentStore(path.join(dir, "agents.sqlite"));
    try {
        const first = store.claimDelegation(delegationRequest());
        assert.equal(first.kind, "run");
        assert.equal(store.claimDelegation(delegationRequest()).kind, "run");
        assert.equal(store.delegations("agent-1").length, 1);
        assert.deepEqual(store.claimDelegation(delegationRequest({ argsSha256: "b".repeat(64) })), {
            kind: "refused",
            code: "delegation_conflict",
        });
        // A second child of the same turn waits for the running one: the parallel limit is 1 here.
        assert.deepEqual(store.claimDelegation(delegationRequest({ id: "aaaa0002", taskId: "task-2" })), {
            kind: "refused",
            code: "max_parallel_children",
        });
        store.delegationChild("agent-1", "aaaa0001", "conversation-1");
        store.delegationChild("agent-1", "aaaa0001", "conversation-1");
        assert.throws(() => store.delegationChild("agent-1", "aaaa0001", "conversation-2"), /delegation_conflict/);
        assert.equal(store.finishDelegation("agent-1", "aaaa0001", "done"), true);
        assert.equal(store.finishDelegation("agent-1", "aaaa0001", "failed"), false);
        store.close();
        store = new AgentStore(path.join(dir, "agents.sqlite"));
        assert.equal(store.delegation("agent-1", "aaaa0001")?.state, "done");
        assert.equal(store.delegation("agent-1", "aaaa0001")?.child_conversation_id, "conversation-1");
        assert.equal(store.claimDelegation(delegationRequest({ id: "aaaa0002", taskId: "task-2" })).kind, "run");
        store.finishDelegation("agent-1", "aaaa0002", "done");
        assert.deepEqual(store.claimDelegation(delegationRequest({ id: "aaaa0003", taskId: "task-3" })), {
            kind: "refused",
            code: "max_children_per_request",
        });
        assert.equal(store.delegations("agent-1").length, 2);
        assert.equal(
            store.claimDelegation(delegationRequest({ id: "aaaa0003", taskId: "task-3", requestEventId: "$next" }))
                .kind,
            "run",
        );
        assert.equal(store.delegations("agent-2").length, 0);
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("owner approval moves only an awaiting delegation and admits one synthetic turn per event", () => {
    const store = new AgentStore(":memory:");
    try {
        const agent = store.create("@owner:test", "key", "Orquestrador", "");
        const request = delegationRequest({ agentId: agent.id, needsOwner: true });
        const pending = store.claimDelegation(request);
        assert.equal(pending.kind, "awaiting_owner");
        assert.equal(store.claimDelegation(request).kind, "awaiting_owner");
        assert.deepEqual(
            store.awaitingDelegations(agent.id, "$turn").map((row) => row.id),
            ["aaaa0001"],
        );
        const message = (outcome: string) =>
            outcome === "applied"
                ? { body: "O dono aprovou a delegação aaaa0001", answer: null }
                : { body: "!clawdia aprovar aaaa0001", answer: "Não está aguardando aprovação." };
        assert.deepEqual(
            store.delegationCommand(agent.id, "$approve", "approve", "aaaa0001", "f".repeat(64), message),
            {
                outcome: "applied",
                previous: "awaiting_owner",
            },
        );
        assert.deepEqual(
            store.delegationCommand(agent.id, "$approve", "approve", "aaaa0001", "f".repeat(64), message),
            {
                outcome: "duplicate",
            },
        );
        assert.deepEqual(
            store.pending(agent.id).map((row) => ({ ...row })),
            [{ event_id: "$approve", body: "O dono aprovou a delegação aaaa0001", answer: null }],
        );
        assert.equal(store.delegation(agent.id, "aaaa0001")?.state, "approved");
        assert.equal(store.delegation(agent.id, "aaaa0001")?.approval_event_id, "$approve");
        assert.deepEqual(store.awaitingDelegations(agent.id, "$turn"), []);
        // A second approval event finds nothing awaiting and gets a fixed reply instead of a model turn.
        assert.deepEqual(store.delegationCommand(agent.id, "$again", "approve", "aaaa0001", "f".repeat(64), message), {
            outcome: "rejected",
            previous: "approved",
        });
        assert.equal(
            store.pending(agent.id).find((m) => m.event_id === "$again")?.answer,
            "Não está aguardando aprovação.",
        );
        // A later call with the same arguments claims the approval; other arguments are a new delegation.
        const other = store.claimDelegation({
            ...request,
            id: "bbbb0001",
            taskId: "task-9",
            argsSha256: "c".repeat(64),
        });
        assert.equal(other.kind, "awaiting_owner");
        const claimed = store.claimDelegation({
            ...request,
            id: "cccc0001",
            taskId: "task-2",
            requestEventId: "$approve",
        });
        assert.equal(claimed.kind, "run");
        assert.equal(claimed.kind === "run" && claimed.delegation.id, "aaaa0001");
        assert.equal(store.delegation(agent.id, "aaaa0001")?.task_id, "task-2");
        assert.equal(store.delegation(agent.id, "cccc0001"), undefined);
        const again = store.claimDelegation({ ...request, id: "dddd0001", taskId: "task-3", requestEventId: "$x" });
        assert.equal(again.kind, "awaiting_owner");
    } finally {
        store.close();
    }
});

void test("cancelling aborts any live delegation for good and reports a running one", () => {
    const store = new AgentStore(":memory:");
    try {
        const agent = store.create("@owner:test", "key", "Orquestrador", "");
        const message = (outcome: string) => ({ body: "!clawdia cancelar", answer: `cancel:${outcome}` });
        store.claimDelegation(delegationRequest({ agentId: agent.id, needsOwner: true }));
        assert.deepEqual(store.delegationCommand(agent.id, "$cancel", "cancel", "aaaa0001", "f".repeat(64), message), {
            outcome: "applied",
            previous: "awaiting_owner",
        });
        assert.deepEqual(
            store.delegationCommand(agent.id, "$approve", "approve", "aaaa0001", "f".repeat(64), message),
            {
                outcome: "rejected",
                previous: "aborted",
            },
        );
        assert.equal(store.delegation(agent.id, "aaaa0001")?.state, "aborted");
        assert.deepEqual(store.claimDelegation(delegationRequest({ agentId: agent.id, needsOwner: true })), {
            kind: "refused",
            code: "delegation_aborted",
        });
        store.claimDelegation(delegationRequest({ agentId: agent.id, id: "bbbb0001", taskId: "task-2" }));
        assert.deepEqual(store.delegationCommand(agent.id, "$stop", "cancel", "bbbb0001", "f".repeat(64), message), {
            outcome: "applied",
            previous: "running",
        });
        assert.equal(store.finishDelegation(agent.id, "bbbb0001", "done"), false);
        assert.deepEqual(
            store.claimDelegation(delegationRequest({ agentId: agent.id, id: "bbbb0001", taskId: "task-2" })),
            {
                kind: "refused",
                code: "delegation_aborted",
            },
        );
        assert.deepEqual(store.delegationCommand(agent.id, "$unknown", "cancel", "ffff0000", "f".repeat(64), message), {
            outcome: "rejected",
        });
        assert.deepEqual(
            store.pending(agent.id).map((row) => row.answer),
            ["cancel:applied", "cancel:rejected", "cancel:applied", "cancel:rejected"],
        );
    } finally {
        store.close();
    }
});

void test("the delegation tables are added without touching existing rows", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-delegation-migration-"));
    const filename = path.join(dir, "agents.sqlite");
    let store = new AgentStore(filename);
    try {
        const agent = store.create("@owner:test", "key", "Agente", "");
        store.admit(agent, "$event", "Olá");
        const before = store.database.prepare("SELECT sql FROM sqlite_schema WHERE name='messages'").get();
        store.close();
        store = new AgentStore(filename);
        assert.deepEqual(store.database.prepare("SELECT sql FROM sqlite_schema WHERE name='messages'").get(), before);
        assert.equal(store.pending(agent.id).length, 1);
        const tables = store.database
            .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'delegation%' ORDER BY name")
            .all()
            .map((row) => row.name);
        assert.deepEqual(tables, ["delegation_commands", "delegations"]);
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("round 2: resuming under another factory hash refuses the delegation for good", () => {
    const store = new AgentStore(":memory:");
    try {
        const agent = store.create("@owner:test", "key", "Orquestrador", "");
        store.claimDelegation(delegationRequest({ agentId: agent.id }));
        const changed = "e".repeat(64);
        assert.deepEqual(store.claimDelegation(delegationRequest({ agentId: agent.id, factoryHash: changed })), {
            kind: "refused",
            code: "factory_changed",
        });
        assert.equal(store.delegation(agent.id, "aaaa0001")?.state, "refused");
        assert.equal(store.delegation(agent.id, "aaaa0001")?.refusal, "factory_changed");
        // Even the original version cannot bring it back, and it no longer holds a parallel slot.
        assert.deepEqual(store.claimDelegation(delegationRequest({ agentId: agent.id })), {
            kind: "refused",
            code: "factory_changed",
        });
        assert.equal(
            store.claimDelegation(delegationRequest({ agentId: agent.id, id: "bbbb0001", taskId: "task-2" })).kind,
            "run",
        );
        const owner = delegationRequest({ agentId: agent.id, id: "cccc0001", taskId: "task-3", needsOwner: true });
        store.claimDelegation({ ...owner, argsSha256: "c".repeat(64), requestEventId: "$owner" });
        const message = () => ({ body: "x", answer: null });
        store.delegationCommand(agent.id, "$approve", "approve", "cccc0001", "f".repeat(64), message);
        store.finishDelegation(agent.id, "bbbb0001", "done");
        assert.deepEqual(
            store.claimDelegation({
                ...owner,
                id: "dddd0001",
                taskId: "task-4",
                argsSha256: "c".repeat(64),
                requestEventId: "$approve",
                factoryHash: changed,
            }),
            { kind: "refused", code: "factory_changed" },
        );
        assert.equal(store.delegation(agent.id, "cccc0001")?.state, "refused");
        assert.equal(store.delegation(agent.id, "cccc0001")?.task_id, "task-4");
        assert.deepEqual(
            store.delegationCommand(agent.id, "$cancel", "cancel", "cccc0001", "f".repeat(64), message).outcome,
            "rejected",
        );
    } finally {
        store.close();
    }
});

void test("round 2: an owner command naming another agent's delegation changes nothing", () => {
    const store = new AgentStore(":memory:");
    try {
        const mine = store.create("@owner:test", "mine", "Orquestrador", "");
        const theirs = store.create("@other:test", "theirs", "Outro", "");
        store.claimDelegation(delegationRequest({ agentId: theirs.id, needsOwner: true }));
        store.claimDelegation(delegationRequest({ agentId: theirs.id, id: "bbbb0001", taskId: "task-2" }));
        const message = (outcome: string) => ({ body: "cmd", answer: outcome });
        assert.deepEqual(store.delegationCommand(mine.id, "$a", "approve", "aaaa0001", "f".repeat(64), message), {
            outcome: "rejected",
        });
        assert.deepEqual(store.delegationCommand(mine.id, "$c", "cancel", "bbbb0001", "f".repeat(64), message), {
            outcome: "rejected",
        });
        assert.equal(store.delegation(theirs.id, "aaaa0001")?.state, "awaiting_owner");
        assert.equal(store.delegation(theirs.id, "bbbb0001")?.state, "running");
        assert.deepEqual(store.pending(theirs.id), []);
        assert.deepEqual(
            store.pending(mine.id).map((row) => row.answer),
            ["rejected", "rejected"],
        );
    } finally {
        store.close();
    }
});

void test("round 3: claiming an approved delegation respects the parallel limit", () => {
    const store = new AgentStore(":memory:");
    try {
        const agent = store.create("@owner:test", "key", "Orquestrador", "");
        const message = () => ({ body: "x", answer: null });
        store.claimDelegation(delegationRequest({ agentId: agent.id, needsOwner: true }));
        store.delegationCommand(agent.id, "$approve", "approve", "aaaa0001", "f".repeat(64), message);
        store.claimDelegation(
            delegationRequest({ agentId: agent.id, id: "bbbb0001", taskId: "busy", argsSha256: "b".repeat(64) }),
        );
        assert.deepEqual(
            store.claimDelegation(
                delegationRequest({
                    agentId: agent.id,
                    id: "cccc0001",
                    taskId: "task-2",
                    requestEventId: "$approve",
                    needsOwner: true,
                }),
            ),
            { kind: "refused", code: "max_parallel_children" },
        );
        assert.equal(store.delegation(agent.id, "aaaa0001")?.state, "approved");
    } finally {
        store.close();
    }
});

void test("round 3: notices list only the delegations of the asked turn", () => {
    const store = new AgentStore(":memory:");
    try {
        const agent = store.create("@owner:test", "key", "Orquestrador", "");
        store.claimDelegation(delegationRequest({ agentId: agent.id, needsOwner: true, requestEventId: "$m1" }));
        store.claimDelegation(
            delegationRequest({
                agentId: agent.id,
                id: "bbbb0001",
                taskId: "task-2",
                needsOwner: true,
                requestEventId: "$m2",
            }),
        );
        assert.deepEqual(
            store.awaitingDelegations(agent.id, "$m1").map((row) => row.id),
            ["aaaa0001"],
        );
        assert.deepEqual(
            store.awaitingDelegations(agent.id, "$m2").map((row) => row.id),
            ["bbbb0001"],
        );
    } finally {
        store.close();
    }
});
void test("upgrading preserves old IDs and recovers only outstanding legacy notices", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "approval-upgrade-"));
    const file = path.join(dir, "agents.sqlite");
    let store = new AgentStore(file);
    try {
        const agent = store.create("@owner:test", "key", "Agent", "");
        const request = delegationRequest({ agentId: agent.id, needsOwner: true, preview: "LEGACY_PRIVATE" });
        store.admit(agent, request.requestEventId, "first");
        store.claimDelegation(request);
        store.beginExecution(request.requestEventId);
        store.answer(request.requestEventId, "done");
        store.beginDelivery(request.requestEventId);
        store.delivered(request.requestEventId);
        store.admit(agent, "$other", "second");
        store.claimDelegation({ ...request, id: "bbbb0001", requestEventId: "$other", taskId: "other" });
        store.database.exec("DROP TABLE owner_notices");
        store.close();
        store = new AgentStore(file);
        assert.equal(store.nextOwnerNotice(agent.id)?.delegation_id, "bbbb0001");
        store.ownerNoticeDelivered(agent.id, "$other", "bbbb0001", "request");
        assert.equal(store.nextOwnerNotice(agent.id), undefined);
        const reply = () => ({ body: "resume", answer: null });
        store.delegationCommand(agent.id, "$approve", "approve", request.id, request.factoryHash, reply);
        // Identical briefs do not transfer approval to a different task or another Matrix turn.
        assert.equal(
            store.claimDelegation({ ...request, id: "cccc0001", taskId: "unrelated", requestEventId: "$later" }).kind,
            "awaiting_owner",
        );
        assert.equal(store.delegation(agent.id, request.id)?.state, "approved");
        assert.equal(store.claimDelegation({ ...request, taskId: "approved", requestEventId: "$approve" }).kind, "run");
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("a reserved DM or room turn keeps the Pi file that ran it across restarts", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "turn-pi-file-"));
    const file = path.join(dir, "agents.sqlite");
    try {
        let store = new AgentStore(file);
        const agent = store.create("owner", "key", "agent", "");
        store.admit(agent, "$dm", "body");
        assert.ok(store.beginExecution("$dm", "pi-anthropic.sqlite"));
        assert.equal(store.beginExecution("$dm", "pi.sqlite"), false);
        store.database
            .prepare("INSERT INTO room_grants (agent_id,room_id,revision,state,audience_json) VALUES (?,?,?,?,?)")
            .run(agent.id, "!room:test", 1, "active", "[]");
        const grant = store.grant(agent.id, "!room:test")!;
        store.admitRoom(grant, "$room", "@sender:test", "body");
        assert.ok(store.beginRoomExecution(store.roomTurns(grant)[0], "pi-anthropic.sqlite"));
        // An unknown file name is refused and leaves the message unclaimed.
        store.admit(agent, "$bad", "body");
        assert.throws(() => store.beginExecution("$bad", "../pi.sqlite"), /CHECK constraint/);
        assert.equal(store.pending(agent.id).length, 1);
        store.close();
        store = new AgentStore(file);
        assert.deepEqual(
            store.interruptedMessages(agent.id).map((row) => ({ ...row })),
            [{ event_id: "$dm", body: "body", pi_file: "pi-anthropic.sqlite" }],
        );
        assert.equal(store.roomTurns(grant, "execution_lost")[0].pi_file, "pi-anthropic.sqlite");
        store.close();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
