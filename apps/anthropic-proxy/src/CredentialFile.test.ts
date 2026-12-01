/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { CredentialFile, decodeRecord } from "./CredentialFile.ts";
import { active, NEW_ACCESS, tempDir } from "./testSupport.ts";

void test("writes are private, atomic and leave no temporary file", async (t) => {
    const dir = path.join(tempDir(t), "volume");
    const file = new CredentialFile(path.join(dir, "credential.json"));
    assert.equal(await file.read(), undefined);
    const stamp = await file.write(active(), null);
    assert.equal(statSync(file.path).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(dir), ["credential.json"]);
    const read = await file.read();
    assert.deepEqual(read, {
        record: active({ expires: read!.record.state === "active" ? read!.record.expires : 0 }),
        stamp,
    });
});

void test("a write replaces only the file the caller last saw", async (t) => {
    const file = new CredentialFile(path.join(tempDir(t), "credential.json"));
    const first = await file.write(active(), null);
    await assert.rejects(file.write(active(), null), { message: "credential_changed" });
    const second = await file.write(active({ access: NEW_ACCESS }), first);
    assert.notEqual(second, first);
    await assert.rejects(file.write(active(), first), { message: "credential_changed" });
    assert.match(readFileSync(file.path, "utf8"), new RegExp(NEW_ACCESS));
});

void test("reads refuse links and files others can read", async (t) => {
    const dir = tempDir(t);
    const file = new CredentialFile(path.join(dir, "credential.json"));
    await file.write(active(), null);
    chmodSync(file.path, 0o640);
    await assert.rejects(file.read(), { message: "credential_permissions_invalid" });
    chmodSync(file.path, 0o600);
    const link = new CredentialFile(path.join(dir, "link.json"));
    symlinkSync(file.path, link.path);
    await assert.rejects(link.read(), { message: "credential_unreadable" });
    writeFileSync(path.join(dir, "bad.json"), "{not json", { mode: 0o600 });
    await assert.rejects(new CredentialFile(path.join(dir, "bad.json")).read(), { message: "credential_invalid" });
});

void test("records decode strictly", () => {
    assert.deepEqual(decodeRecord({ version: 1, state: "login_required", reason: "refresh_rejected" }), {
        version: 1,
        state: "login_required",
        reason: "refresh_rejected",
    });
    assert.equal(decodeRecord({ ...active(), refresh: null }).state, "active");
    assert.deepEqual(decodeRecord({ version: 1, state: "renewing" }), { version: 1, state: "renewing" });
    for (const bad of [
        null,
        [],
        { ...active(), version: 2 },
        { ...active(), access: "" },
        { ...active(), refresh: "" },
        { ...active(), expires: 1.5 },
        { version: 1, state: "login_required", reason: "other" },
        { version: 1, state: "renewing", refresh: "sk-ant-ort01-x" },
    ])
        assert.throws(() => decodeRecord(bad), { message: "credential_invalid" });
});
