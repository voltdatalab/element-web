/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { realpathSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { inspect, promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { ServiceAnthropicCredentials } from "./ServiceAnthropicCredentials.ts";
import {
    AnthropicOAuthRejected,
    AnthropicRefreshNotSent,
    ANTHROPIC_TOKEN_URL,
    refreshServiceAnthropic,
} from "./anthropicRefresh.ts";
import { PiConversation, createInstallationModels, credentialFailureCode } from "./pi.ts";

const id = "anthropic";
const stale = { access: "sk-ant-oat01-fixture-stale-access", refresh: "", expires: 1 };
const rotated = { access: "sk-ant-oat01-fixture-rotated-access", refresh: "" };
const tokenBody = () =>
    Response.json({ access_token: rotated.access, refresh_token: rotated.refresh, expires_in: 3600 });
const fingerprint = (refresh: string) => createHash("sha256").update(refresh).digest("hex");

async function fixture(t: TestContext) {
    // Each test spends its own refresh token family.
    const family = randomUUID();
    stale.refresh = `sk-ant-ort01-fixture-stale-${family}`;
    rotated.refresh = `sk-ant-ort01-fixture-rotated-${family}`;
    const volume = await mkdtemp(path.join(realpathSync(tmpdir()), "anthropic-volume-"));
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
        ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat01-fixture-ambient-token",
        ANTHROPIC_AUTH_TOKEN: "fixture-ambient-bearer",
        OPENAI_API_KEY: "fixture-ambient-openai",
    };
    return { volume, file, env, store: ServiceAnthropicCredentials.fromEnv(env) };
}

/** The one record on disk, after checking that no other file sits next to it. */
function onDisk(file: string): Record<string, unknown> | undefined {
    const names = readdirSync(path.dirname(file));
    assert.deepEqual(names, names.length ? ["oauth.json"] : []);
    return names.length ? JSON.parse(readFileSync(file, "utf8")) : undefined;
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

const unconfirmedRead = "Credential store read failed for anthropic: model_credential_renewal_unconfirmed";

/** One Pi auth resolution in a separate Node process (a restart) that shares only the disk with this one. */
async function otherProcess(
    env: NodeJS.ProcessEnv,
    issuer: "rotate" | "invalid_grant",
): Promise<{ apiKey?: string; error?: string; posts: number }> {
    const script = `import { createInstallationModels } from ${JSON.stringify(new URL("./pi.ts", import.meta.url).href)};
        let posts = 0;
        globalThis.fetch = async () => {
            posts++;
            return process.argv[1] === "rotate"
                ? Response.json({ access_token: "sk-ant-oat01-fixture-other-access", refresh_token: "sk-ant-ort01-fixture-other-0000", expires_in: 3600 })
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

void test("OAuth is selected explicitly, stored privately and never falls back to an ambient credential", async (t) => {
    const { file, env, store } = await fixture(t);
    const { models, provider } = createInstallationModels(env);
    assert.equal(provider, "anthropic");
    assert.equal(models.getModel(provider, "claude-sonnet-4-6")?.api, "anthropic-messages");
    assert.equal(await models.getAuth(provider), undefined);
    await store.installLogin({ ...stale, expires: Date.now() + 3_600_000 });
    assert.deepEqual((await models.getAuth(provider))?.auth, { apiKey: stale.access });
    assert.equal(onDisk(file)?.state, "active");
    assert.equal(await models.getAuth("openai"), undefined);
    assert.equal(await models.getAuth("openai-codex"), undefined);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
    // The API key path is unchanged and never reads the installed login.
    for (const auth of [undefined, "", "api_key"]) {
        const keyed = createInstallationModels({ ...env, PI_ANTHROPIC_AUTH: auth });
        assert.deepEqual((await keyed.models.getAuth(id))?.auth, { apiKey: env.ANTHROPIC_API_KEY });
    }
    assert.throws(() => createInstallationModels({ ...env, PI_ANTHROPIC_AUTH: "bearer" }), {
        message: "model_provider_not_supported",
    });
});

void test("a renewal is a token-free renewing record during the POST and a new active record after it", async (t) => {
    const { volume, env, store, file } = await fixture(t);
    await store.installLogin(stale);
    const requests: unknown[] = [];
    t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
        // An independent OS process cannot take the lock, and the disk holds no token while the POST runs.
        assert.equal(spawnSync("/usr/bin/flock", ["-xn", volume, "true"]).status, 1);
        assert.deepEqual(Object.keys(onDisk(file)!).sort(), ["from", "since", "state"]);
        assert.equal(onDisk(file)?.state, "renewing");
        assert.equal(onDisk(file)?.from, fingerprint(stale.refresh));
        assert.deepEqual([url, init.method, init.redirect], [ANTHROPIC_TOKEN_URL, "POST", "error"]);
        requests.push(JSON.parse(init.body as string).refresh_token);
        return Promise.resolve(tokenBody());
    });
    // Two Pi instances in this process: the lock and the record make it one POST.
    const results = await Promise.all(
        [createInstallationModels(env), createInstallationModels(env)].map(({ models }) => models.getAuth(id)),
    );
    assert.deepEqual(
        results.map((result) => result?.auth.apiKey),
        [rotated.access, rotated.access],
    );
    assert.deepEqual(requests, [stale.refresh]);
    assert.deepEqual(
        { state: onDisk(file)?.state, access: onDisk(file)?.access, refresh: onDisk(file)?.refresh },
        { state: "active", access: rotated.access, refresh: rotated.refresh },
    );
    assert.deepEqual(await otherProcess(env, "invalid_grant"), { apiKey: rotated.access, posts: 0 });
});

void test("a 200 without refresh_token stores a login usable until expiry, then requires a new login", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin(stale);
    const fetch = t.mock.method(globalThis, "fetch", () =>
        Promise.resolve(Response.json({ access_token: rotated.access, expires_in: 3600 })),
    );
    assert.equal((await createInstallationModels(env).models.getAuth(id))?.auth.apiKey, rotated.access);
    const record = onDisk(file)!;
    assert.equal(record.state, "active");
    assert.equal("refresh" in record, false);
    // At expiry there is nothing to send: no POST, the record is unchanged.
    await writeFile(file, JSON.stringify({ ...record, expires: 1 }));
    await assert.rejects(createInstallationModels(env).models.getAuth(id), /model_credential_login_required/);
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(onDisk(file), { ...record, expires: 1 });
});

type Outcome = "removed" | "restored" | "unconfirmed";
const sensitive = { error_description: "fixture-sensitive" };
const fetchError = (cause: unknown) => Promise.reject(new TypeError("fetch failed", { cause }));
const coded = (code: string) => Object.assign(new Error("fixture-sensitive"), { code });
const ok = (fields: Record<string, unknown>) => async () => Response.json(fields);
const outcomes: Array<[string, () => Promise<Response>, Outcome, string]> = [
    // The closed list that leaves `renewing`: definitive refusals and proven unsent requests.
    [
        "400 invalid_grant",
        async () => Response.json({ error: "invalid_grant", ...sensitive }, { status: 400 }),
        "removed",
        "anthropic_oauth_revoked",
    ],
    ["connection refused", () => fetchError(coded("ECONNREFUSED")), "restored", "model_credential_refresh_failed"],
    ["name not resolved", () => fetchError(coded("ENOTFOUND")), "restored", "model_credential_refresh_failed"],
    [
        "every address refused",
        () => fetchError(new AggregateError([coded("ECONNREFUSED"), coded("ECONNREFUSED")], "fixture-sensitive")),
        "restored",
        "model_credential_refresh_failed",
    ],
    // Everything else may have spent the token.
    ...(
        [
            // No 401 or 403, even with a well-formed code, proves the token was not consumed.
            ["401 invalid_grant", async () => Response.json({ error: "invalid_grant", ...sensitive }, { status: 401 })],
            ["403 invalid_grant", async () => Response.json({ error: { type: "invalid_grant" } }, { status: 403 })],
            [
                "401 with an error type",
                async () =>
                    Response.json(
                        { error: { type: "authentication_error", message: "fixture-sensitive" } },
                        {
                            status: 401,
                        },
                    ),
            ],
            [
                "401 with an error code",
                async () => Response.json({ error: "invalid_client", ...sensitive }, { status: 401 }),
            ],
            [
                "403 with an error type",
                async () =>
                    Response.json(
                        { error: { type: "permission_error", message: "fixture-sensitive" } },
                        {
                            status: 403,
                        },
                    ),
            ],
            ["connection reset", () => fetchError(coded("ECONNRESET"))],
            ["one address reset", () => fetchError(new AggregateError([coded("ECONNREFUSED"), coded("ECONNRESET")]))],
            ["fetch failed without a cause", () => Promise.reject(new TypeError("fetch failed"))],
            ["aborted", () => Promise.reject(new DOMException("fixture-sensitive", "AbortError"))],
            ["429", async () => Response.json({ error: { type: "rate_limit_error" } }, { status: 429 })],
            ["500", async () => new Response("fixture-sensitive", { status: 500 })],
            [
                "503 with an error code",
                async () => Response.json({ error: "temporarily_unavailable" }, { status: 503 }),
            ],
            ["400 other error", async () => Response.json({ error: "invalid_request" }, { status: 400 })],
            ["401 unreadable body", async () => new Response("fixture-sensitive", { status: 401 })],
            ["401 blank error", async () => Response.json({ error: " " }, { status: 401 })],
            ["403 blank error type", async () => Response.json({ error: { type: " " } }, { status: 403 })],
            ["403 error with spaces", async () => Response.json({ error: "not a code" }, { status: 403 })],
            [
                "403 without an error field",
                async () => Response.json({ message: "fixture-sensitive" }, { status: 403 }),
            ],
            ["403 numeric error", async () => Response.json({ error: 42 }, { status: 403 })],
            ["401 untyped error object", async () => Response.json({ error: {} }, { status: 401 })],
            ["404", async () => Response.json({ error: "not_found" }, { status: 404 })],
            ["redirect", async () => Response.redirect("https://fixture.invalid/fixture-sensitive", 307)],
            [
                "201 with tokens",
                async () => Response.json({ access_token: rotated.access, expires_in: 3600 }, { status: 201 }),
            ],
            ["200 invalid JSON", async () => new Response("fixture-sensitive")],
            ["200 array", async () => Response.json([rotated.access])],
            ["200 without access_token", ok({ refresh_token: "sk-ant-ort01-fixture-x-0000", expires_in: 3600 })],
            ["200 API key", ok({ access_token: "sk-ant-api03-fixture-key-000000", expires_in: 3600 })],
            ["200 bare prefix", ok({ access_token: "sk-ant-oat", expires_in: 3600 })],
            ["200 short access token", ok({ access_token: "sk-ant-oat01-short", expires_in: 3600 })],
            ["200 expires_in 1", ok({ access_token: rotated.access, expires_in: 1 })],
            ["200 inside Pi's margin", ok({ access_token: rotated.access, expires_in: 600 })],
            ["200 string expires_in", ok({ access_token: rotated.access, expires_in: "3600" })],
            ["200 numeric refresh_token", ok({ access_token: rotated.access, refresh_token: 42, expires_in: 3600 })],
            ["200 empty refresh_token", ok({ access_token: rotated.access, refresh_token: "", expires_in: 3600 })],
            ["200 null refresh_token", ok({ access_token: rotated.access, refresh_token: null, expires_in: 3600 })],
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
            ],
        ] as Array<[string, () => Promise<Response>]>
    ).map(([name, response]): [string, () => Promise<Response>, Outcome, string] => [
        name,
        response,
        "unconfirmed",
        "model_credential_renewal_unconfirmed",
    ]),
];
for (const [name, response, outcome, message] of outcomes) {
    void test(`refresh outcome (${name}) leaves the record ${outcome} and is never posted again`, async (t) => {
        const { env, store, file } = await fixture(t);
        await store.installLogin(stale);
        const installed = onDisk(file);
        const calls: Array<[string, RequestRedirect | undefined, boolean]> = [];
        const serviceFetch = t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
            calls.push([url, init.redirect, globalThis.fetch === serviceFetch]);
            return response();
        });
        await assert.rejects(createInstallationModels(env).models.getAuth(id), (error) => redacted(error, message));
        // The service's own fetch sends the request; it is never replaced.
        assert.deepEqual(calls, [[ANTHROPIC_TOKEN_URL, "error", true]]);
        assert.equal(globalThis.fetch, serviceFetch);
        if (outcome === "removed") {
            assert.equal(onDisk(file), undefined);
            assert.equal(await createInstallationModels(env).models.getAuth(id), undefined);
        } else if (outcome === "restored") {
            assert.deepEqual(onDisk(file), installed);
        } else {
            // Neither this process nor a restarted one uses or sends the token again.
            assert.deepEqual(Object.keys(onDisk(file)!).sort(), ["from", "since", "state"]);
            assert.equal(onDisk(file)?.from, fingerprint(stale.refresh));
            await assert.rejects(createInstallationModels(env).models.getAuth(id), { message: unconfirmedRead });
            assert.deepEqual(await otherProcess(env, "rotate"), { error: unconfirmedRead, posts: 0 });
            assert.equal(calls.length, 1);
        }
    });
}

/** Writes of the store, for injecting volume failures in this process only. */
const storeIo = ServiceAnthropicCredentials.prototype as unknown as {
    write: (at: unknown, record: { state: string }) => Promise<void>;
    syncDirectory: (at: unknown) => Promise<void>;
};

void test("if the renewing record cannot be written, nothing is posted and the login stays active", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin(stale);
    const installed = onDisk(file);
    const fetch = t.mock.method(globalThis, "fetch", () => Promise.resolve(tokenBody()));
    const write = storeIo.write;
    let failed = false;
    t.mock.method(storeIo, "write", async function (this: unknown, at: unknown, record: { state: string }) {
        if (record.state === "renewing" && !failed) {
            failed = true;
            throw new Error("fixture-sensitive EIO");
        }
        return write.call(this, at, record);
    });
    await assert.rejects(createInstallationModels(env).models.getAuth(id), (error) =>
        redacted(error, "model_credential_persist_failed"),
    );
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(onDisk(file), installed);
});

void test("a new credential that cannot be written is never handed out and the record stays renewing", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin(stale);
    const fetch = t.mock.method(globalThis, "fetch", () => Promise.resolve(tokenBody()));
    const write = storeIo.write;
    const io = t.mock.method(storeIo, "write", async function (this: unknown, at: unknown, record: { state: string }) {
        if (record.state === "active") throw new Error("fixture-sensitive ENOSPC");
        return write.call(this, at, record);
    });
    await assert.rejects(createInstallationModels(env).models.getAuth(id), (error) =>
        redacted(error, "model_credential_renewal_unconfirmed"),
    );
    io.mock.restore();
    assert.equal(onDisk(file)?.state, "renewing");
    await assert.rejects(createInstallationModels(env).models.getAuth(id), /model_credential_renewal_unconfirmed/);
    assert.deepEqual(await otherProcess(env, "rotate"), { error: unconfirmedRead, posts: 0 });
    assert.equal(fetch.mock.callCount(), 1);
});

void test("the worker that builds the request has ended before the POST, which alone decides the outcome", async (t) => {
    for (const ending of ["tokens arrive late", "the POST is cut after it may have been sent"] as const) {
        const { env, store, file } = await fixture(t);
        await store.installLogin(stale);
        const events: string[] = [];
        const terminate = Worker.prototype.terminate;
        const terminated = t.mock.method(Worker.prototype, "terminate", async function (this: Worker) {
            const code = await terminate.call(this);
            events.push("worker ended");
            return code;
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
        assert.deepEqual(events, ["worker ended", "POST"]);
        if (ending === "tokens arrive late") {
            assert.equal((result as { auth?: { apiKey?: string } })?.auth?.apiKey, rotated.access);
            assert.equal(onDisk(file)?.refresh, rotated.refresh);
        } else {
            assert.ok(redacted(result, "model_credential_renewal_unconfirmed"));
            assert.equal(onDisk(file)?.state, "renewing");
            assert.deepEqual(await otherProcess(env, "rotate"), { error: unconfirmedRead, posts: 0 });
        }
    }
});

/** Pid of a `flock` process started by `parent`, once it exists: the parent is trying to take the lock. */
async function lockAttempt(parent: number, except?: number): Promise<number> {
    for (let i = 0; i < 200; i++) {
        for (const entry of await readdir("/proc").catch(() => [])) {
            if (!/^\d+$/u.test(entry)) continue;
            const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "");
            const [, comm, rest] = /^\d+ \((.*)\) (.*)$/su.exec(stat) ?? [];
            if (comm === "flock" && Number(rest?.split(" ")[1]) === parent && Number(entry) !== except)
                return Number(entry);
        }
        await new Promise((done) => setTimeout(done, 25));
    }
    throw new Error("no_lock_attempt");
}

void test("two concurrent renewers: the first is killed during its POST and the second never posts", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin(stale);
    const pi = JSON.stringify(new URL("./pi.ts", import.meta.url).href);
    const spawnRenewer = (script: string) =>
        spawn(
            process.execPath,
            ["--input-type=module", "-e", `import { createInstallationModels } from ${pi};\n${script}`],
            {
                env: { ...env, PATH: process.env.PATH, NODE_NO_WARNINGS: "1" },
                stdio: ["ignore", "pipe", "ignore"],
            },
        );
    // The first stays alive in its POST until it is killed.
    const first = spawnRenewer(`setInterval(() => {}, 1000);
        globalThis.fetch = () => { process.stdout.write("posting\\n"); return new Promise(() => {}); };
        await createInstallationModels(process.env).models.getAuth("anthropic");`);
    t.after(() => first.kill("SIGKILL"));
    const firstExit = once(first, "exit");
    assert.equal(String((await Promise.race([once(first.stdout, "data"), firstExit]))[0]), "posting\n");
    const second = spawnRenewer(`let posts = 0;
        globalThis.fetch = async () => { posts++; return Response.json({ error: "invalid_grant" }, { status: 400 }); };
        let result;
        try { await createInstallationModels(process.env).models.getAuth("anthropic"); result = { posts }; }
        catch (error) { result = { error: error.message, posts }; }
        process.stdout.write(JSON.stringify(result));`);
    t.after(() => second.kill("SIGKILL"));
    const secondOut: Buffer[] = [];
    second.stdout.on("data", (chunk: Buffer) => secondOut.push(chunk));
    const secondExit = once(second, "exit");
    // Kill the first only once the second is waiting for the lock.
    await lockAttempt(second.pid!);
    first.kill("SIGKILL");
    assert.deepEqual(await firstExit, [null, "SIGKILL"]);
    assert.deepEqual(await secondExit, [0, null]);
    assert.deepEqual(JSON.parse(Buffer.concat(secondOut).toString()), { error: unconfirmedRead, posts: 0 });
    assert.equal(onDisk(file)?.state, "renewing");
});

void test("corrupt records, loose permissions, links and non-subscription tokens are refused", async (t) => {
    const { store, env, file } = await fixture(t);
    await store.installLogin({ ...stale, expires: Date.now() + 3_600_000 });
    const initial = await readFile(file);
    const active = JSON.parse(initial.toString());
    for (const record of [
        "fixture-sensitive",
        "null",
        JSON.stringify({ ...active, state: undefined }),
        JSON.stringify({ ...active, access: "sk-ant-api03-fixture-key-0000000" }),
        JSON.stringify({ ...active, refresh: 42 }),
        JSON.stringify({ state: "renewing", from: "fixture", since: 1 }),
        JSON.stringify({ state: "renewing", from: fingerprint("x") }),
    ]) {
        await writeFile(file, record);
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
    await assert.rejects(store.installLogin({ ...stale, access: "sk-ant-api03-fixture-key-0000000" }), {
        message: "model_credential_invalid",
    });
    await assert.rejects(store.installLogin({ ...stale, refresh: "" }), { message: "model_credential_invalid" });
    assert.equal(await store.read(id), undefined);
});

void test("links in any component, dot-dot and nesting with Codex credential locations are refused", async (t) => {
    const { env, volume, store, file } = await fixture(t);
    const refused = { message: "model_credential_path_invalid" };
    assert.throws(() => new ServiceAnthropicCredentials("relative/oauth.json"), refused);
    const codex = path.join(volume, "codex-service");
    await mkdir(codex, { mode: 0o700 });
    await mkdir(path.join(volume, "real"), { mode: 0o700 });
    await symlink(path.join(volume, "real"), path.join(volume, "link"));
    // A dangling link from the legacy Codex path to the future Anthropic login.
    await symlink(file, path.join(volume, "legacy-link.json"));
    for (const overrides of [
        { PI_ANTHROPIC_OAUTH_FILE: path.join(codex, "anthropic.json") },
        { PI_ANTHROPIC_OAUTH_FILE: path.join(codex, "nested", "deeper", "oauth.json") },
        { PI_ANTHROPIC_OAUTH_FILE: path.join(volume, "codex-service.initialized", "oauth.json") },
        { PI_ANTHROPIC_OAUTH_FILE: `${volume}/anthropic-service/../anthropic-service/oauth.json` },
        { PI_ANTHROPIC_OAUTH_FILE: `${volume}/./anthropic-service/oauth.json` },
        { PI_ANTHROPIC_OAUTH_FILE: path.join(volume, "link", "anthropic", "oauth.json") },
        { PI_ANTHROPIC_OAUTH_FILE: path.join(volume, "link", "oauth.json") },
        // The volume root holds the legacy Codex access file.
        { PI_ANTHROPIC_OAUTH_FILE: path.join(volume, "oauth.json") },
        { PI_CODEX_OAUTH_FILE: path.join(volume, "anthropic-service", "codex", "oauth.json") },
        { PI_CODEX_OAUTH_FILE: path.join(volume, "link", "codex", "oauth.json") },
        { PI_CODEX_OAUTH_FILE: `${volume}/x/../codex-service/oauth.json` },
        { PI_CODEX_ACCESS_FILE: path.join(volume, "legacy-link.json") },
        { PI_CODEX_ACCESS_FILE: path.join(volume, "link", "codex-access.json") },
    ])
        assert.throws(() => createInstallationModels({ ...env, ...overrides }), refused);
    // A sibling whose name only starts like the Codex directory is distinct.
    createInstallationModels({
        ...env,
        PI_ANTHROPIC_OAUTH_FILE: path.join(volume, "codex-service-anthropic", "x.json"),
    });
    for (const value of [undefined, ""]) {
        const defaults = ServiceAnthropicCredentials.fromEnv({ PI_ANTHROPIC_OAUTH_FILE: value });
        assert.equal((defaults as unknown as { file: string }).file, "/data/anthropic-service/oauth.json");
    }
    // Rechecked under the lock: a directory swapped for a link after construction is refused before any write.
    await store.installLogin({ ...stale, expires: Date.now() + 3_600_000 });
    const directory = path.dirname(file);
    await rename(directory, path.join(volume, "moved"));
    await symlink(path.join(volume, "moved"), directory);
    await assert.rejects(store.read(id), refused);
    await assert.rejects(store.delete(id), refused);
    assert.ok((await stat(path.join(volume, "moved", "oauth.json"))).isFile());
});

void test("a second login is refused and competing logins cannot overwrite the winner", async (t) => {
    const { env, store, file } = await fixture(t);
    const script = `import { installServiceAnthropicLogin } from ${JSON.stringify(new URL("./ServiceAnthropicCredentials.ts", import.meta.url).href)};
        try { await installServiceAnthropicLogin({access: process.argv[1], refresh: 'sk-ant-ort01-fixture-r-0000', expires: 1}); }
        catch (error) { if (error.message !== 'model_credential_already_installed') throw error; process.exitCode = 2; }`;
    const candidates = ["sk-ant-oat01-fixture-candidate-a", "sk-ant-oat01-fixture-candidate-b"];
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
    assert.equal(JSON.parse(winner.toString()).access, candidates[codes.indexOf(0)]);
    await assert.rejects(store.installLogin({ ...stale, expires: Date.now() + 3_600_000 }), {
        message: "model_credential_already_installed",
    });
    assert.deepEqual(await readFile(file), winner);
    // A renewing record also counts as installed: replacement moves it away first.
    await writeFile(file, JSON.stringify({ state: "renewing", from: fingerprint(stale.refresh), since: 1 }));
    await assert.rejects(store.installLogin({ ...stale, expires: Date.now() + 3_600_000 }), {
        message: "model_credential_already_installed",
    });
    await store.delete(id);
    assert.equal(onDisk(file), undefined);
    assert.equal(await createInstallationModels(env).models.getAuth(id), undefined);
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
    const { env, store, volume, file } = await fixture(t);
    await store.installLogin({ ...stale, expires: Date.now() + 3_600_000 });
    const previous = process.env;
    process.env = { ...previous, ...env };
    const pi = path.join(volume, "dm", "pi-anthropic.sqlite");
    await mkdir(path.dirname(pi));
    try {
        const conversation = await PiConversation.open(pi, "Test", "", "claude-sonnet-4-6");
        try {
            await writeFile(file, JSON.stringify({ ...onDisk(file), expires: 1 }));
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
        const error = await PiConversation.open(pi, "Test", "", "claude-sonnet-4-6").catch((e: unknown) => e);
        assert.equal(credentialFailureCode(error), "model_credential_renewal_unconfirmed");
        assert.ok(!inspect(error, { depth: 12 }).includes("fixture-sensitive"));
    } finally {
        process.env = previous;
    }
    await assert.rejects(store.read(id), { message: "model_credential_renewal_unconfirmed" });
    for (const [message, code] of [
        ["Credential store modify failed for anthropic: anthropic_oauth_revoked", "anthropic_oauth_revoked"],
        [
            "Credential store modify failed for anthropic: model_credential_login_required",
            "model_credential_login_required",
        ],
        ["model_not_configured", "model_not_configured"],
        ["fixture-sensitive: provider text", undefined],
        ["Credential store modify failed for anthropic: fixture-sensitive", undefined],
    ] as const)
        assert.equal(credentialFailureCode(new Error(message)), code);
    assert.equal(credentialFailureCode("model_not_configured"), undefined);
});

void test("the store redacts refresh errors and keeps only the classified reason", async (t) => {
    const { file, env } = await fixture(t);
    const codex = { directories: [path.dirname(env.PI_CODEX_OAUTH_FILE)], files: [env.PI_CODEX_ACCESS_FILE] };
    for (const [thrown, message, state] of [
        [
            new Error("fixture-sensitive", { cause: new Error(`body=${rotated.refresh}`) }),
            "model_credential_renewal_unconfirmed",
            "renewing",
        ],
        [new AnthropicOAuthRejected("forbidden"), "model_credential_renewal_unconfirmed", "renewing"],
        [new AnthropicOAuthRejected("revoked"), "anthropic_oauth_revoked", undefined],
        [new AnthropicRefreshNotSent(), "model_credential_refresh_failed", "active"],
    ] as const) {
        await rm(path.dirname(file), { recursive: true, force: true });
        const store = new ServiceAnthropicCredentials(file, codex, async () => {
            throw thrown;
        });
        await store.installLogin(stale);
        const error = await store.modify(id, async () => undefined).catch((e: unknown) => e);
        assert.ok(error instanceof Error && error.message === message);
        const text = inspect(error, { depth: 12 });
        assert.ok(!["fixture-sensitive", rotated.refresh, stale.refresh].some((secret) => text.includes(secret)));
        assert.equal(onDisk(file)?.state, state);
    }
});

void test("one refresh token is never posted twice, whatever the endpoint answers", async (t) => {
    for (const response of [
        () => Response.json({ error: "invalid_grant" }, { status: 401 }),
        () => Response.json({ error: { type: "invalid_grant" } }, { status: 403 }),
        () => Response.json({ error: { type: "authentication_error" } }, { status: 401 }),
        () => Response.json({ error: "rate_limit_error" }, { status: 429 }),
    ]) {
        const { env, store } = await fixture(t);
        await store.installLogin(stale);
        const sent: string[] = [];
        const fetch = t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
            sent.push(JSON.parse(init.body as string).refresh_token);
            return Promise.resolve(response());
        });
        for (let i = 0; i < 3; i++)
            await createInstallationModels(env)
                .models.getAuth(id)
                .catch(() => undefined);
        assert.deepEqual((await otherProcess(env, "rotate")).posts, 0);
        fetch.mock.restore();
        assert.deepEqual(sent, [stale.refresh]);
    }
});

void test("the refresh boundary returns only fixed errors", async (t) => {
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
                    { status: 403 },
                ),
            "anthropic_oauth_refresh_unconfirmed",
        ],
        [
            () =>
                Response.json(
                    { error: "invalid_grant", error_description: `fixture-sensitive ${rotated.refresh}` },
                    {
                        status: 400,
                    },
                ),
            "anthropic_oauth_revoked",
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
        assert.ok(!["fixture-sensitive", refresh, rotated.refresh].some((secret) => text.includes(secret)));
    }
});

/** Install a login in a separate process whose `lstat` of the record follows `plan`, one entry per call. */
async function installWithReads(env: NodeJS.ProcessEnv, file: string, plan: string[]): Promise<string> {
    const script = `import fs from "node:fs/promises";
        import { syncBuiltinESMExports } from "node:module";
        const [file, plan] = process.argv.slice(1);
        const steps = plan.split(",");
        const lstat = fs.lstat;
        fs.lstat = async (target, ...rest) => {
            // The store reaches the record through its held directory descriptor: match the record's name.
            if (String(target).endsWith("/" + file.split("/").at(-1)) && steps.length) {
                const step = steps.shift();
                if (step !== "real") throw Object.assign(new Error("fixture-sensitive"), { code: step });
            }
            return lstat(target, ...rest);
        };
        syncBuiltinESMExports();
        const { installServiceAnthropicLogin } = await import(${JSON.stringify(new URL("./ServiceAnthropicCredentials.ts", import.meta.url).href)});
        try {
            await installServiceAnthropicLogin({ access: "sk-ant-oat01-fixture-intruder-access", refresh: "sk-ant-ort01-fixture-intruder-0000", expires: Date.now() + 3600000 });
            process.stdout.write("installed");
        } catch (error) {
            process.stdout.write(error.message);
        }`;
    const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--input-type=module", "-e", script, file, plan.join(",")],
        { env: { ...env, PATH: process.env.PATH, NODE_NO_WARNINGS: "1" } },
    );
    return stdout;
}

void test("only ENOENT reads as an empty store: a failed read never lets a login overwrite a record", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin({ ...stale, expires: Date.now() + 3_600_000 });
    const active = await readFile(file, "utf8");
    const renewing = JSON.stringify({ state: "renewing", from: fingerprint(stale.refresh), since: 1 });
    for (const [record, plan, outcome] of [
        // I/O error on the first read, under the lock.
        [active, ["EIO"], "model_credential_invalid"],
        [active, ["EACCES"], "model_credential_invalid"],
        // The first read missed the record; the second read under the lock fails or finds it.
        [active, ["ENOENT", "EIO"], "model_credential_invalid"],
        [active, ["ENOENT", "real"], "model_credential_already_installed"],
        [renewing, ["ENOENT", "real"], "model_credential_already_installed"],
        ["fixture-unreadable", ["ENOENT", "real"], "model_credential_invalid"],
    ] as const) {
        await writeFile(file, record);
        assert.equal(await installWithReads(env, file, [...plan]), outcome);
        assert.equal(await readFile(file, "utf8"), record);
    }
});

void test("a request that could not be prepared was never sent: the login stays active and is retried", async (t) => {
    const { env, file } = await fixture(t);
    const codex = { directories: [path.dirname(env.PI_CODEX_OAUTH_FILE)], files: [env.PI_CODEX_ACCESS_FILE] };
    // A credential the worker cannot receive makes `new Worker` throw before any request exists.
    const broken = new ServiceAnthropicCredentials(file, codex, (credential, signal) =>
        refreshServiceAnthropic({ ...credential, unclonable: () => undefined }, signal),
    );
    await broken.installLogin(stale);
    const installed = onDisk(file);
    const fetch = t.mock.method(globalThis, "fetch", () => Promise.resolve(tokenBody()));
    const error = await broken.modify(id, async () => undefined).catch((e: unknown) => e);
    assert.ok(error instanceof Error && error.message === "model_credential_refresh_failed");
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(onDisk(file), installed);
    // The next use sends the same, still unspent, token once.
    assert.equal((await createInstallationModels(env).models.getAuth(id))?.auth.apiKey, rotated.access);
    assert.equal(fetch.mock.callCount(), 1);
});

void test("a failed directory sync after the new record's rename puts renewing back before the lock is released", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin(stale);
    const fetch = t.mock.method(globalThis, "fetch", () => Promise.resolve(tokenBody()));
    const sync = storeIo.syncDirectory;
    // Syncs: confirming the login on Pi's read and on the refresh, after `renewing`, after the new `active` record
    // (failing), after the rollback.
    let syncs = 0;
    const io = t.mock.method(storeIo, "syncDirectory", async function (this: unknown, at: unknown) {
        if (++syncs === 4) throw new Error("fixture-sensitive EIO");
        return sync.call(this, at);
    });
    await assert.rejects(createInstallationModels(env).models.getAuth(id), (error) =>
        redacted(error, "model_credential_renewal_unconfirmed"),
    );
    io.mock.restore();
    assert.equal(syncs, 5);
    assert.deepEqual(Object.keys(onDisk(file)!).sort(), ["from", "since", "state"]);
    assert.equal(onDisk(file)?.state, "renewing");
    assert.deepEqual(await otherProcess(env, "rotate"), { error: unconfirmedRead, posts: 0 });
    assert.equal(fetch.mock.callCount(), 1);
});

void test("a volume directory swapped while waiting for the lock is refused after the lock is taken", async (t) => {
    const { volume, store, file } = await fixture(t);
    await store.installLogin({ ...stale, expires: Date.now() + 3_600_000 });
    // Hold the lock from another process until the store is waiting for it.
    // `-o` keeps the lock in flock itself, not in its child, so killing the group releases it.
    const holder = spawn("/usr/bin/flock", ["-o", "-x", volume, "sleep", "30"], { stdio: "ignore", detached: true });
    const release = () => {
        try {
            process.kill(-holder.pid!, "SIGKILL");
        } catch {
            // Already gone.
        }
    };
    t.after(release);
    for (let i = 0; spawnSync("/usr/bin/flock", ["-xn", volume, "true"]).status !== 1; i++) {
        assert.ok(i < 200, "holder_never_locked");
        await new Promise((done) => setTimeout(done, 25));
    }
    const reading = store.read(id).catch((e: unknown) => e);
    await lockAttempt(process.pid, holder.pid);
    // Swap the volume for an empty directory at the same path, then release the lock.
    const moved = `${volume}-moved`;
    t.after(() => rm(moved, { recursive: true, force: true }));
    await rename(volume, moved);
    await mkdir(volume, { mode: 0o700 });
    release();
    const result = await reading;
    assert.ok(result instanceof Error && result.message === "model_credential_path_invalid");
    assert.ok((await stat(path.join(moved, "anthropic-service", "oauth.json"))).isFile());
    assert.equal(path.dirname(path.dirname(file)), volume);
});

void test("a deadline that expires while the worker ends sends nothing and keeps the login active", async (t) => {
    const { env, file } = await fixture(t);
    const codex = { directories: [path.dirname(env.PI_CODEX_OAUTH_FILE)], files: [env.PI_CODEX_ACCESS_FILE] };
    const deadline = new AbortController();
    const store = new ServiceAnthropicCredentials(file, codex, (credential) =>
        refreshServiceAnthropic(credential, deadline.signal),
    );
    await store.installLogin(stale);
    const installed = onDisk(file);
    const terminate = Worker.prototype.terminate;
    const terminated = t.mock.method(Worker.prototype, "terminate", async function (this: Worker) {
        deadline.abort();
        return terminate.call(this);
    });
    // Like the real fetch, an aborted signal sends nothing.
    const sent: string[] = [];
    const fetch = t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
        init.signal?.throwIfAborted();
        sent.push(JSON.parse(init.body as string).refresh_token);
        return Promise.resolve(tokenBody());
    });
    const error = await store.modify(id, async () => undefined).catch((e: unknown) => e);
    terminated.mock.restore();
    assert.ok(error instanceof Error && error.message === "model_credential_refresh_failed");
    assert.deepEqual(sent, []);
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(onDisk(file), installed);
});

void test("a 200 that returns the refresh token just sent never lets that token be sent again", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin(stale);
    const sent: string[] = [];
    t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(init.body as string).refresh_token);
        return Promise.resolve(
            Response.json({ access_token: rotated.access, refresh_token: stale.refresh, expires_in: 3600 }),
        );
    });
    assert.equal((await createInstallationModels(env).models.getAuth(id))?.auth.apiKey, rotated.access);
    const record = onDisk(file)!;
    assert.equal("refresh" in record, false);
    // Advance past expiry for every process at once: the record's own clock says it is due.
    await writeFile(file, JSON.stringify({ ...record, expires: 1 }));
    for (let i = 0; i < 2; i++)
        await assert.rejects(createInstallationModels(env).models.getAuth(id), /model_credential_login_required/);
    const other = await otherProcess(env, "rotate");
    assert.deepEqual(other, {
        error: "Credential store modify failed for anthropic: model_credential_login_required",
        posts: 0,
    });
    assert.deepEqual(sent, [stale.refresh]);
});

void test("a failed close of a staged record leaves no temporary file with the credential", async (t) => {
    const { store, file } = await fixture(t);
    const probe = await open(path.join(path.dirname(path.dirname(file)), "probe"), "w");
    const handles = Object.getPrototypeOf(probe) as { writeFile: (data: string) => Promise<void> };
    await probe.close();
    // `close` is an own property of each handle: fail it, after really closing, on the handle that wrote the login.
    const writeFile = handles.writeFile;
    t.mock.method(handles, "writeFile", async function (this: { close: () => Promise<void> }, data: string) {
        if (data.includes(stale.access)) {
            const close = this.close;
            this.close = async () => {
                await close.call(this);
                throw Object.assign(new Error("fixture-sensitive"), { code: "EIO" });
            };
        }
        return writeFile.call(this, data);
    });
    await assert.rejects(store.installLogin(stale), { code: "EIO" });
    assert.deepEqual(await readdir(path.dirname(file)), []);
});

void test("an active record is used only after its durability is confirmed under the lock", async (t) => {
    const { env, store, file } = await fixture(t);
    await store.installLogin({ ...stale, expires: Date.now() + 3_600_000 });
    // As after a writer killed between the rename and the directory sync: the record is there, not yet durable.
    const sync = storeIo.syncDirectory;
    const io = t.mock.method(storeIo, "syncDirectory", async () => {
        throw Object.assign(new Error("fixture-sensitive"), { code: "EIO" });
    });
    await assert.rejects(store.read(id), { message: "model_credential_persist_failed" });
    await assert.rejects(createInstallationModels(env).models.getAuth(id), /model_credential_persist_failed/);
    io.mock.restore();
    let syncs = 0;
    t.mock.method(storeIo, "syncDirectory", async function (this: unknown, at: unknown) {
        syncs++;
        return sync.call(this, at);
    });
    assert.equal((await store.read(id))?.access, stale.access);
    assert.equal(syncs, 1);
    assert.equal(onDisk(file)?.state, "active");
});

void test("a volume swapped right after the lock check cannot make two operations send one refresh token", async (t) => {
    const { env, store: first, volume } = await fixture(t);
    await first.installLogin(stale);
    // Another volume with its own expired login, swapped in at the configured path.
    const other = `${volume}-other`;
    const old = `${volume}-old`;
    t.after(() => rm(other, { recursive: true, force: true }));
    t.after(() => rm(old, { recursive: true, force: true }));
    await mkdir(other, { mode: 0o700 });
    const otherLogin = {
        access: "sk-ant-oat01-fixture-other-volume-access",
        refresh: `sk-ant-ort01-fixture-other-volume-${randomUUID()}`,
        expires: 1,
    };
    await new ServiceAnthropicCredentials(path.join(other, "anthropic-service", "oauth.json")).installLogin(otherLogin);
    const second = ServiceAnthropicCredentials.fromEnv(env);
    const proto = ServiceAnthropicCredentials.prototype as unknown as Record<
        "load" | "stage",
        (...args: unknown[]) => Promise<unknown>
    >;
    let swapped!: () => void;
    const swap = new Promise<void>((done) => (swapped = done));
    let secondLoaded!: () => void;
    const loadedBySecond = new Promise<void>((done) => (secondLoaded = done));
    const load = proto.load;
    let firstLoads = 0;
    t.mock.method(proto, "load", async function (this: unknown, ...args: unknown[]) {
        // Right after the first operation checked its locked volume, swap the path.
        if (this === first && ++firstLoads === 1) {
            await rename(volume, old);
            await rename(other, volume);
            swapped();
        }
        const record = await load.apply(this, args);
        if (this === second) secondLoaded();
        return record;
    });
    const stage = proto.stage;
    let paused = false;
    t.mock.method(proto, "stage", async function (this: unknown, ...args: unknown[]) {
        // The first operation writes `renewing` only after the second one has read its record.
        if (this === first && !paused) {
            paused = true;
            await loadedBySecond;
        }
        return stage.apply(this, args);
    });
    const sent: string[] = [];
    t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
        const refresh = JSON.parse(init.body as string).refresh_token as string;
        sent.push(refresh);
        return Promise.resolve(
            Response.json({
                access_token: `sk-ant-oat01-fixture-renewed-${sent.length}-access`,
                refresh_token: `sk-ant-ort01-fixture-renewed-${randomUUID()}`,
                expires_in: 3600,
            }),
        );
    });
    const firstRun = first.modify(id, async () => undefined).catch((e: unknown) => e);
    await swap;
    const secondRun = second.modify(id, async () => undefined).catch((e: unknown) => e);
    await Promise.all([firstRun, secondRun]);
    // Each operation renewed the login of the directory it locked; no token went to two requests.
    assert.equal(new Set(sent).size, sent.length);
    assert.deepEqual([...sent].sort(), [otherLogin.refresh, stale.refresh].sort());
});

void test("a failed close of the store directory still releases the lock and keeps the operation's error", async (t) => {
    const { store, volume, file } = await fixture(t);
    await store.installLogin({ ...stale, expires: Date.now() + 3_600_000 });
    const proto = ServiceAnthropicCredentials.prototype as unknown as {
        load: (at: { close: () => Promise<void> }) => Promise<unknown>;
    };
    const load = proto.load;
    // Close the held store directory for real, then report EIO, on every operation.
    t.mock.method(proto, "load", async function (this: unknown, at: { close: () => Promise<void> }) {
        const close = at.close.bind(at);
        at.close = async () => {
            await close();
            throw Object.assign(new Error("fixture-sensitive"), { code: "EIO" });
        };
        return load.call(this, at);
    });
    const unlocked = () => spawnSync("/usr/bin/flock", ["-xn", volume, "true"]).status === 0;
    // Only the close failed: its error surfaces, and the lock is free right away.
    await assert.rejects(store.read(id), { code: "EIO" });
    assert.ok(unlocked());
    // The operation failed too: its own error wins, and the lock is still free.
    await writeFile(file, JSON.stringify({ state: "renewing", from: fingerprint(stale.refresh), since: 1 }));
    await assert.rejects(store.read(id), { message: "model_credential_renewal_unconfirmed" });
    assert.ok(unlocked());
});
