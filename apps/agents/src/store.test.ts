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
