/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createMachineTools } from "./machineTools.ts";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";
import type { MachineArtifact } from "./MachineArtifact.ts";
import { CodexAccessCredentials } from "./CodexAccessCredentials.ts";
import {
    PiConversation,
    conversationFile,
    createInstallationModels,
    credentialFailureCode,
    guardRoomModels,
} from "./pi.ts";

void test("real Pi storage deduplicates the Matrix event across reopening", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-pi-"));
    const models = createModels();
    const provider = fauxProvider();
    provider.setResponses([fauxAssistantMessage("Olá, BizzAdd.")]);
    models.setProvider(provider.provider);
    const storagePath = path.join(dir, "pi.sqlite");
    let harness = await Harness.open(
        await openNodeSqliteStorage(storagePath),
        { models, registry: createRegistry() },
        BACKGROUND_CONTEXT,
    );
    try {
        await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
        let conversation = new PiConversation(harness);
        assert.equal(await conversation.reply("$message", "Olá"), "Olá, BizzAdd.");
        await conversation.close();
        harness = await Harness.open(
            await openNodeSqliteStorage(storagePath),
            { models, registry: createRegistry() },
            BACKGROUND_CONTEXT,
        );
        conversation = new PiConversation(harness);
        assert.equal(await conversation.reply("$message", "Olá"), "Olá, BizzAdd.");
    } finally {
        await harness.close(BACKGROUND_CONTEXT);
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("Anthropic resolves only the installation API key for its catalog", async () => {
    const key = "sk-ant-api03-test-only";
    const { models, provider } = createInstallationModels({
        PI_PROVIDER: "anthropic",
        ANTHROPIC_API_KEY: key,
        ANTHROPIC_AUTH_TOKEN: "unused-bearer",
        ANTHROPIC_OAUTH_TOKEN: "unused-subscription",
        OPENAI_API_KEY: "unused-openai",
    });
    assert.equal(provider, "anthropic");
    assert.equal(models.getModel(provider, "claude-sonnet-4-6")?.api, "anthropic-messages");
    assert.equal(models.getModel(provider, "gpt-6.1-sol"), undefined);
    assert.deepEqual((await models.getAuth(provider))?.auth, { apiKey: key });
    assert.equal(await models.getAuth("openai"), undefined);
    assert.equal(await models.getAuth("openai-codex"), undefined);
});

void test("Anthropic rejects invalid keys without disclosing them or falling back", () => {
    for (const key of [
        undefined,
        "",
        " ",
        42,
        "sk-other-provider",
        "sk-ant-oat01-test-only",
        "Bearer synthetic",
        "sk-ant-api03-test-only\n",
        "sk-ant-api03-test only",
        "sk-ant-api03-prefix-sk-ant-oat01-suffix",
    ]) {
        assert.throws(
            () =>
                createInstallationModels({
                    PI_PROVIDER: "anthropic",
                    ANTHROPIC_API_KEY: key as string | undefined,
                    ANTHROPIC_AUTH_TOKEN: "unused-bearer",
                    ANTHROPIC_OAUTH_TOKEN: "unused-subscription",
                    ANTHROPIC_FEDERATION_RULE_ID: "unused-rule",
                    ANTHROPIC_ORGANIZATION_ID: "unused-org",
                    ANTHROPIC_IDENTITY_TOKEN_FILE: "unused-path",
                    OPENAI_API_KEY: "unused-openai",
                    PI_CODEX_ACCESS_FILE: "unused-codex-path",
                }),
            { message: "ANTHROPIC_API_KEY must be an Anthropic API key" },
        );
    }
});

void test("Anthropic refuses an existing DM bound to another model without replacing its history", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-provider-switch-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "pi.sqlite");
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    const open = async () =>
        Harness.open(await openNodeSqliteStorage(file), { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
    const original = await open();
    try {
        await original.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
        faux.setResponses([fauxAssistantMessage("saved answer")]);
        assert.equal(await new PiConversation(original).reply("$saved", "saved input"), "saved answer");
    } finally {
        await original.close(BACKGROUND_CONTEXT);
    }
    const previous = process.env;
    process.env = { ...previous, PI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-api03-test-only" };
    try {
        await assert.rejects(
            async () => {
                const conversation = await PiConversation.open(file, "Test", "", "claude-sonnet-4-6");
                await conversation.close();
            },
            { message: "model_mismatch_existing_conversation" },
        );
        const fresh = path.join(dir, "fresh.sqlite");
        await assert.rejects(PiConversation.open(fresh, "Test", "", "gpt-6.1-sol"), /model_not_supported/);
        for (let i = 0; i < 2; i++) {
            const compatible = await PiConversation.open(fresh, "Test", "", "claude-sonnet-4-6");
            await compatible.close();
        }
        const restored = await open();
        try {
            const root = await restored.root(BACKGROUND_CONTEXT);
            assert.deepEqual((await root.agent(BACKGROUND_CONTEXT)).model, { provider: "faux", modelId: "faux-1" });
            assert.equal(await new PiConversation(restored).reply("$saved", "saved input"), "saved answer");
            assert.equal(faux.state.callCount, 1);
        } finally {
            await restored.close(BACKGROUND_CONTEXT);
        }
    } finally {
        process.env = previous;
    }
});

void test("Anthropic opens its own empty Pi file and leaves the Codex history file untouched", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-provider-file-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const env of [{}, { PI_PROVIDER: "openai" }, { PI_PROVIDER: "openai-codex" }])
        assert.equal(conversationFile(dir, env), path.join(dir, "pi.sqlite"));
    const anthropic = { PI_PROVIDER: "anthropic" };
    assert.equal(conversationFile(dir, anthropic), path.join(dir, "pi-anthropic.sqlite"));
    const codex = path.join(dir, "pi.sqlite");
    writeFileSync(codex, "fixture-codex-history");
    const previous = process.env;
    process.env = { ...previous, ...anthropic, ANTHROPIC_API_KEY: "sk-ant-api03-test-only" };
    try {
        const conversation = await PiConversation.open(conversationFile(dir), "Test", "", "claude-sonnet-4-6");
        await conversation.close();
    } finally {
        process.env = previous;
    }
    assert.equal(readFileSync(codex, "utf8"), "fixture-codex-history");
});

const proxyKey = "element-agents-proxy-key-0123456789abcdef";

/** Environment of an installation in proxy mode, plus every ambient credential the mode must ignore. */
function proxyEnvironment(url: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
        PI_PROVIDER: "anthropic",
        PI_ANTHROPIC_AUTH: "proxy",
        ANTHROPIC_PROXY_URL: url,
        ANTHROPIC_PROXY_KEY: proxyKey,
        ANTHROPIC_API_KEY: "sk-ant-api03-unused",
        ANTHROPIC_AUTH_TOKEN: "unused-bearer",
        ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat01-unused",
        OPENAI_API_KEY: "unused-openai",
        ...overrides,
    };
}

