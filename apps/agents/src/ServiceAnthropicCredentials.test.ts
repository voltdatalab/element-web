/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { inspect, promisify } from "node:util";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ServiceAnthropicCredentials } from "./ServiceAnthropicCredentials.ts";
import { AnthropicOAuthRejected, ANTHROPIC_TOKEN_URL, refreshServiceAnthropic } from "./anthropicRefresh.ts";
import { PiConversation, createInstallationModels, credentialFailureCode } from "./pi.ts";

const id = "anthropic";
const stale = { access: "sk-ant-oat01-fixture-access", refresh: "sk-ant-ort01-fixture-first", expires: 1 };
const rotated = { access: "sk-ant-oat01-fixture-rotated", refresh: "sk-ant-ort01-fixture-next" };
const tokenBody = (tokens = rotated) =>
    Response.json({ access_token: tokens.access, refresh_token: tokens.refresh, expires_in: 3600 });

async function fixture(t: TestContext) {
    // The service never sends a refresh token twice once it may be spent, so every test starts its own family.
    const family = randomUUID();
    stale.refresh = `sk-ant-ort01-fixture-first-${family}`;
    rotated.refresh = `sk-ant-ort01-fixture-next-${family}`;
    const volume = await mkdtemp(path.join(tmpdir(), "anthropic-volume-"));
    t.after(() => rm(volume, { recursive: true, force: true }));
    const file = path.join(volume, "anthropic-service", "oauth.json");
    const env = {
        PI_PROVIDER: "anthropic",
        PI_ANTHROPIC_AUTH: "oauth",
        PI_ANTHROPIC_OAUTH_FILE: file,
        PI_CODEX_OAUTH_FILE: path.join(volume, "codex-service", "oauth.json"),
        PI_CODEX_ACCESS_FILE: path.join(volume, "codex-access.json"),
        // Ambient Anthropic and OpenAI credentials must never be consulted in OAuth mode.
        ANTHROPIC_API_KEY: "sk-ant-api03-fixture-ambient",
        ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat01-fixture-ambient",
        ANTHROPIC_AUTH_TOKEN: "fixture-ambient-bearer",
        OPENAI_API_KEY: "fixture-ambient-openai",
    };
    return { volume, file, env, store: ServiceAnthropicCredentials.fromEnv(env) };
}

/** Nothing that came from the token endpoint or the stored login may appear in an error. */
function redacted(error: unknown, message: string): boolean {
    const text = inspect(error, { depth: 12 });
    return (
        error instanceof Error &&
        error.message === `Credential store modify failed for anthropic: ${message}` &&
        !["fixture-sensitive", stale.refresh, stale.access, rotated.access, rotated.refresh].some((secret) =>
            text.includes(secret),
        )
    );
}

void test("OAuth is selected explicitly, stored privately and never falls back to an ambient credential", async (t) => {
    const { file, env, store } = await fixture(t);
    const { models, provider } = createInstallationModels(env);
    assert.equal(provider, "anthropic");
    assert.equal(models.getModel(provider, "claude-sonnet-4-6")?.api, "anthropic-messages");
    assert.equal(await models.getAuth(provider), undefined);
    const fresh = { ...stale, expires: Date.now() + 3_600_000 };
    await store.installLogin(fresh);
    assert.deepEqual((await models.getAuth(provider))?.auth, { apiKey: fresh.access });
    assert.equal(await models.getAuth("openai"), undefined);
    assert.equal(await models.getAuth("openai-codex"), undefined);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
    // The API key path is unchanged and never reads the installed login.
    for (const auth of [undefined, "api_key"]) {
        const keyed = createInstallationModels({ ...env, PI_ANTHROPIC_AUTH: auth });
        assert.deepEqual((await keyed.models.getAuth(id))?.auth, { apiKey: env.ANTHROPIC_API_KEY });
    }
    assert.throws(() => createInstallationModels({ ...env, PI_ANTHROPIC_AUTH: "bearer" }), {
        message: "model_provider_not_supported",
    });
});

