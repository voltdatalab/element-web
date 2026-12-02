/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SimpleFsStorageProvider } from "matrix-bot-sdk";
import { lock } from "proper-lockfile";
import { loadFactory } from "./FactoryManifest.ts";
import type { AgentMatrixClient } from "./AgentMatrixClient.ts";
import type { AgentManager } from "./matrix.ts";
import { AgentStore } from "./store.ts";
import { AgentSyncStorage, readMatrixFile, writeMatrixFile, type MatrixFileIo } from "./syncCursor.ts";
import { exportMark, syncExport, syncImport } from "./turnRecovery.ts";

const OWNER = "@owner:test";
const DM = "!dm:test";

function state(t: { after: (fn: () => void) => void }): { dir: string; store: AgentStore; agentId: string } {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "sync-cursor-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const agent = store.create(OWNER, "key", "Agent", "");
    store.token(agent.id, "fixture");
    store.room(agent.id, DM);
    fs.mkdirSync(path.join(dir, agent.id));
    return { dir, store, agentId: agent.id };
}

void test("matrix.json is replaced atomically: a partial write with ENOSPC keeps the previous file, and a truncated file never stops a device with a saved cursor", (t) => {
    const { dir, store, agentId } = state(t);
    t.after(() => store.close());
    const file = path.join(dir, agentId, "matrix.json");
    writeMatrixFile(file, { syncToken: "c0", filter: null, kvStore: {} });
    const before = fs.readFileSync(file, "utf8");
    // The disk fills halfway through the write.
    const full: MatrixFileIo = {
        openSync: fs.openSync,
        writeSync: (fd, data) => {
            fs.writeSync(fd, data.subarray(0, Math.floor(data.length / 2)));
            throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        },
        fsyncSync: fs.fsyncSync,
        closeSync: fs.closeSync,
        renameSync: fs.renameSync,
        unlinkSync: fs.unlinkSync,
    };
    assert.throws(() => writeMatrixFile(file, { syncToken: "c1", filter: null, kvStore: {} }, full), /no space/u);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["matrix.json"]);
    // The mirror after a saved cursor fails the same way: the cursor is in agents.sqlite, the file stays whole.
    const storage = new AgentSyncStorage(file, store, agentId, full);
    storage.setSyncToken("c1");
    assert.equal(store.syncCursor(agentId), "c1");
    assert.equal(fs.readFileSync(file, "utf8"), before);
    // A file truncated by an earlier writer: with a cursor in agents.sqlite the device still starts, with a warning.
    fs.writeFileSync(file, before.slice(0, 10));
    const warnings: string[] = [];
    t.mock.method(console, "error", (...parts: unknown[]) => void warnings.push(parts.join(" ")));
    const reopened = new AgentSyncStorage(file, store, agentId);
    assert.equal(reopened.getSyncToken(), "c1");
    assert.deepEqual(warnings, ["matrix_json_unreadable"]);
    // The next mirror replaces the unreadable file.
    reopened.mirror("c2");
    assert.equal(readMatrixFile(file)?.syncToken, "c2");
    // Without a saved cursor the file is the only cursor: an unreadable one refuses to start.
    const other = store.create(OWNER, "other", "Other", "");
    fs.mkdirSync(path.join(dir, other.id));
    const broken = path.join(dir, other.id, "matrix.json");
    fs.writeFileSync(broken, "{");
    assert.throws(() => new AgentSyncStorage(broken, store, other.id), /matrix_json_unreadable/u);
});