void test("Anthropic proxy mode resolves only the proxy key and address", async () => {
    const { models, provider } = createInstallationModels(proxyEnvironment("http://anthropic-proxy:8788"));
    assert.equal(provider, "anthropic");
    assert.equal(models.getModel(provider, "claude-sonnet-4-6")?.api, "anthropic-messages");
    assert.deepEqual((await models.getAuth(provider))?.auth, {
        apiKey: proxyKey,
        baseUrl: "http://anthropic-proxy:8788",
    });
    assert.equal(models.getProviders().find((p) => p.id === provider)?.auth.oauth, undefined);
    assert.equal(await models.getAuth("openai"), undefined);
    assert.equal(await models.getAuth("openai-codex"), undefined);
});

void test("Anthropic proxy mode rejects a subscription-looking key and unsafe addresses", () => {
    const keys = [
        undefined,
        "",
        "short",
        "element-agents-proxy-key with space-0123456789",
        "element-agents-proxy-key-0123456789-sk-ant-oat01-x",
        "sk-ant-oat01-0123456789abcdef0123456789abcdef",
        "x".repeat(257),
    ];
    for (const key of keys)
        assert.throws(
            () =>
                createInstallationModels(proxyEnvironment("http://anthropic-proxy:8788", { ANTHROPIC_PROXY_KEY: key })),
            { message: "anthropic_proxy_key_invalid" },
        );
    const urls = [
        undefined,
        "",
        "anthropic-proxy:8788",
        "ftp://anthropic-proxy",
        "http://user:pass@anthropic-proxy:8788",
        "http://anthropic-proxy:8788/v1",
        "http://anthropic-proxy:8788/?x=1",
        "http://anthropic-proxy:8788/#x",
    ];
    for (const url of urls)
        assert.throws(() => createInstallationModels(proxyEnvironment("", { ANTHROPIC_PROXY_URL: url })), {
            message: "anthropic_proxy_url_invalid",
        });
    for (const auth of ["oauth", "subscription"])
        assert.throws(() => createInstallationModels(proxyEnvironment("http://p:1", { PI_ANTHROPIC_AUTH: auth })), {
            message: "model_provider_not_supported",
        });
});