void test("refresh rotates once under an interprocess lock and later refreshes use the saved token", async (t) => {
    const { volume, env, store } = await fixture(t);
    await store.installLogin(stale);
    const requests: unknown[] = [];
    t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
        // An independent OS process cannot acquire the same lock during the simulated POST.
        assert.equal(spawnSync("/usr/bin/flock", ["-xn", volume, "true"]).status, 1);
        assert.deepEqual([url, init.method, init.redirect], [ANTHROPIC_TOKEN_URL, "POST", "error"]);
        const body = JSON.parse(init.body as string);
        requests.push([body.grant_type, body.refresh_token]);
        return Promise.resolve(
            tokenBody(requests.length === 1 ? rotated : { ...rotated, refresh: "sk-ant-ort01-third" }),
        );
    });
    const results = await Promise.all(
        [createInstallationModels(env), createInstallationModels(env)].map(({ models }) => models.getAuth(id)),
    );
    assert.deepEqual(
        results.map((result) => result?.auth.apiKey),
        [rotated.access, rotated.access],
    );
    assert.deepEqual(requests, [["refresh_token", stale.refresh]]);
    const reopened = ServiceAnthropicCredentials.fromEnv(env);
    assert.equal((await reopened.read(id))?.refresh, rotated.refresh);
    await reopened.modify(id, async (current) => (current?.type === "oauth" ? { ...current, expires: 1 } : undefined));
    await createInstallationModels(env).models.getAuth(id);
    assert.deepEqual(requests, [
        ["refresh_token", stale.refresh],
        ["refresh_token", rotated.refresh],
    ]);
    assert.equal((await reopened.read(id))?.refresh, "sk-ant-ort01-third");
});

void test("a refresh response without a new refresh token keeps the current one", async (t) => {
    const { env, store } = await fixture(t);
    await store.installLogin(stale);
    t.mock.method(globalThis, "fetch", () =>
        Promise.resolve(Response.json({ access_token: rotated.access, expires_in: 3600 })),
    );
    assert.equal((await createInstallationModels(env).models.getAuth(id))?.auth.apiKey, rotated.access);
    assert.equal((await store.read(id))?.refresh, stale.refresh);
});

/** Writes and directory syncs of the store, for injecting volume failures in this process only. */
const storeIo = ServiceAnthropicCredentials.prototype as unknown as {
    writeDurably: (destination: string, text: string) => Promise<void>;
    syncDirectory: () => Promise<void>;
};

/** One Pi auth resolution in a separate Node process that shares only the disk with this one. */
async function otherProcess(
    env: NodeJS.ProcessEnv,
    issuer: "rotate" | "invalid_grant",
): Promise<{ apiKey?: string; error?: string; posts: number }> {
    const script = `import { createInstallationModels } from ${JSON.stringify(new URL("./pi.ts", import.meta.url).href)};
        let posts = 0;
        globalThis.fetch = async () => {
            posts++;
            return process.argv[1] === "rotate"
                ? Response.json({ access_token: "sk-ant-oat01-fixture-other", refresh_token: "sk-ant-ort01-fixture-other", expires_in: 3600 })
                : Response.json({ error: "invalid_grant" }, { status: 400 });
        };
        let result;
        try {
            const auth = await createInstallationModels(process.env).models.getAuth("anthropic");
            result = { apiKey: auth?.auth.apiKey, posts };
        } catch (error) {
            result = { error: error.message, posts };
        }
        process.stdout.write(JSON.stringify(result));`;
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, issuer], {
        env: { ...env, PATH: process.env.PATH, NODE_NO_WARNINGS: "1" },
    });
    return JSON.parse(stdout);
}

async function onDisk(
    file: string,
): Promise<{ refresh: string; renewing?: { from: string; value?: { refresh: string } } }> {
    const renewing = await readFile(`${file}.renewing`, "utf8").then(JSON.parse, () => undefined);
    if (renewing) assert.equal((await stat(`${file}.renewing`)).mode & 0o777, 0o600);
    return { refresh: JSON.parse(await readFile(file, "utf8")).refresh, ...(renewing ? { renewing } : {}) };
}

void test("a write failure after the POST leaves the new token recoverable by another process", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin(stale);
    const fetch = t.mock.method(globalThis, "fetch", () => Promise.resolve(tokenBody()));
    const write = storeIo.writeDurably;
    const io = t.mock.method(storeIo, "writeDurably", async function (this: unknown, to: string, text: string) {
        if (to === file) throw new Error("fixture-sensitive ENOSPC");
        return write.call(this, to, text);
    });
    await assert.rejects(createInstallationModels(env).models.getAuth(id), (error) =>
        redacted(error, "model_credential_persist_failed"),
    );
    io.mock.restore();
    // The old token stays in place; the marker carries the new credential for any process.
    const disk = await onDisk(file);
    assert.equal(disk.refresh, stale.refresh);
    assert.equal(disk.renewing?.value?.refresh, rotated.refresh);
    assert.deepEqual(await otherProcess(env, "invalid_grant"), { apiKey: rotated.access, posts: 0 });
    assert.deepEqual(await onDisk(file), { refresh: rotated.refresh });
    assert.equal(fetch.mock.callCount(), 1);
});

