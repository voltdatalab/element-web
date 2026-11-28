/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { execFile, spawnSync } from "node:child_process";
import { inspect, promisify } from "node:util";
import { ServiceCodexCredentials } from "./ServiceCodexCredentials.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInstallationModels } from "./pi.ts";

void test("service credential takes precedence over legacy in Pi", async (t) => {
    const volume = await mkdtemp(path.join(tmpdir(), "codex-service-"));
    t.after(() => rm(volume, { recursive: true, force: true }));
    const file = path.join(volume, "service", "oauth.json");
    const legacy = path.join(volume, "access.json");
    const expires = Date.now() + 3600000;
    await writeFile(legacy, JSON.stringify({ access: "fixture-old", expires }));
    const env = { PI_PROVIDER: "openai-codex", PI_CODEX_OAUTH_FILE: file, PI_CODEX_ACCESS_FILE: legacy };
    const { models, provider } = createInstallationModels(env);
    assert.equal((await models.getAuth(provider))?.auth.apiKey, "fixture-old");
    await new ServiceCodexCredentials(file, legacy).installLogin({
        access: "fixture-new",
        refresh: "fixture-r",
        expires,
    });
    assert.equal((await models.getAuth(provider))?.auth.apiKey, "fixture-new");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
});
async function fixture(t: TestContext) {
    const volume = await mkdtemp(path.join(tmpdir(), "codex-volume-"));
    t.after(() => rm(volume, { recursive: true, force: true }));
    const file = path.join(volume, "service", "oauth.json");
    const legacy = path.join(volume, "legacy.json");
    await writeFile(legacy, JSON.stringify({ access: "fixture-legacy", expires: Date.now() + 7200000 }));
    const env = { PI_PROVIDER: "openai-codex", PI_CODEX_OAUTH_FILE: file, PI_CODEX_ACCESS_FILE: legacy };
    return { volume, file, legacy, env, store: ServiceCodexCredentials.fromEnv(env) };
}

const stale = { access: "fixture-access", refresh: "fixture-first", expires: 1 };
const id = "openai-codex";

void test("two independent Pi instances rotate once under an interprocess lock and reuse the saved refresh", async (t) => {
    const { volume, env, store } = await fixture(t);
    await store.installLogin(stale);
    const access = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64")}.fixture`;
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", (_url: string, options: RequestInit) => {
        // An independent OS process cannot acquire the same lock during the simulated POST.
        assert.equal(spawnSync("/usr/bin/flock", ["-xn", volume, "true"]).status, 1);
        assert.equal(options.method, "POST");
        assert.ok(options.body instanceof URLSearchParams);
        requests.push(options.body.get("refresh_token") ?? "");
        return Promise.resolve(
            Response.json({ access_token: access, refresh_token: "fixture-next", expires_in: 3600 }),
        );
    });
    const results = await Promise.all(
        [createInstallationModels(env), createInstallationModels(env)].map(({ models }) => models.getAuth(id)),
    );
    assert.deepEqual(
        results.map((result) => result?.auth.apiKey),
        [access, access],
    );
    assert.deepEqual(requests, ["fixture-first"]);
    const reopened = ServiceCodexCredentials.fromEnv(env);
    assert.equal((await reopened.read(id))?.refresh, "fixture-next");
    await reopened.modify(id, async (current) => (current?.type === "oauth" ? { ...current, expires: 1 } : undefined));
    await createInstallationModels(env).models.getAuth(id);
    assert.deepEqual(requests, ["fixture-first", "fixture-next"]);
});

void test("competing bootstrap processes cannot overwrite the winner", async (t) => {
    const { env, store } = await fixture(t);
    const script = `import { installServiceCodexLogin } from ${JSON.stringify(new URL("./ServiceCodexCredentials.ts", import.meta.url).href)};
        try { await installServiceCodexLogin({access: process.argv[1], refresh: 'fixture-r', expires: 1}); }
        catch (error) { if (error.message !== 'model_credential_already_installed') throw error; process.exitCode = 2; }`;
    const candidates = ["fixture-a", "fixture-b"];
    const codes = await Promise.all(
        candidates.map((value) =>
            promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, value], { env }).then(
                () => 0,
                (error: { code: number }) => error.code,
            ),
        ),
    );
    assert.deepEqual([...codes].sort(), [0, 2]);
    assert.equal((await store.read(id))?.access, candidates[codes.indexOf(0)]);
});