void test("rollback: sync-export lets :7 apply a new owner refusal; sync-import resumes this binary from the cursor :7 advanced", async (t) => {
    const { dir, store, agentId } = state(t);
    const factory = await loadFactory(path.join(import.meta.dirname, "factories"), "principal");
    // This binary finished c1 (sync and owner cursors together); the matrix.json copy stayed at c0.
    store.finishSync(agentId, "c1", () => store.ownerSync(agentId, "c1"));
    writeMatrixFile(path.join(dir, agentId, "matrix.json"), { syncToken: "c0", filter: null, kvStore: {} });
    store.close();
    // Offline only: refused while the service holds its lock.
    const release = await lock(dir, {
        realpath: true,
        lockfilePath: path.join(dir, "writer.lock"),
        retries: 0,
        stale: 10_000,
    });
    await assert.rejects(syncExport(dir));
    await release();
    assert.equal(await syncExport(dir), 1);
    assert.equal(readMatrixFile(path.join(dir, agentId, "matrix.json"))?.syncToken, "c1");
    const exported = fs.statSync(path.join(dir, agentId, "matrix.json")).mtimeMs;
    // Production image :7, branch api/small-fixes-20261130.
    const root = path.resolve(import.meta.dirname, "../../..");
    const old = path.join(dir, "seven");
    fs.mkdirSync(old);
    const archive = execFileSync(
        "git",
        ["archive", "68dcd195b766f36199079d02565ddc333c3c3210", "apps/agents/src", "apps/agents/package.json"],
        { cwd: root },
    );
    execFileSync("tar", ["-xf", "-", "-C", old], { input: archive });
    const app = path.join(old, "apps/agents");
    fs.symlinkSync(path.resolve(import.meta.dirname, "../node_modules"), path.join(app, "node_modules"));
    const { AgentStore: OldStore } = await import(path.join(app, "src/store.ts"));
    const { AgentManager: OldManager } = await import(path.join(app, "src/matrix.ts"));
    const { AgentMatrixClient: OldClient } = await import(path.join(app, "src/AgentMatrixClient.ts"));
    const { PiConversation: OldPi } = await import(path.join(app, "src/pi.ts"));
    const { loadFactory: oldLoad } = await import(path.join(app, "src/FactoryManifest.ts"));
    const oldFactory = await oldLoad(path.join(app, "src/factories"), "principal");
    assert.equal(oldFactory.hash, factory.hash);
    const oldStore = new OldStore(path.join(dir, "agents.sqlite")) as AgentStore;
    // A delegation :7 left waiting for the owner, after the export.
    oldStore.claimDelegation({
        agentId,
        id: "aaaa0001",
        requestEventId: "$turn",
        taskId: "task-1",
        factoryId: factory.factory,
        factoryHash: factory.hash,
        role: "analista",
        station: "entregar",
        modelTier: "hard",
        argsSha256: "a".repeat(64),
        needsOwner: true,
        preview: "",
        inputsChars: 1,
        evidenceChars: 1,
        maxChildrenPerRequest: 4,
        maxParallelChildren: 2,
    });
    const agent = oldStore.get(agentId)!;
    const self = `@clawdia_${agentId.replaceAll("-", "")}:test`;
    t.mock.method(OldClient.prototype, "start", async function (this: AgentMatrixClient) {
        Object.defineProperty(this, "crypto", {
            value: {
                onRoomEvent: async () => {},
                updateSyncData: async () => {},
                isRoomEncrypted: async () => true,
                decryptRoomEvent: async (encrypted: { raw: { content: unknown } }) => ({
                    raw: { ...encrypted.raw, type: "m.room.message" },
                }),
                encryptRoomEvent: async (_room: string, _type: string, content: unknown) => content,
            },
        });
    });
    t.mock.method(OldClient.prototype, "doRequest", async (_method: string, endpoint: string) =>
        endpoint.endsWith("/joined_members") ? { joined: { [OWNER]: {}, [self]: {} } } : {},
    );
    t.mock.method(OldPi, "open", async () => ({ close: async () => {} }));
    const manager = new OldManager(
        {
            homeserver: "https://invalid.test",
            serverName: "test",
            adminToken: "",
            stateDir: dir,
            model: "faux-1",
            delegation: new Map([[agentId, oldFactory]]),
        },
        oldStore,
    ) as AgentManager;
    try {
        const bot = await manager.ensure(agent);
        // :7's first /sync from the exported cursor: continuous, not limited, with the owner's refusal.
        await Reflect.get(bot, "processSync").call(bot, {
            next_batch: "c2",
            rooms: {
                join: {
                    [DM]: {
                        timeline: {
                            limited: false,
                            events: [
                                {
                                    type: "m.room.encrypted",
                                    sender: OWNER,
                                    event_id: "$deny",
                                    content: { msgtype: "m.text", body: "!clawdia recusar aaaa0001" },
                                },
                            ],
                        },
                    },
                },
            },
        });
        // :7's own loop then saves the cursor in matrix.json.
        await new Promise((resolve) => setTimeout(resolve, 20));
        await (bot as AgentMatrixClient).storageProvider.setSyncToken("c2");
        assert.equal(oldStore.delegation(agentId, "aaaa0001")?.state, "aborted");
        assert.equal(oldStore.ownerCursor(agentId), "c2");
    } finally {
        await manager.close();
        oldStore.close();
    }
    assert.ok(fs.statSync(path.join(dir, agentId, "matrix.json")).mtimeMs > exported);
    // Back to this binary: the pending handoff takes the advanced cursor, coherent with :7's owner cursor.
    assert.deepEqual(await syncImport(dir), { imported: 1, kept: 0, replayed: 0, discontinuous: 0 });
    const back = new AgentStore(path.join(dir, "agents.sqlite"));
    t.after(() => back.close());
    assert.equal(back.syncCursor(agentId), "c2");
    assert.equal(new AgentSyncStorage(path.join(dir, agentId, "matrix.json"), back, agentId).getSyncToken(), "c2");
    // Repeated, the closed handoff changes nothing.
    back.finishSync(agentId, "c3", () => back.ownerSync(agentId, "c3"));
    assert.deepEqual(await syncImport(dir), { imported: 0, kept: 0, replayed: 0, discontinuous: 0 });
    assert.equal(back.syncCursor(agentId), "c3");
    // The command line prints counts only.
    const run = spawnSync(process.execPath, [path.join(import.meta.dirname, "turnRecovery.ts"), "sync-export", dir], {
        encoding: "utf8",
    });
    assert.equal(run.status, 0);
    assert.equal(run.stdout.trim(), '{"exported":1}');
    assert.equal(readMatrixFile(path.join(dir, agentId, "matrix.json"))?.syncToken, "c3");
});