for (const recoverer of ["another process", "this process"] as const) {
    void test(`a failed directory sync after the rename is repeated by ${recoverer} before the token is used`, async (t) => {
        const { env, store, file } = await fixture(t);
        await store.installLogin(stale);
        const fetch = t.mock.method(globalThis, "fetch", () => Promise.resolve(tokenBody()));
        const sync = storeIo.syncDirectory;
        // Syncs: marker before the POST, marker with the new credential, then the store file.
        let syncs = 0;
        const io = t.mock.method(storeIo, "syncDirectory", async function (this: unknown) {
            if (++syncs === 3) throw new Error("fixture_dir_sync_failed");
            return sync.call(this);
        });
        await assert.rejects(createInstallationModels(env).models.getAuth(id), /model_credential_persist_failed/);
        io.mock.restore();
        const disk = await onDisk(file);
        assert.equal(disk.refresh, rotated.refresh);
        assert.equal(disk.renewing?.value?.refresh, rotated.refresh);
        if (recoverer === "another process") {
            assert.deepEqual(await otherProcess(env, "invalid_grant"), { apiKey: rotated.access, posts: 0 });
        } else {
            const events: string[] = [];
            t.mock.method(storeIo, "syncDirectory", async function (this: unknown) {
                events.push("sync");
                return sync.call(this);
            });
            const read = await store.read(id);
            events.push("returned");
            assert.equal(read?.refresh, rotated.refresh);
            // The file is rewritten and its directory synced, then the marker removed and synced, before use.
            assert.deepEqual(events, ["sync", "sync", "returned"]);
        }
        assert.deepEqual(await onDisk(file), { refresh: rotated.refresh });
        assert.equal(fetch.mock.callCount(), 1);
    });
}

void test("while a renewal is unconfirmed, a concurrent invalid_grant cannot spend or remove the old token", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin(stale);
    const fetch = t.mock.method(globalThis, "fetch", () => Promise.resolve(tokenBody()));
    const write = storeIo.writeDurably;
    // The volume fails right after the pre-POST marker: the new token exists only in this process.
    let writes = 0;
    const io = t.mock.method(storeIo, "writeDurably", async function (this: unknown, to: string, text: string) {
        if (++writes > 1) throw new Error("fixture-sensitive EIO");
        return write.call(this, to, text);
    });
    await assert.rejects(createInstallationModels(env).models.getAuth(id), (error) =>
        redacted(error, "model_credential_persist_failed"),
    );
    const marked = await onDisk(file);
    assert.equal(marked.refresh, stale.refresh);
    assert.equal(marked.renewing?.value, undefined);
    // Another process refuses without a POST, so its issuer's invalid_grant never removes the login.
    for (let i = 0; i < 2; i++)
        assert.deepEqual(await otherProcess(env, "invalid_grant"), {
            error: "Credential store read failed for anthropic: model_credential_renewal_unconfirmed",
            posts: 0,
        });
    assert.deepEqual(await onDisk(file), marked);
    // The volume is back: this process writes the new token before anyone uses it, without another POST.
    io.mock.restore();
    assert.equal((await createInstallationModels(env).models.getAuth(id))?.auth.apiKey, rotated.access);
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(await onDisk(file), { refresh: rotated.refresh });
    assert.deepEqual(await otherProcess(env, "invalid_grant"), { apiKey: rotated.access, posts: 0 });
});

void test("a lost refresh response keeps the old token unused until the operator replaces the login", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin(stale);
    // The issuer answered 200, but the body is lost while being read (for example by the deadline).
    t.mock.method(globalThis, "fetch", () =>
        Promise.resolve(
            new Response(
                new ReadableStream({
                    pull(controller) {
                        controller.error(new Error("fixture-sensitive reset"));
                    },
                }),
            ),
        ),
    );
    await assert.rejects(createInstallationModels(env).models.getAuth(id), (error) =>
        redacted(error, "model_credential_renewal_unconfirmed"),
    );
    const marked = await onDisk(file);
    assert.equal(marked.refresh, stale.refresh);
    assert.deepEqual(await otherProcess(env, "rotate"), {
        error: "Credential store read failed for anthropic: model_credential_renewal_unconfirmed",
        posts: 0,
    });
    assert.deepEqual(await onDisk(file), marked);
    await assert.rejects(store.installLogin({ ...stale, expires: Date.now() + 3_600_000 }), {
        message: "model_credential_already_installed",
    });
    // Replacement: remove the login and its marker, then log in again.
    await store.delete(id);
    await assert.rejects(stat(`${file}.renewing`), { code: "ENOENT" });
    const replacement = {
        access: "sk-ant-oat01-fixture-new",
        refresh: "sk-ant-ort01-new",
        expires: Date.now() + 3_600_000,
    };
    await store.installLogin(replacement);
    assert.equal((await store.read(id))?.refresh, replacement.refresh);
});

