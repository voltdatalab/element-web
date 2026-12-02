/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AgentStore } from "./store.ts";
import { AgentSyncStorage, readMatrixFile, writeMatrixFile, type MatrixFileIo } from "./syncCursor.ts";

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