/** A store with one agent whose cursor this binary saved, its owner cursor and matrix.json beside it. */
function saved(t: { after: (fn: () => void) => void }, cursor: string, json: string) {
    const s = state(t);
    s.store.finishSync(s.agentId, cursor, () => s.store.ownerSync(s.agentId, cursor));
    writeMatrixFile(path.join(s.dir, s.agentId, "matrix.json"), { syncToken: json, filter: null, kvStore: {} });
    s.store.close();
    return { ...s, json: path.join(s.dir, s.agentId, "matrix.json") };
}

function cursor(dir: string, agentId: string): string | null | undefined {
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    try {
        return store.syncCursor(agentId);
    } finally {
        store.close();
    }
}

void test("sync-import without an export refuses and changes nothing, even with a newer-looking matrix.json (restored store)", async (t) => {
    // A restore put agents.sqlite back at c2 with a matrix.json copy at c1 whose mtime the copy renewed.
    const { dir, agentId, json } = saved(t, "c2", "c1");
    const future = new Date(Date.now() + 3_600_000);
    fs.utimesSync(json, future, future);
    await assert.rejects(syncImport(dir), /sync_import_without_export/u);
    assert.equal(cursor(dir, agentId), "c2");
    const run = spawnSync(process.execPath, [path.join(import.meta.dirname, "turnRecovery.ts"), "sync-import", dir], {
        encoding: "utf8",
    });
    assert.equal(run.status, 1);
    assert.equal(run.stderr.trim(), "Turn recovery operation refused: sync_import_without_export");
    assert.equal(cursor(dir, agentId), "c2");
});