void test("a replacement login supersedes a renewal only this process could still finish", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin(stale);
    t.mock.method(globalThis, "fetch", () => Promise.resolve(tokenBody()));
    const write = storeIo.writeDurably;
    let writes = 0;
    const io = t.mock.method(storeIo, "writeDurably", async function (this: unknown, to: string, text: string) {
        if (++writes > 1) throw new Error("fixture_write_failed");
        return write.call(this, to, text);
    });
    await assert.rejects(createInstallationModels(env).models.getAuth(id), /model_credential_persist_failed/);
    io.mock.restore();
    await store.delete(id);
    const replacement = {
        access: "sk-ant-oat01-fixture-new",
        refresh: "sk-ant-ort01-new",
        expires: Date.now() + 3_600_000,
    };
    await store.installLogin(replacement);
    assert.equal((await store.read(id))?.refresh, replacement.refresh);
    assert.deepEqual(await onDisk(file), { refresh: replacement.refresh });
});

type Outcome = "removed" | "kept" | "not_sent" | "unconfirmed";
const sensitive = { error_description: "fixture-sensitive" };
const fetchError = (cause: unknown) => Promise.reject(new TypeError("fetch failed", { cause }));
const outcomes: Array<[string, () => Promise<Response>, Outcome]> = [
    // The closed list of definitive refusals: read in full, with a well-formed OAuth error.
    [
        "400 invalid_grant",
        async () => Response.json({ error: "invalid_grant", ...sensitive }, { status: 400 }),
        "removed",
    ],
    [
        "401 with an error object",
        async () =>
            Response.json({ error: { type: "authentication_error", message: "fixture-sensitive" } }, { status: 401 }),
        "kept",
    ],
    [
        "401 with an error string",
        async () => Response.json({ error: "invalid_client", ...sensitive }, { status: 401 }),
        "kept",
    ],
    [
        "403 with an error object",
        async () =>
            Response.json({ error: { type: "permission_error", message: "fixture-sensitive" } }, { status: 403 }),
        "kept",
    ],
    // Proven not sent: refused before any byte.
    [
        "connection refused",
        () => fetchError(Object.assign(new Error("fixture-sensitive"), { code: "ECONNREFUSED" })),
        "not_sent",
    ],
    [
        "name not resolved",
        () => fetchError(Object.assign(new Error("fixture-sensitive"), { code: "ENOTFOUND" })),
        "not_sent",
    ],
    [
        "every address refused",
        () =>
            fetchError(new AggregateError([Object.assign(new Error(), { code: "ECONNREFUSED" })], "fixture-sensitive")),
        "not_sent",
    ],
    // Everything else may have spent the token.
    [
        "connection reset",
        () => fetchError(Object.assign(new Error("fixture-sensitive"), { code: "ECONNRESET" })),
        "unconfirmed",
    ],
    ["fetch failed without a cause", () => Promise.reject(new TypeError("fetch failed")), "unconfirmed"],
    ["aborted", () => Promise.reject(new DOMException("fixture-sensitive", "AbortError")), "unconfirmed"],
    ["429", async () => Response.json({ error: { type: "rate_limit_error" } }, { status: 429 }), "unconfirmed"],
    ["500", async () => new Response("fixture-sensitive", { status: 500 }), "unconfirmed"],
    [
        "503 with an error object",
        async () => Response.json({ error: "temporarily_unavailable" }, { status: 503 }),
        "unconfirmed",
    ],
    ["400 other error", async () => Response.json({ error: "invalid_request" }, { status: 400 }), "unconfirmed"],
    ["401 unreadable body", async () => new Response("fixture-sensitive", { status: 401 }), "unconfirmed"],
    [
        "403 without an error field",
        async () => Response.json({ message: "fixture-sensitive" }, { status: 403 }),
        "unconfirmed",
    ],
    ["403 with a numeric error", async () => Response.json({ error: 42 }, { status: 403 }), "unconfirmed"],
    ["401 with an untyped error object", async () => Response.json({ error: {} }, { status: 401 }), "unconfirmed"],
    ["404", async () => Response.json({ error: "not_found" }, { status: 404 }), "unconfirmed"],
    ["redirect", async () => Response.redirect("https://fixture.invalid/fixture-sensitive", 307), "unconfirmed"],
    [
        "201 with tokens",
        async () => Response.json({ access_token: rotated.access, expires_in: 3600 }, { status: 201 }),
        "unconfirmed",
    ],
    ["200 invalid JSON", async () => new Response("fixture-sensitive"), "unconfirmed"],
    ["200 array", async () => Response.json([rotated.access]), "unconfirmed"],
    [
        "200 without access_token",
        async () => Response.json({ refresh_token: rotated.refresh, expires_in: 3600 }),
        "unconfirmed",
    ],
    [
        "200 API key as access_token",
        async () =>
            Response.json({ access_token: "sk-ant-api03-fixture", refresh_token: rotated.refresh, expires_in: 3600 }),
        "unconfirmed",
    ],
    [
        "200 numeric refresh_token",
        async () => Response.json({ access_token: rotated.access, refresh_token: 42, expires_in: 3600 }),
        "unconfirmed",
    ],
    [
        "200 empty refresh_token",
        async () => Response.json({ access_token: rotated.access, refresh_token: "", expires_in: 3600 }),
        "unconfirmed",
    ],
    [
        "200 null refresh_token",
        async () => Response.json({ access_token: rotated.access, refresh_token: null, expires_in: 3600 }),
        "unconfirmed",
    ],
    [
        "200 string expires_in",
        async () => Response.json({ access_token: rotated.access, refresh_token: rotated.refresh, expires_in: "3600" }),
        "unconfirmed",
    ],
    [
        "200 body lost",
        async () =>
            new Response(
                new ReadableStream({
                    pull(controller) {
                        controller.error(new Error("fixture-sensitive"));
                    },
                }),
            ),
        "unconfirmed",
    ],
];
const expectedMessage: Record<Outcome, string> = {
    removed: "anthropic_oauth_revoked",
    kept: "",
    not_sent: "model_credential_refresh_failed",
    unconfirmed: "model_credential_renewal_unconfirmed",
};
for (const [name, response, outcome] of outcomes) {
    void test(`refresh response (${name}) ends as ${outcome} without exposing it or posting again`, async (t) => {
        const { env, store, file } = await fixture(t);
        await store.installLogin(stale);
        const calls: Array<[string, RequestRedirect | undefined, boolean]> = [];
        const serviceFetch = t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
            calls.push([url, init.redirect, globalThis.fetch === serviceFetch]);
            return response();
        });
        await assert.rejects(createInstallationModels(env).models.getAuth(id), (error) => {
            const message = expectedMessage[outcome];
            if (message) return redacted(error, message);
            return (
                redacted(error, (error as Error).message.split(": ").at(-1) ?? "") &&
                /anthropic_oauth_(unauthorized|forbidden)$/u.test((error as Error).message)
            );
        });
        // The service's own fetch sends the request; it is never replaced.
        assert.deepEqual(calls, [[ANTHROPIC_TOKEN_URL, "error", true]]);
        assert.equal(globalThis.fetch, serviceFetch);
        const marker = await readFile(`${file}.renewing`, "utf8").then(JSON.parse, () => undefined);
        if (outcome === "unconfirmed") {
            // The marker stays and nobody posts the old token again, in this or another process.
            assert.deepEqual(marker, { from: createHash("sha256").update(stale.refresh).digest("hex") });
            await assert.rejects(
                createInstallationModels(env).models.getAuth(id),
                /model_credential_renewal_unconfirmed/,
            );
            assert.deepEqual(await otherProcess(env, "invalid_grant"), {
                error: "Credential store read failed for anthropic: model_credential_renewal_unconfirmed",
                posts: 0,
            });
            assert.equal(calls.length, 1);
            assert.equal((await onDisk(file)).refresh, stale.refresh);
        } else {
            assert.equal(marker, undefined);
            if (outcome === "removed") assert.equal(await createInstallationModels(env).models.getAuth(id), undefined);
            else assert.equal((await store.read(id))?.refresh, stale.refresh);
        }
    });
}