void test("revoked refresh disables service auth across restart without exposing the provider response", async (t) => {
    const { store, env, legacy } = await fixture(t);
    const initial = await readFile(legacy);
    await store.installLogin(stale);
    const fetch = t.mock.method(globalThis, "fetch", () =>
        Promise.resolve(
            Response.json({ error: "invalid_grant", error_description: "fixture-sensitive" }, { status: 400 }),
        ),
    );
    await assert.rejects(
        createInstallationModels(env).models.getAuth(id),
        (error) =>
            error instanceof Error &&
            error.message === "Credential store modify failed for openai-codex: model_credential_refresh_failed" &&
            !inspect(error, { depth: 12 }).includes("fixture-sensitive"),
    );
    assert.equal(await createInstallationModels(env).models.getAuth(id), undefined);
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(await readFile(legacy), initial);
    await store.installLogin({ ...stale, expires: Date.now() + 3600000 });
    assert.equal((await store.read(id))?.access, stale.access);
});

void test("transient refresh errors are redacted and do not erase credentials", async (t) => {
    const { store, env } = await fixture(t);
    await store.installLogin(stale);
    t.mock.method(globalThis, "fetch", () => Promise.resolve(new Response("fixture-sensitive", { status: 503 })));
    await assert.rejects(
        createInstallationModels(env).models.getAuth(id),
        (error) =>
            error instanceof Error &&
            error.message === "Credential store modify failed for openai-codex: model_credential_refresh_failed" &&
            !inspect(error, { depth: 12 }).includes("fixture-sensitive"),
    );
    assert.equal((await store.read(id))?.refresh, stale.refresh);
});

void test("corruption, logout and directory loss never reactivate legacy auth", async (t) => {
    const { store, env, file } = await fixture(t);
    await store.installLogin(stale);
    const initial = await readFile(file);
    for (const bytes of ["fixture-sensitive", "null", JSON.stringify({ ...stale, refresh: "" })]) {
        await writeFile(file, bytes);
        await assert.rejects(ServiceCodexCredentials.fromEnv(env).read(id), { message: "model_credential_invalid" });
    }
    await writeFile(file, initial);
    await store.delete(id);
    assert.equal(await ServiceCodexCredentials.fromEnv(env).read(id), undefined);
    await store.installLogin(stale);
    await rm(path.dirname(file), { recursive: true });
    assert.deepEqual(await ServiceCodexCredentials.fromEnv(env).list(), []);
});
void test("an in-flight native refresh observes a newer explicit login before posting", async (t) => {
    const { store, env } = await fixture(t);
    await store.installLogin(stale);
    const read = ServiceCodexCredentials.prototype.read;
    const updated = { access: "fixture-replacement", refresh: "fixture-new-family", expires: Date.now() + 3600000 };
    t.mock.method(
        ServiceCodexCredentials.prototype,
        "read",
        async function (this: ServiceCodexCredentials, providerId: string) {
            const snapshot = await read.call(this, providerId);
            await store.delete(id);
            await store.installLogin(updated);
            return snapshot;
        },
    );
    const fetch = t.mock.method(globalThis, "fetch", () => Promise.reject(new Error("unexpected_post")));
    assert.equal((await createInstallationModels(env).models.getAuth(id))?.auth.apiKey, updated.access);
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal((await read.call(store, id))?.refresh, updated.refresh);
});

void test("an aliased legacy path is rejected even if the file does not exist yet", async (t) => {
    const { file } = await fixture(t);
    assert.throws(() => new ServiceCodexCredentials(file, file), { message: "model_credential_path_invalid" });
});
void test("native refresh refuses a redirect at the transport boundary without replacing service fetch", async (t) => {
    const { store, env } = await fixture(t);
    await store.installLogin(stale);
    const calls: Array<[string, RequestRedirect | undefined, boolean]> = [];
    const serviceFetch = t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
        calls.push([url, init.redirect, globalThis.fetch === serviceFetch]);
        return Promise.resolve(Response.redirect("https://fixture.invalid/", 307));
    });
    await assert.rejects(createInstallationModels(env).models.getAuth(id), /model_credential_refresh_failed/);
    assert.deepEqual(calls, [["https://auth.openai.com/oauth/token", "error", true]]);
    assert.equal(globalThis.fetch, serviceFetch);
    assert.equal((await store.read(id))?.refresh, stale.refresh);
});