void test("sync-import uses the handoff, not the clock: an advance with an older mtime is taken, no advance keeps the store", async (t) => {
    // The earlier binary advanced to c3 after the clock moved back: the file looks older than the export.
    const advanced = saved(t, "c1", "c0");
    assert.equal(await syncExport(advanced.dir), 1);
    new SimpleFsStorageProvider(advanced.json).setSyncToken("c3");
    const past = new Date(Date.now() - 3_600_000);
    fs.utimesSync(advanced.json, past, past);
    // That binary saved its owner cursor too.
    const owner = new AgentStore(path.join(advanced.dir, "agents.sqlite"));
    owner.ownerSync(advanced.agentId, "c3");
    owner.close();
    assert.deepEqual(await syncImport(advanced.dir), { imported: 1, kept: 0, replayed: 0, discontinuous: 0 });
    assert.equal(cursor(advanced.dir, advanced.agentId), "c3");
    // No proof (the owner cursor stayed at the export): the exported cursor is kept and the batches are presented again.
    const behind = saved(t, "c1", "c0");
    await syncExport(behind.dir);
    new SimpleFsStorageProvider(behind.json).setSyncToken("c4");
    assert.deepEqual(await syncImport(behind.dir), { imported: 0, kept: 0, replayed: 1, discontinuous: 0 });
    assert.equal(cursor(behind.dir, behind.agentId), "c1");
    // The earlier binary did not advance: the store keeps its cursor, whatever the file's mtime.
    const idle = saved(t, "c5", "c0");
    await syncExport(idle.dir);
    const later = new Date(Date.now() + 3_600_000);
    fs.utimesSync(idle.json, later, later);
    assert.deepEqual(await syncImport(idle.dir), { imported: 0, kept: 1, replayed: 0, discontinuous: 0 });
    assert.equal(cursor(idle.dir, idle.agentId), "c5");
    // Idempotent: the handoffs are closed.
    for (const item of [advanced, behind, idle])
        assert.deepEqual(await syncImport(item.dir), { imported: 0, kept: 0, replayed: 0, discontinuous: 0 });
});

void test("sync-export and sync-import refuse to run as root, so matrix.json never becomes root-owned", async (t) => {
    const { dir, agentId, json } = saved(t, "c1", "c0");
    t.mock.method(process as { getuid: () => number }, "getuid", () => 0);
    await assert.rejects(syncExport(dir), /sync_handoff_requires_service_user/u);
    await assert.rejects(syncImport(dir), /sync_handoff_requires_service_user/u);
    assert.equal(readMatrixFile(json)?.syncToken, "c0");
    assert.equal(cursor(dir, agentId), "c1");
});

void test("the service closes a pending handoff at startup, under its lock, before any device syncs", async (t) => {
    const { dir, agentId, json } = saved(t, "c1", "c0");
    await syncExport(dir);
    new SimpleFsStorageProvider(json).setSyncToken("c2");
    const stub =
        "import { Server } from 'node:http'; Server.prototype.listen=function(){console.log('LISTEN');throw Error('offline_stop')};";
    const run = spawnSync(
        process.execPath,
        ["--import", "data:text/javascript," + encodeURIComponent(stub), path.join(import.meta.dirname, "server.ts")],
        {
            encoding: "utf8",
            env: {
                PATH: process.env.PATH,
                TMPDIR: tmpdir(),
                HOME: dir,
                ELEMENT_AGENTS_STATE_DIR: dir,
                ELEMENT_AGENTS_ALLOWED_USERS: OWNER,
                MATRIX_ADMIN_TOKEN: "fixture",
                MATRIX_SERVER_NAME: "test",
                MATRIX_HOMESERVER: "https://invalid.test",
                PI_MODEL: "synthetic",
                OPENAI_API_KEY: "fixture",
            },
        },
    );
    assert.equal(run.stdout.trim(), "LISTEN");
    assert.ok(
        run.stderr.includes('sync_import_on_start {"imported":0,"kept":0,"replayed":1,"discontinuous":0}'),
        run.stderr,
    );
    assert.equal(cursor(dir, agentId), "c1");
    // Closed at startup: a manual import afterwards changes nothing.
    assert.deepEqual(await syncImport(dir), { imported: 0, kept: 0, replayed: 0, discontinuous: 0 });
});

/** The service's startup over `dir`, stopped at listen: stdout says whether it got that far. */
function startService(dir: string): { stdout: string; stderr: string } {
    const stub =
        "import { Server } from 'node:http'; Server.prototype.listen=function(){console.log('LISTEN');throw Error('offline_stop')};";
    const run = spawnSync(
        process.execPath,
        ["--import", "data:text/javascript," + encodeURIComponent(stub), path.join(import.meta.dirname, "server.ts")],
        {
            encoding: "utf8",
            env: {
                PATH: process.env.PATH,
                TMPDIR: tmpdir(),
                HOME: dir,
                ELEMENT_AGENTS_STATE_DIR: dir,
                ELEMENT_AGENTS_ALLOWED_USERS: OWNER,
                MATRIX_ADMIN_TOKEN: "fixture",
                MATRIX_SERVER_NAME: "test",
                MATRIX_HOMESERVER: "https://invalid.test",
                PI_MODEL: "synthetic",
                OPENAI_API_KEY: "fixture",
            },
        },
    );
    return { stdout: run.stdout.trim(), stderr: run.stderr };
}