void test("the worker that builds the request has ended before the POST, which alone decides the renewal", async (t) => {
    for (const ending of ["tokens arrive late", "the POST is cut after it may have been sent"] as const) {
        const { env, store, file } = await fixture(t);
        await store.installLogin(stale);
        const events: string[] = [];
        const terminate = Worker.prototype.terminate;
        const terminated = t.mock.method(Worker.prototype, "terminate", function (this: Worker) {
            events.push("worker ended");
            return terminate.call(this);
        });
        const fetch = t.mock.method(globalThis, "fetch", async () => {
            events.push("POST");
            await new Promise((done) => setTimeout(done, 200));
            if (ending === "tokens arrive late") return tokenBody();
            throw new DOMException("fixture-sensitive", "AbortError");
        });
        const result = await createInstallationModels(env)
            .models.getAuth(id)
            .catch((e: unknown) => e);
        terminated.mock.restore();
        fetch.mock.restore();
        assert.deepEqual(events.slice(0, 2), ["worker ended", "POST"]);
        if (ending === "tokens arrive late") {
            assert.equal((result as { auth?: { apiKey?: string } })?.auth?.apiKey, rotated.access);
            assert.deepEqual(await onDisk(file), { refresh: rotated.refresh });
        } else {
            assert.ok(redacted(result, "model_credential_renewal_unconfirmed"));
            assert.equal((await onDisk(file)).renewing?.from, createHash("sha256").update(stale.refresh).digest("hex"));
            assert.deepEqual(await otherProcess(env, "rotate"), {
                error: "Credential store read failed for anthropic: model_credential_renewal_unconfirmed",
                posts: 0,
            });
        }
    }
});

