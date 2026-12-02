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
import { lock } from "proper-lockfile";
import { loadFactory } from "./FactoryManifest.ts";
import type { AgentMatrixClient } from "./AgentMatrixClient.ts";
import type { AgentManager } from "./matrix.ts";
import { AgentStore } from "./store.ts";
import { AgentSyncStorage, readMatrixFile, writeMatrixFile, type MatrixFileIo } from "./syncCursor.ts";
import { syncExport, syncImport } from "./turnRecovery.ts";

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
    store.claimDelegation({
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
    // Back to this binary: the advanced cursor comes into agents.sqlite before it starts.
    assert.equal(await syncImport(dir), 1);
    const back = new AgentStore(path.join(dir, "agents.sqlite"));
    t.after(() => back.close());
    assert.equal(back.syncCursor(agentId), "c2");
    assert.equal(new AgentSyncStorage(path.join(dir, agentId, "matrix.json"), back, agentId).getSyncToken(), "c2");
    // A matrix.json older than the last save here never wins.
    back.finishSync(agentId, "c3", () => back.ownerSync(agentId, "c3"));
    const json = path.join(dir, agentId, "matrix.json");
    fs.utimesSync(json, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    assert.equal(await syncImport(dir), 0);
    assert.equal(back.syncCursor(agentId), "c3");
    // The command line prints counts only.
    const run = spawnSync(process.execPath, [path.join(import.meta.dirname, "turnRecovery.ts"), "sync-export", dir], {
        encoding: "utf8",
    });
    assert.equal(run.status, 0);
    assert.equal(run.stdout.trim(), '{"exported":1}');
    assert.equal(readMatrixFile(json)?.syncToken, "c3");
});