function awaiting(dir: string, agentId: string, id: string): void {
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    try {
        store.claimDelegation({
            agentId,
            id,
            requestEventId: "$turn-" + id,
            taskId: "task-" + id,
            factoryId: "principal",
            factoryHash: "f".repeat(64),
            role: "analista",
            station: "entregar",
            modelTier: "hard",
            argsSha256: "a".repeat(64),
            needsOwner: true,
            preview: "",
            inputsChars: 1,
            evidenceChars: 1,
            maxChildrenPerRequest: 4,
            maxParallelChildren: 2,
        });
    } finally {
        store.close();
    }
}

function handoffState(dir: string, agentId: string): unknown {
    const db = new AgentStore(path.join(dir, "agents.sqlite"));
    try {
        return db.database.prepare("SELECT state FROM sync_handoff WHERE agent_id=?").get(agentId)?.state;
    } finally {
        db.close();
    }
}

function delegationState(dir: string, agentId: string, id: string): string | undefined {
    const db = new AgentStore(path.join(dir, "agents.sqlite"));
    try {
        return db.delegation(agentId, id)?.state;
    } finally {
        db.close();
    }
}

void test("sync-export refuses while a delegation waits for the owner, and writes nothing", async (t) => {
    const { dir, agentId, json } = saved(t, "c1", "c0");
    awaiting(dir, agentId, "aaaa0001");
    await assert.rejects(syncExport(dir), /sync_export_awaiting_owner/u);
    const run = spawnSync(process.execPath, [path.join(import.meta.dirname, "turnRecovery.ts"), "sync-export", dir], {
        encoding: "utf8",
    });
    assert.equal(run.status, 1);
    assert.equal(run.stderr.trim(), "Turn recovery operation refused: sync_export_awaiting_owner");
    assert.equal(readMatrixFile(json)?.syncToken, "c0");
    assert.equal(handoffState(dir, agentId), undefined);
});

void test("an owner decision the earlier binary left pending blocks the handoff and the startup; cancel-awaiting releases it", async (t) => {
    const { dir, agentId, json } = saved(t, "c1", "c0");
    assert.equal(await syncExport(dir), 1);
    // :7 created a delegation waiting for the owner, saved its owner cursor c3 and stopped with matrix.json at c2.
    awaiting(dir, agentId, "bbbb0001");
    new SimpleFsStorageProvider(json).setSyncToken("c2");
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    store.ownerSync(agentId, "c3");
    store.close();
    // The earlier binary's storage keeps the export mark when it rewrites the file.
    assert.equal(typeof readMatrixFile(json)?.[exportMark], "string");
    const blocked = startService(dir);
    assert.equal(blocked.stdout, "");
    assert.ok(blocked.stderr.includes("sync_import_blocked awaiting_owner"), blocked.stderr);
    assert.ok(blocked.stderr.includes("Agent service startup failed sync_handoff_pending"), blocked.stderr);
    // Nothing changed: the handoff is pending, the cursor is the exported one, the delegation still waits.
    assert.equal(handoffState(dir, agentId), "pending");
    assert.equal(cursor(dir, agentId), "c1");
    assert.equal(delegationState(dir, agentId, "bbbb0001"), "awaiting_owner");
    await assert.rejects(syncImport(dir), /sync_import_blocked_awaiting_owner/u);
    assert.equal(handoffState(dir, agentId), "pending");
    // The operator's way out, with the service stopped.
    const cancel = spawnSync(
        process.execPath,
        [path.join(import.meta.dirname, "turnRecovery.ts"), "cancel-awaiting", dir],
        { encoding: "utf8" },
    );
    assert.equal(cancel.status, 0);
    assert.equal(cancel.stdout.trim(), '{"cancelled":1}');
    assert.equal(delegationState(dir, agentId, "bbbb0001"), "aborted");
    const started = startService(dir);
    assert.equal(started.stdout, "LISTEN");
    assert.ok(
        started.stderr.includes('sync_import_on_start {"imported":0,"kept":0,"replayed":1,"discontinuous":1}'),
        started.stderr,
    );
    assert.equal(cursor(dir, agentId), "c1");
    assert.equal(handoffState(dir, agentId), "done");
});