void test("two concurrent renewers: the first dies after its POST and the second never posts the old token", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin(stale);
    const script = `import { createInstallationModels } from ${JSON.stringify(new URL("./pi.ts", import.meta.url).href)};
        globalThis.fetch = () => { process.stdout.write("posting\\n"); return new Promise(() => {}); };
        await createInstallationModels(process.env).models.getAuth("anthropic");`;
    const first = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...env, PATH: process.env.PATH, NODE_NO_WARNINGS: "1" },
        stdio: ["ignore", "pipe", "ignore"],
    });
    const exited = once(first, "exit");
    t.after(() => first.kill("SIGKILL"));
    assert.equal(String((await Promise.race([once(first.stdout, "data"), exited]))[0]), "posting\n");
    // The second renewer waits on the lock while the first holds it through its POST.
    const second = otherProcess(env, "rotate");
    await new Promise((done) => setTimeout(done, 300));
    first.kill("SIGKILL");
    await exited;
    assert.deepEqual(await second, {
        error: "Credential store read failed for anthropic: model_credential_renewal_unconfirmed",
        posts: 0,
    });
    const disk = await onDisk(file);
    assert.equal(disk.refresh, stale.refresh);
    assert.equal(disk.renewing?.value, undefined);
});

void test("corrupt files, loose permissions, links and non-subscription tokens are refused", async (t) => {
    const { store, env, file } = await fixture(t);
    await store.installLogin({ ...stale, expires: Date.now() + 3_600_000 });
    const initial = await readFile(file);
    for (const bytes of [
        "fixture-sensitive",
        "null",
        JSON.stringify({ ...stale, refresh: "" }),
        JSON.stringify({ ...stale, access: "sk-ant-api03-fixture" }),
        JSON.stringify({ ...stale, type: "api_key" }),
    ]) {
        await writeFile(file, bytes);
        await assert.rejects(ServiceAnthropicCredentials.fromEnv(env).read(id), {
            message: "model_credential_invalid",
        });
    }
    await writeFile(file, initial);
    await chmod(file, 0o644);
    await assert.rejects(store.read(id), { message: "model_credential_invalid" });
    await chmod(file, 0o600);
    await chmod(path.dirname(file), 0o755);
    await assert.rejects(store.read(id), { message: "model_credential_invalid" });
    await chmod(path.dirname(file), 0o700);
    await rm(file);
    await symlink(path.join(path.dirname(file), "elsewhere.json"), file);
    await assert.rejects(store.read(id), { message: "model_credential_invalid" });
    await rm(file);
    await assert.rejects(store.installLogin({ ...stale, access: "sk-ant-api03-fixture" }), {
        message: "model_credential_invalid",
    });
    assert.equal(await store.read(id), undefined);
});

void test("a login file nested in or around a Codex credential location, or relative, is refused", async (t) => {
    const { env, volume } = await fixture(t);
    assert.throws(() => new ServiceAnthropicCredentials("relative/oauth.json"), {
        message: "model_credential_path_invalid",
    });
    const codex = path.join(volume, "codex-service");
    await mkdir(codex, { mode: 0o700 });
    await symlink(codex, path.join(volume, "codex-link"));
    for (const [file, overrides] of [
        [path.join(codex, "anthropic.json"), {}],
        [path.join(codex, "nested", "deeper", "oauth.json"), {}],
        [path.join(volume, "anthropic-service", "..", "codex-service", "x", "oauth.json"), {}],
        [path.join(volume, "codex-link", "nested", "oauth.json"), {}],
        [path.join(volume, "codex-service.initialized", "oauth.json"), {}],
        // The volume root holds the legacy Codex access file.
        [path.join(volume, "oauth.json"), {}],
        // A Codex directory inside the Anthropic one is refused too.
        [
            env.PI_ANTHROPIC_OAUTH_FILE,
            { PI_CODEX_OAUTH_FILE: path.join(volume, "anthropic-service", "codex", "oauth.json") },
        ],
    ] as const)
        assert.throws(() => createInstallationModels({ ...env, ...overrides, PI_ANTHROPIC_OAUTH_FILE: file }), {
            message: "model_credential_path_invalid",
        });
    // Dangling links are resolved too: the legacy Codex reader would otherwise follow one to the Anthropic login.
    const anthropicFile = env.PI_ANTHROPIC_OAUTH_FILE;
    await symlink(anthropicFile, path.join(volume, "legacy-link.json"));
    await symlink(path.join(volume, "anthropic-service", "inner"), path.join(volume, "codex-dir-link"));
    await symlink(path.join(codex, "not-yet"), path.join(volume, "anthropic-link"));
    await symlink(path.join(volume, "loop-b"), path.join(volume, "loop-a"));
    await symlink(path.join(volume, "loop-a"), path.join(volume, "loop-b"));
    for (const overrides of [
        { PI_CODEX_ACCESS_FILE: path.join(volume, "legacy-link.json") },
        { PI_CODEX_OAUTH_FILE: path.join(volume, "codex-dir-link", "oauth.json") },
        { PI_ANTHROPIC_OAUTH_FILE: path.join(volume, "anthropic-link", "oauth.json") },
        { PI_ANTHROPIC_OAUTH_FILE: path.join(volume, "loop-a", "oauth.json") },
    ])
        assert.throws(() => createInstallationModels({ ...env, ...overrides }), {
            message: "model_credential_path_invalid",
        });
    await assert.rejects(stat(path.dirname(anthropicFile)), { code: "ENOENT" });
    // A sibling whose name only starts like the Codex directory is distinct.
    createInstallationModels({
        ...env,
        PI_ANTHROPIC_OAUTH_FILE: path.join(volume, "codex-service-anthropic", "oauth.json"),
    });
    for (const value of [undefined, ""]) {
        const defaults = ServiceAnthropicCredentials.fromEnv({ PI_ANTHROPIC_OAUTH_FILE: value });
        assert.equal((defaults as unknown as { file: string }).file, "/data/anthropic-service/oauth.json");
    }
});