void test("proxy configuration failures reach the operator log as fixed codes only", () => {
    for (const env of [
        proxyEnvironment("http://p:1", { ANTHROPIC_PROXY_KEY: "sk-ant-oat01-0123456789abcdef0123456789abcdef" }),
        proxyEnvironment("ftp://p"),
    ]) {
        let failure: unknown;
        try {
            createInstallationModels(env);
        } catch (error) {
            failure = error;
        }
        assert.match(String(credentialFailureCode(failure)), /^anthropic_proxy_(key|url)_invalid$/);
    }
    assert.equal(credentialFailureCode(new Error("503 anthropic_proxy_login_required sk-ant-oat01-x")), undefined);
    assert.equal(credentialFailureCode("anthropic_proxy_key_invalid"), undefined);
});

/** One complete streamed Messages response with only text. */
function textStream(text: string): string {
    const events: [string, unknown][] = [
        [
            "message_start",
            {
                type: "message_start",
                message: {
                    id: "msg_fixture",
                    type: "message",
                    role: "assistant",
                    model: "claude-sonnet-4-6",
                    content: [],
                    stop_reason: null,
                    usage: { input_tokens: 3, output_tokens: 0 },
                },
            },
        ],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }],
        ["message_stop", { type: "message_stop" }],
    ];
    return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

void test("Anthropic proxy mode sends Pi's plain API-key request to the proxy, without Pi's subscription imitation", async (t) => {
    const requests: { url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
    const proxy = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            requests.push({
                url: request.url ?? "",
                headers: request.headers,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            });
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(textStream("proxied answer"));
        });
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    t.after(() => proxy.close());
    const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-proxy-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const machine = {} as FirecrackerMachine;
    const conversation = await PiConversation.open(
        conversationFile(dir, { PI_PROVIDER: "anthropic" }),
        "Ada",
        "Helps the newsroom.",
        "claude-sonnet-4-6",
        { prepare: async () => {}, machine, record: () => {} },
        undefined,
        () => createInstallationModels(proxyEnvironment(url)),
    );
    try {
        assert.equal(await conversation.reply("$event", "hello"), "proxied answer");
    } finally {
        await conversation.close();
    }
    assert.equal(requests.length, 1);
    const [sent] = requests;
    assert.match(sent.url, /^\/v1\/messages(\?beta=true)?$/);
    assert.equal(sent.headers["x-api-key"], proxyKey);
    assert.equal(sent.headers.authorization, undefined);
    assert.doesNotMatch(String(sent.headers["anthropic-beta"] ?? ""), /claude-code|oauth/);
    assert.notEqual(sent.headers["x-app"], "cli");
    const system = JSON.stringify(sent.body.system);
    assert.doesNotMatch(system, /Claude Code/);
    assert.match(system, /Your name is Ada\. Helps the newsroom\./);
    const tools = (sent.body.tools as { name: string }[]).map((tool) => tool.name);
    assert.deepEqual(tools.toSorted(), ["read_file", "restart_machine", "write_file"]);
    // The real prompt and tool names the proxy rewrites; kept visible for its default replacement list.
    t.diagnostic(`system=${system} tools=${tools.join(",")}`);
});