void test("a failed temporary write before first activation leaves legacy available on reopen", async (t) => {
    const { file, legacy } = await fixture(t);
    const tooLongForTemp = path.join(path.dirname(file), "a".repeat(235));
    const store = new ServiceCodexCredentials(tooLongForTemp, legacy);
    await assert.rejects(store.installLogin(stale), { code: "ENAMETOOLONG" });
    assert.equal((await new ServiceCodexCredentials(tooLongForTemp, legacy).read(id))?.access, "fixture-legacy");
});
for (const boundary of ["before-marker", "after-marker"] as const) {
    void test(`first activation recovers after process exit ${boundary}`, async (t) => {
        const { file, legacy, env, store } = await fixture(t);
        const initial = await readFile(legacy);
        // Stop the child at a real filesystem call, leaving its durable state untouched.
        const script = `
            import fs from "node:fs/promises";
            import { syncBuiltinESMExports } from "node:module";
            const [boundary, path] = process.argv.slice(1);
            const mkdir = fs.mkdir, rename = fs.rename;
            fs.mkdir = (...args) => {
                if (boundary === "before-marker" && args[0].endsWith(".initialized")) process.exit(77);
                return mkdir(...args);
            };
            fs.rename = (...args) => {
                if (boundary === "after-marker" && args[0] === path + ".pending") process.exit(77);
                return rename(...args);
            };
            syncBuiltinESMExports();
            const { installServiceCodexLogin } = await import(${JSON.stringify(new URL("./ServiceCodexCredentials.ts", import.meta.url).href)});
            await installServiceCodexLogin({ access: "fixture-prepared", refresh: "fixture-r", expires: 1 });`;
        await assert.rejects(
            promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, boundary, file], { env }),
            { code: 77 },
        );
        assert.ok((await stat(`${file}.pending`)).isFile());
        if (boundary === "before-marker") {
            assert.equal((await store.read(id))?.access, "fixture-legacy");
            await store.installLogin(stale);
            assert.equal((await store.read(id))?.access, stale.access);
        } else {
            assert.equal((await store.read(id))?.access, "fixture-prepared");
            await assert.rejects(store.installLogin(stale), { message: "model_credential_already_installed" });
        }
        await assert.rejects(stat(`${file}.pending`), { code: "ENOENT" });
        await store.delete(id);
        assert.equal(await ServiceCodexCredentials.fromEnv(env).read(id), undefined);
        assert.deepEqual(await readFile(legacy), initial);
    });
}

void test("recovery syncs the volume before publishing, including on retry with a leftover directory", async (t) => {
    const { store, file, volume, env } = await fixture(t);
    await store.installLogin(stale);
    await rm(path.dirname(file), { recursive: true });
    const script = `
        import assert from "node:assert/strict";
        import fs from "node:fs/promises";
        import { syncBuiltinESMExports } from "node:module";
        const [volume, dir, file] = process.argv.slice(1);
        const open = fs.open;
        let syncs = 0;
        fs.open = async (...args) => {
            const handle = await open(...args);
            if (args[0] === volume) {
                const sync = handle.sync.bind(handle);
                handle.sync = async () => {
                    assert.ok((await fs.stat(dir)).isDirectory());
                    await assert.rejects(fs.stat(file), { code: "ENOENT" });
                    if (++syncs < 3) throw new Error("fixture_volume_sync_failed");
                    return sync();
                };
            }
            return handle;
        };
        syncBuiltinESMExports();
        const { installServiceCodexLogin } = await import(${JSON.stringify(new URL("./ServiceCodexCredentials.ts", import.meta.url).href)});
        const login = () => installServiceCodexLogin({ access: "fixture-recovered", refresh: "fixture-r", expires: 1 });
        for (let i = 0; i < 2; i++) {
            await assert.rejects(login(), { message: "fixture_volume_sync_failed" });
            await assert.rejects(fs.stat(file), { code: "ENOENT" });
        }
        await login();
        assert.equal(syncs, 3);`;
    await promisify(execFile)(
        process.execPath,
        ["--input-type=module", "-e", script, volume, path.dirname(file), file],
        { env },
    );
    assert.equal((await ServiceCodexCredentials.fromEnv(env).read(id))?.access, "fixture-recovered");
});

void test("Dockerfile checks the inherited flock descriptor as the service user at build time", async (t) => {
    const { volume } = await fixture(t);
    const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
    const check = "/usr/bin/flock -xn 3 3<.";
    assert.ok(dockerfile.slice(dockerfile.lastIndexOf("USER node\n")).split("\n").includes(`RUN cd /data && ${check}`));
    // Run the checked-in probe in a fixture volume, not in a container or the real /data.
    await promisify(execFile)("/bin/sh", ["-ec", check], { cwd: volume, env: {} });
});