void test("a second login is refused and competing logins cannot overwrite the winner", async (t) => {
    const { env, store, file } = await fixture(t);
    const script = `import { installServiceAnthropicLogin } from ${JSON.stringify(new URL("./ServiceAnthropicCredentials.ts", import.meta.url).href)};
        try { await installServiceAnthropicLogin({access: process.argv[1], refresh: 'sk-ant-ort01-r', expires: 1}); }
        catch (error) { if (error.message !== 'model_credential_already_installed') throw error; process.exitCode = 2; }`;
    const candidates = ["sk-ant-oat01-fixture-a", "sk-ant-oat01-fixture-b"];
    const codes = await Promise.all(
        candidates.map((value) =>
            promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, value], { env }).then(
                () => 0,
                (error: { code: number }) => error.code,
            ),
        ),
    );
    assert.deepEqual([...codes].sort(), [0, 2]);
    const winner = await readFile(file);
    assert.equal((await store.read(id))?.access, candidates[codes.indexOf(0)]);
    await assert.rejects(store.installLogin({ ...stale, expires: Date.now() + 3_600_000 }), {
        message: "model_credential_already_installed",
    });
    assert.deepEqual(await readFile(file), winner);
    await store.delete(id);
    assert.equal(await createInstallationModels(env).models.getAuth(id), undefined);
    await mkdir(path.dirname(file), { recursive: true });
    await store.installLogin({ ...stale, expires: Date.now() + 3_600_000 });
    assert.equal((await store.read(id))?.access, stale.access);
});

void test("a refused inference fails the turn with the fixed model error and never reaches another provider", async (t) => {
    const { env, store, volume } = await fixture(t);
    const fresh = { ...stale, expires: Date.now() + 3_600_000 };
    await store.installLogin(fresh);
    for (const status of [401, 403, 429]) {
        const requests: Array<[string, string | null, string | null]> = [];
        const fetch = t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            requests.push([request.url, request.headers.get("authorization"), request.headers.get("x-api-key")]);
            return Promise.resolve(
                Response.json(
                    { type: "error", error: { type: "permission_error", message: "fixture-sensitive" } },
                    { status },
                ),
            );
        });
        const previous = process.env;
        process.env = { ...previous, ...env };
        const file = path.join(volume, `dm-${status}`, "pi-anthropic.sqlite");
        await mkdir(path.dirname(file));
        try {
            const conversation = await PiConversation.open(file, "Test", "", "claude-sonnet-4-6");
            try {
                await assert.rejects(
                    conversation.reply(`$event-${status}`, "hello"),
                    (error) =>
                        error instanceof Error &&
                        ["model_turn_failed", "model_answer_empty"].includes(error.message) &&
                        !inspect(error, { depth: 12 }).includes(fresh.access),
                );
            } finally {
                await conversation.close();
            }
        } finally {
            process.env = previous;
            fetch.mock.restore();
        }
        assert.ok(requests.length > 0);
        for (const [url, authorization, apiKey] of requests) {
            assert.ok(url.startsWith("https://api.anthropic.com/"), "only the Anthropic API is called");
            assert.equal(authorization, `Bearer ${fresh.access}`);
            assert.equal(apiKey, null);
        }
    }
});