void test("selects Codex explicitly and resolves only the lab access credential", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-auth-"));
    const file = path.join(dir, "access.json");
    const initial = JSON.stringify({ access: "lab-only-token", expires: Date.now() + 3_600_000 });
    writeFileSync(file, initial, { mode: 0o600 });
    try {
        const { models, provider } = createInstallationModels({
            PI_PROVIDER: "openai-codex",
            PI_CODEX_ACCESS_FILE: file,
            PI_CODEX_OAUTH_FILE: path.join(dir, "service", "oauth.json"),
            OPENAI_API_KEY: "must-not-use-this-provider",
        });
        assert.equal(provider, "openai-codex");
        assert.ok(models.getModel(provider, "gpt-6.1-sol"));
        assert.equal((await models.getAuth(provider))?.auth.apiKey, "lab-only-token");
        assert.equal(await models.getAuth("openai"), undefined);
        const store = new CodexAccessCredentials(file);
        assert.deepEqual(await store.list(), [{ providerId: "openai-codex", type: "oauth" }]);
        assert.equal(await store.read("openai"), undefined);
        await assert.rejects(store.modify(), /model_credential_read_only/);
        await assert.rejects(store.delete(), /model_credential_read_only/);
        assert.equal(readFileSync(file, "utf8"), initial);
        writeFileSync(file, JSON.stringify({ access: "replaced-by-owner", expires: Date.now() + 3_600_000 }));
        assert.equal((await models.getAuth(provider))?.auth.apiKey, "replaced-by-owner");
        writeFileSync(file, JSON.stringify({ access: "expired", expires: Date.now() + 60_000 }));
        await assert.rejects(store.read(provider), /model_credential_expired/);
        await assert.rejects(models.getAuth(provider));
        for (const content of ["null", "{}", "invalid-json", '{"access":42,"expires":9999999999999}']) {
            writeFileSync(file, content);
            await assert.rejects(store.read(provider), /model_credential_invalid/);
        }
        rmSync(file);
        await assert.rejects(store.read(provider), /model_credential_invalid/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("keeps API-key support and rejects missing or unknown provider configuration", async () => {
    const { models, provider } = createInstallationModels({ OPENAI_API_KEY: "test-only-api-key" });
    assert.equal(provider, "openai");
    assert.equal((await models.getAuth(provider))?.auth.apiKey, "test-only-api-key");
    assert.throws(() => createInstallationModels({}), /model_not_configured/);
    // Selecting Codex configures its default private paths, not the ambient OpenAI API key.
    assert.equal(
        createInstallationModels({ PI_PROVIDER: "openai-codex", OPENAI_API_KEY: "wrong" }).provider,
        "openai-codex",
    );
    assert.throws(() => createInstallationModels({ PI_PROVIDER: "unknown" }), /model_provider_not_supported/);
});

void test("Pi invokes the bound workspace tools and records the real artifact once", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-tools-"));
    const models = createModels();
    const faux = fauxProvider();
    faux.setResponses([
        fauxAssistantMessage(fauxToolCall("write_file", { path: "report.txt", content: "From Pi" }), {
            stopReason: "toolUse",
        }),
        fauxAssistantMessage("Arquivo pronto."),
    ]);
    models.setProvider(faux.provider);
    const calls: string[] = [];
    const artifacts: MachineArtifact[] = [];
    const machine = {
        file: async (op: string, id: string, path: string, content: string) => {
            calls.push(`${op}:${path}`);
            return { path, content, sha256: "verified-by-machine-client" };
        },
    } as unknown as FirecrackerMachine;
    const registry = createRegistry();
    registry.install(createMachineTools(machine, (_id, file) => artifacts.push(file)));
    const harness = await Harness.open(
        await openNodeSqliteStorage(path.join(dir, "pi.sqlite")),
        { models, registry },
        BACKGROUND_CONTEXT,
    );
    try {
        await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
        const conversation = new PiConversation(harness);
        assert.equal(await conversation.reply("$files", "Crie um arquivo"), "Arquivo pronto.");
        assert.equal(await conversation.reply("$files", "Crie um arquivo"), "Arquivo pronto.");
        assert.deepEqual(calls, ["write:report.txt"]);
        assert.equal(artifacts[0].content, "From Pi");
    } finally {
        await harness.close(BACKGROUND_CONTEXT);
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("room models deny dispatch and deferred recovery even when a Pi extension error would be ignored", async () => {
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage("allowed")]);
    let allowed = true;
    guardRoomModels(models, async () => {
        if (!allowed) throw new Error("room_revoked");
    });
    assert.equal((await models.completeSimple(faux.getModel(), { messages: [] })).stopReason, "stop");
    assert.equal(faux.state.callCount, 1);
    allowed = false;
    const denied = await models.completeSimple(faux.getModel(), { messages: [] });
    assert.equal(denied.stopReason, "error");
    assert.match(denied.errorMessage ?? "", /room_revoked/);
    assert.equal(faux.state.callCount, 1);
    const deferred = await models.fetchDeferred(faux.getModel(), {
        id: "held",
        provider: "faux",
        modelId: "faux-1",
        api: faux.api,
    });
    assert.equal(deferred.stopReason, "error");
    assert.equal(faux.state.deferredFetchCount, 0);
});

void test("real Pi SQLite keeps the DM sentinel and machine tools out of the room conversation", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-room-pi-"));
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    const inputs: string[] = [];
    let allowed = true;
    const authorize = async () => {
        if (!allowed) throw new Error("room_revoked");
    };
    const open = async (file: string, registry: ReturnType<typeof createRegistry>) => {
        const harness = await Harness.open(
            await openNodeSqliteStorage(path.join(dir, file)),
            { models, registry },
            BACKGROUND_CONTEXT,
        );
        await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
        return harness;
    };
    const privateRegistry = createRegistry();
    privateRegistry.install(createMachineTools({} as FirecrackerMachine, () => {}));
    const privateHarness = await open("private.sqlite", privateRegistry);
    let roomHarness: Harness | undefined;
    try {
        faux.setResponses([fauxAssistantMessage("private answer")]);
        await new PiConversation(privateHarness).reply("$dm", "PRIVATE_SENTINEL");
        const roomRegistry = createRegistry();
        assert.equal(roomRegistry.snapshot().tools().length, 0);
        guardRoomModels(models, authorize);
        faux.setResponses([
            (context) => {
                inputs.push(JSON.stringify(context));
                return fauxAssistantMessage("Resposta da sala");
            },
        ]);
        roomHarness = await open("room.sqlite", roomRegistry);
        const conversation = new PiConversation(roomHarness, authorize);
        assert.equal(
            await conversation.reply("$room", "Solicitante Matrix: @b:test\nPergunta compartilhada"),
            "Resposta da sala",
        );
        assert.ok(inputs.every((input) => !input.includes("PRIVATE_SENTINEL")));
        const root = await roomHarness.root(BACKGROUND_CONTEXT);
        assert.ok(!JSON.stringify(await root.context(BACKGROUND_CONTEXT)).includes("PRIVATE_SENTINEL"));
        const count = faux.state.callCount;
        allowed = false;
        await conversation.abort();
        await assert.rejects(conversation.reply("$denied", "new input"), /room_revoked/);
        assert.equal(faux.state.callCount, count);
    } finally {
        await roomHarness?.close(BACKGROUND_CONTEXT);
        await privateHarness.close(BACKGROUND_CONTEXT);
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("a provider payload retry is denied after revocation instead of relying on a Pi hook exception", async () => {
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    let allowed = true;
    let sent = 0;
    guardRoomModels(models, async () => {
        if (!allowed) throw new Error("room_revoked");
    });
    faux.setResponses([
        async (_context, options) => {
            allowed = false;
            await options?.onPayload?.({ retry: true }, faux.getModel());
            sent += 1;
            return fauxAssistantMessage("must not send");
        },
    ]);
    const answer = await models.completeSimple(faux.getModel(), { messages: [] });
    assert.equal(answer.stopReason, "error");
    assert.equal(sent, 0);
});

void test(
    "real Pi abort cancels an in-flight shared turn and cannot dispatch a later input",
    { timeout: 5000 },
    async () => {
        const dir = mkdtempSync(path.join(tmpdir(), "clawdia-revoke-pi-"));
        const models = createModels();
        const faux = fauxProvider();
        models.setProvider(faux.provider);
        let entered!: () => void;
        const started = new Promise<void>((done) => {
            entered = done;
        });
        let allowed = true;
        const authorize = async () => {
            if (!allowed) throw new Error("room_revoked");
        };
        guardRoomModels(models, authorize);
        faux.setResponses([
            async (_context, options) => {
                entered();
                await new Promise<void>((_resolve, reject) => {
                    const signal = options!.signal!;
                    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
                    if (signal.aborted) reject(signal.reason);
                });
                return fauxAssistantMessage("must not finish");
            },
        ]);
        const harness = await Harness.open(
            await openNodeSqliteStorage(path.join(dir, "room.sqlite")),
            { models, registry: createRegistry() },
            BACKGROUND_CONTEXT,
        );
        try {
            await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
            const conversation = new PiConversation(harness, authorize);
            const outcome = conversation.reply("$pending", "Pending turn").then(
                () => "answered",
                () => "blocked",
            );
            await started;
            allowed = false;
            await conversation.abort();
            assert.equal(await outcome, "blocked");
            await assert.rejects(conversation.reply("$new", "Denied"), /room_revoked/);
            assert.equal(faux.state.callCount, 1);
        } finally {
            await harness.close(BACKGROUND_CONTEXT);
            rmSync(dir, { recursive: true, force: true });
        }
    },
);