void test("a pending handoff without this export's mark in matrix.json (a mixed copy) is never closed", async (t) => {
    const { dir, agentId, json } = saved(t, "c1", "c0");
    await syncExport(dir);
    // A restore put back agents.sqlite with its pending handoff, beside a matrix.json from another copy.
    writeMatrixFile(json, { syncToken: "c9", filter: null, kvStore: {} });
    const refused = startService(dir);
    assert.equal(refused.stdout, "");
    assert.ok(refused.stderr.includes("sync_import_unverified"), refused.stderr);
    assert.equal(handoffState(dir, agentId), "pending");
    assert.equal(cursor(dir, agentId), "c1");
    const run = spawnSync(process.execPath, [path.join(import.meta.dirname, "turnRecovery.ts"), "sync-import", dir], {
        encoding: "utf8",
    });
    assert.equal(run.status, 1);
    assert.equal(run.stderr.trim(), "Turn recovery operation refused: sync_import_unverified");
    assert.equal(handoffState(dir, agentId), "pending");
});

void test("the earlier binary saved its owner cursor and stopped before its sync cursor: kept and discontinuous, nothing waiting", async (t) => {
    const { dir, agentId } = saved(t, "c1", "c0");
    await syncExport(dir);
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    store.ownerSync(agentId, "c3");
    store.close();
    assert.deepEqual(await syncImport(dir), { imported: 0, kept: 1, replayed: 0, discontinuous: 1 });
    assert.equal(cursor(dir, agentId), "c1");
    assert.equal(handoffState(dir, agentId), "done");
});

function handoffs(dir: string): unknown[] {
    const db = new AgentStore(path.join(dir, "agents.sqlite"));
    try {
        return db.database
            .prepare("SELECT agent_id,state FROM sync_handoff ORDER BY agent_id")
            .all()
            .map((row) => row.state);
    } finally {
        db.close();
    }
}

void test("a mixed copy with this export's mark: an unproved advance is never taken, the exported cursor is replayed", async (t) => {
    // agents.sqlite at the export (c1), matrix.json copied after the earlier binary admitted an event and saved c2.
    const plain = saved(t, "c1", "c0");
    assert.equal(await syncExport(plain.dir), 1);
    new SimpleFsStorageProvider(plain.json).setSyncToken("c2");
    // Without the factory the earlier binary writes no owner cursor: nothing proves this store holds that event.
    assert.deepEqual(await syncImport(plain.dir), { imported: 0, kept: 0, replayed: 1, discontinuous: 0 });
    assert.equal(cursor(plain.dir, plain.agentId), "c1");
    // With the factory, an owner cursor that is not the file's proves nothing either.
    const factory = saved(t, "c1", "c0");
    await syncExport(factory.dir);
    new SimpleFsStorageProvider(factory.json).setSyncToken("c2");
    assert.deepEqual(await syncImport(factory.dir), { imported: 0, kept: 0, replayed: 1, discontinuous: 0 });
    assert.equal(cursor(factory.dir, factory.agentId), "c1");
});