void test("a refresh refused while a DM is open fails the turn and logs only a fixed credential code", async (t) => {
    const { env, store, volume } = await fixture(t);
    await store.installLogin({ ...stale, expires: Date.now() + 3_600_000 });
    const previous = process.env;
    process.env = { ...previous, ...env };
    const file = path.join(volume, "dm", "pi-anthropic.sqlite");
    await mkdir(path.dirname(file));
    try {
        const conversation = await PiConversation.open(file, "Test", "", "claude-sonnet-4-6");
        try {
            await store.modify(id, async (current) =>
                current?.type === "oauth" ? { ...current, expires: 1 } : undefined,
            );
            const urls: string[] = [];
            t.mock.method(globalThis, "fetch", (url: string) => {
                urls.push(String(url));
                return Promise.resolve(
                    Response.json(
                        { error: { type: "permission_error", message: "fixture-sensitive" } },
                        { status: 403 },
                    ),
                );
            });
            await assert.rejects(
                conversation.reply("$expired", "hello"),
                (error) =>
                    error instanceof Error && ["model_turn_failed", "model_answer_empty"].includes(error.message),
            );
            assert.ok(urls.length > 0 && urls.every((url) => url === ANTHROPIC_TOKEN_URL));
        } finally {
            await conversation.close();
        }
        // The next open reports the refusal as a fixed code for the operator log.
        const error = await PiConversation.open(file, "Test", "", "claude-sonnet-4-6").catch((e: unknown) => e);
        assert.equal(credentialFailureCode(error), "anthropic_oauth_forbidden");
        assert.ok(!inspect(error, { depth: 12 }).includes("fixture-sensitive"));
    } finally {
        process.env = previous;
    }
    assert.equal((await store.read(id))?.refresh, stale.refresh);
    for (const [message, code] of [
        ["Credential store modify failed for anthropic: anthropic_oauth_revoked", "anthropic_oauth_revoked"],
        ["model_not_configured", "model_not_configured"],
        ["fixture-sensitive: provider text", undefined],
        ["Credential store modify failed for anthropic: fixture-sensitive", undefined],
    ] as const)
        assert.equal(credentialFailureCode(new Error(message)), code);
    assert.equal(credentialFailureCode("model_not_configured"), undefined);
});

void test("the store redacts native refresh errors and keeps only the classified reason", async (t) => {
    const { store } = await fixture(t);
    await store.installLogin(stale);
    // Pi's native errors embed the token response; the store must not forward them even as a cause.
    const native = new Error("OAuth refresh failed", {
        cause: new Error(`body=fixture-sensitive ${rotated.refresh}`),
    });
    const classified = Object.assign(new Error(`fixture-sensitive ${rotated.access}`), {
        cause: new AnthropicOAuthRejected("forbidden"),
    });
    for (const [thrown, message] of [
        [native, "model_credential_refresh_failed"],
        [classified, "anthropic_oauth_forbidden"],
    ] as const) {
        const error = await store
            .modify(id, async () => {
                throw thrown;
            })
            .catch((e: unknown) => e);
        assert.ok(error instanceof Error && error.message === message);
        const text = inspect(error, { depth: 12 });
        assert.ok(!["fixture-sensitive", rotated.access, rotated.refresh].some((secret) => text.includes(secret)));
    }
    assert.equal((await store.read(id))?.refresh, stale.refresh);
});

void test("the refresh boundary returns only fixed errors to the service realm", async (t) => {
    for (const [response, message] of [
        [
            () => new Response(`fixture-sensitive ${rotated.refresh}`, { status: 503 }),
            "anthropic_oauth_refresh_unconfirmed",
        ],
        [() => new Response(`fixture-sensitive ${rotated.refresh}`), "anthropic_oauth_refresh_unconfirmed"],
        [
            () =>
                Response.json(
                    { error: { type: "permission_error", message: `fixture-sensitive ${rotated.refresh}` } },
                    {
                        status: 403,
                    },
                ),
            "anthropic_oauth_forbidden",
        ],
    ] as const) {
        const fetch = t.mock.method(globalThis, "fetch", () => Promise.resolve(response()));
        const refresh = `sk-ant-ort01-fixture-boundary-${randomUUID()}`;
        const error = await refreshServiceAnthropic(
            { ...stale, refresh, type: "oauth" },
            AbortSignal.timeout(15_000),
        ).catch((e: unknown) => e);
        fetch.mock.restore();
        assert.ok(error instanceof Error && error.message === message);
        const text = inspect(error, { depth: 12 });
        assert.ok(!["fixture-sensitive", stale.refresh, rotated.refresh].some((secret) => text.includes(secret)));
    }
});

void test("a refresh token this process may have spent is never sent again, even if its marker is deleted", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin(stale);
    const fetch = t.mock.method(globalThis, "fetch", () =>
        Promise.resolve(new Response("fixture-sensitive", { status: 503 })),
    );
    await assert.rejects(createInstallationModels(env).models.getAuth(id), /model_credential_renewal_unconfirmed/);
    // A forbidden manual action: deleting the marker does not make this process reuse the token.
    await rm(`${file}.renewing`);
    await assert.rejects(createInstallationModels(env).models.getAuth(id), (error) =>
        redacted(error, "model_credential_renewal_unconfirmed"),
    );
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal((await onDisk(file)).renewing?.from, createHash("sha256").update(stale.refresh).digest("hex"));
});