void test("the import validates every handoff and every agent first: one refusal changes nothing for any agent", async (t) => {
    const { dir, store, agentId } = state(t);
    store.finishSync(agentId, "a1", () => store.ownerSync(agentId, "a1"));
    const other = store.create(OWNER, "other", "Other", "");
    fs.mkdirSync(path.join(dir, other.id));
    store.finishSync(other.id, "b1", () => store.ownerSync(other.id, "b1"));
    const third = store.create(OWNER, "third", "Third", "");
    store.close();
    assert.equal(await syncExport(dir), 2);
    // B's matrix.json lost the mark: neither A nor B is closed.
    writeMatrixFile(path.join(dir, other.id, "matrix.json"), { syncToken: "b2", filter: null, kvStore: {} });
    await assert.rejects(syncImport(dir), /sync_import_unverified/u);
    assert.deepEqual(handoffs(dir), ["pending", "pending"]);
    assert.equal(cursor(dir, agentId), "a1");
    // B is fixed, but a delegation waits for the owner on an agent with no handoff at all: still nothing changes.
    const back = new AgentStore(path.join(dir, "agents.sqlite"));
    const exportId = back.database.prepare("SELECT export_id FROM sync_handoff LIMIT 1").get()?.export_id;
    back.close();
    writeMatrixFile(path.join(dir, other.id, "matrix.json"), { syncToken: "b1", [exportMark]: exportId });
    awaiting(dir, third.id, "cccc0001");
    await assert.rejects(syncImport(dir), /sync_import_blocked_awaiting_owner/u);
    assert.deepEqual(handoffs(dir), ["pending", "pending"]);
    // Once nothing waits, both close together.
    const cancel = spawnSync(
        process.execPath,
        [path.join(import.meta.dirname, "turnRecovery.ts"), "cancel-awaiting", dir],
        { encoding: "utf8" },
    );
    assert.equal(cancel.stdout.trim(), '{"cancelled":1}');
    assert.deepEqual(await syncImport(dir), { imported: 0, kept: 2, replayed: 0, discontinuous: 0 });
    assert.deepEqual(handoffs(dir), ["done", "done"]);
});

void test("an agent bound to the factory after the export, with no exported row, blocks the import; one without the factory does not", async (t) => {
    const { dir } = saved(t, "c1", "c0");
    await syncExport(dir);
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const bound = store.create(OWNER, "bound", "Bound", "");
    store.bindFactory(bound.id);
    store.close();
    await assert.rejects(syncImport(dir), /sync_import_unexported_agent/u);
    assert.deepEqual(handoffs(dir), ["pending"]);
    const refused = startService(dir);
    assert.equal(refused.stdout, "");
    assert.ok(refused.stderr.includes("sync_import_unexported_agent"), refused.stderr);
    // Only an agent without the factory was created after the export: the import closes.
    const alone = saved(t, "c1", "c0");
    await syncExport(alone.dir);
    const extra = new AgentStore(path.join(alone.dir, "agents.sqlite"));
    extra.create(OWNER, "plain", "Plain", "");
    extra.close();
    assert.deepEqual(await syncImport(alone.dir), { imported: 0, kept: 1, replayed: 0, discontinuous: 0 });
});

void test("an agents.sqlite whose cursor is not the exported one is incoherent; cancel-awaiting refuses unless waiting for the owner is all that is left", async (t) => {
    const { dir, agentId, json } = saved(t, "c1", "c0");
    await syncExport(dir);
    new SimpleFsStorageProvider(json).setSyncToken("c2");
    awaiting(dir, agentId, "dddd0001");
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    store.saveSyncCursor(agentId, "c7");
    store.close();
    await assert.rejects(syncImport(dir), /sync_import_(incoherent|blocked_awaiting_owner)/u);
    const refused = spawnSync(
        process.execPath,
        [path.join(import.meta.dirname, "turnRecovery.ts"), "cancel-awaiting", dir],
        { encoding: "utf8" },
    );
    assert.equal(refused.status, 1);
    assert.equal(refused.stderr.trim(), "Turn recovery operation refused: sync_import_incoherent");
    assert.equal(delegationState(dir, agentId, "dddd0001"), "awaiting_owner");
    // A matrix.json without the mark: the same refusal, nothing cancelled.
    const fixed = new AgentStore(path.join(dir, "agents.sqlite"));
    fixed.saveSyncCursor(agentId, "c1");
    fixed.close();
    writeMatrixFile(json, { syncToken: "c2", filter: null, kvStore: {} });
    const unverified = spawnSync(
        process.execPath,
        [path.join(import.meta.dirname, "turnRecovery.ts"), "cancel-awaiting", dir],
        { encoding: "utf8" },
    );
    assert.equal(unverified.status, 1);
    assert.equal(unverified.stderr.trim(), "Turn recovery operation refused: sync_import_unverified");
    assert.equal(delegationState(dir, agentId, "dddd0001"), "awaiting_owner");
    assert.deepEqual(handoffs(dir), ["pending"]);
});
