/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { CLAUDE_CODE_SYSTEM_PREFIX } from "./claudeCodeIdentity.ts";
import { loadConfig } from "./config.ts";
import { CredentialFile, type CredentialRecord } from "./CredentialFile.ts";
import { CredentialManager } from "./CredentialManager.ts";
import type { RefreshOutcome } from "./piOAuth.ts";
import { runProbe } from "./probe.ts";
import { clientKeyMatches, createProxyServer, type LogEntry } from "./server.ts";
import { ACCESS, active, href, NEW_ACCESS, NEW_REFRESH, REFRESH, tempDir } from "./testSupport.ts";

const KEY = "proxy-shared-key-0123456789abcdef0123";
const PROMPT = "confidential prompt text that must never be logged";

interface Upstream {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
}

async function start(
    t: TestContext,
    reply: (request: Upstream) => Response | Promise<Response>,
    options: { record?: CredentialRecord; refresh?: () => Promise<RefreshOutcome> } = {},
): Promise<{ url: string; calls: Upstream[]; logs: LogEntry[]; credentials: CredentialManager; console: string[] }> {
    const file = new CredentialFile(path.join(tempDir(t), "credential.json"));
    if (options.record !== null) await file.write(options.record ?? active(), null);
    const credentials = new CredentialManager({
        file,
        refresh: options.refresh ?? (async () => assert.fail("no refresh expected")),
    });
    await credentials.load();
    const calls: Upstream[] = [];
    const logs: LogEntry[] = [];
    const upstream = (async (input: string | URL | Request, init?: RequestInit) => {
        const call = {
            url: href(input),
            headers: Object.fromEntries(new Headers(init?.headers).entries()),
            body: JSON.parse(init?.body as string),
        };
        calls.push(call);
        return reply(call);
    }) as typeof fetch;
    const consoleLines: string[] = [];
    const original = { log: console.log, error: console.error };
    console.log = (...args: unknown[]) => consoleLines.push(args.join(" "));
    console.error = (...args: unknown[]) => consoleLines.push(args.join(" "));
    t.after(() => Object.assign(console, original));
    const server = createProxyServer({
        config: loadConfig({ ANTHROPIC_PROXY_KEY: KEY }),
        credentials,
        upstream,
        log: (entry) => logs.push(entry),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        calls,
        logs,
        credentials,
        console: consoleLines,
    };
}

function request(body: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        model: "claude-sonnet-4-6",
        max_tokens: 64,
        system: [{ type: "text", text: `${PROMPT}. Use read_file.` }],
        tools: [{ name: "read_file", description: "Read a file.", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: PROMPT }],
        ...body,
    };
}

function post(url: string, body: unknown, headers: Record<string, string> = {}, query = ""): Promise<Response> {
    return fetch(`${url}/v1/messages${query}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY, ...headers },
        body: JSON.stringify(body),
    });
}

function sse(events: unknown[]): string {
    return events
        .map((data) => `event: ${(data as { type: string }).type}\ndata: ${JSON.stringify(data)}\n\n`)
        .join("");
}

/** No token, key or prompt text in any log line, console line or error body. */
function assertNoSecrets(texts: string[]): void {
    for (const text of texts)
        for (const secret of [ACCESS, REFRESH, NEW_ACCESS, NEW_REFRESH, KEY, PROMPT, "sk-ant"])
            assert.ok(!text.includes(secret), `secret leaked into: ${text.slice(0, 80)}`);
}

void test("the client key is compared in constant time and anything else is refused without details", async (t) => {
    assert.equal(clientKeyMatches(KEY, KEY), true);
    for (const wrong of [undefined, "", KEY.slice(0, -1), `${KEY}x`, ["a", "b"], 42])
        assert.equal(clientKeyMatches(wrong, KEY), false);
    const { url, calls, logs } = await start(t, () => assert.fail("no upstream call"));
    const attempts: Record<string, string>[] = [
        { "x-api-key": "" },
        { "x-api-key": "wrong-key-0123456789abcdef0123456789" },
        { "authorization": `Bearer ${KEY}`, "x-api-key": "" },
    ];
    for (const headers of attempts) {
        const response = await post(url, request(), headers);
        assert.equal(response.status, 401);
        assert.deepEqual(await response.json(), {
            type: "error",
            error: { type: "authentication_error", message: "unauthorized" },
        });
    }
    assert.equal(calls.length, 0);
    assert.ok(logs.every((entry) => entry.status === 401 && entry.error_type === "client_unauthorized"));
});

void test("only GET /health and POST /v1/messages exist", async (t) => {
    const { url } = await start(t, () => assert.fail("no upstream call"));
    assert.deepEqual(await (await fetch(`${url}/health`)).json(), { status: "ready" });
    for (const [method, route] of [
        ["GET", "/v1/messages"],
        ["POST", "/v1/complete"],
        ["GET", "/v1/models"],
        ["POST", "/health"],
    ]) {
        const response = await fetch(`${url}${route}`, { method, headers: { "x-api-key": KEY } });
        assert.equal(response.status, 404);
        await response.body?.cancel();
    }
});

void test("the upstream request carries the subscription identity and only allowlisted client headers", async (t) => {
    const { url, calls } = await start(t, () =>
        Response.json({
            type: "message",
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 1, output_tokens: 1 },
        }),
    );
    const response = await post(
        url,
        request({ tool_choice: { type: "tool", name: "read_file" } }),
        {
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "fine-grained-tool-streaming-2025-05-14, oauth-2025-04-20",
            "accept": "application/json",
            "x-stainless-lang": "js",
            "x-stainless-retry-count": "0",
            "user-agent": "Anthropic/JS 0.129.0",
            "anthropic-dangerous-direct-browser-access": "true",
            "x-session-affinity": "abc",
            "cookie": "a=b",
        },
        "?beta=true",
    );
    assert.equal(response.status, 200);
    const [call] = calls;
    assert.equal(call.url, "https://api.anthropic.com/v1/messages?beta=true");
    assert.deepEqual(call.headers, {
        "accept": "application/json",
        "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,fine-grained-tool-streaming-2025-05-14",
        "anthropic-version": "2023-06-01",
        "authorization": `Bearer ${ACCESS}`,
        "content-type": "application/json",
        "user-agent": "claude-code/2.1.322 (external, cli)",
        "x-app": "cli",
    });
    const system = call.body.system as { text: string }[];
    assert.equal(system[0].text, CLAUDE_CODE_SYSTEM_PREFIX);
    assert.deepEqual(
        (call.body.tools as { name: string }[]).map((tool) => tool.name),
        ["mcp__read_file"],
    );
    assert.deepEqual(call.body.tool_choice, { type: "tool", name: "mcp__read_file" });
    // Other query parameters are not forwarded.
    await post(url, request(), {}, "?beta=false&x=1");
    assert.equal(calls[1].url, "https://api.anthropic.com/v1/messages");
    assert.equal(calls[1].headers["anthropic-version"], "2023-06-01");
    assert.equal(calls[1].headers["anthropic-beta"], "claude-code-20250219,oauth-2025-04-20");
});

void test("streamed tool calls reach the client under their original names, whatever the upstream chunking", async (t) => {
    const events = sse([
        {
            type: "message_start",
            message: { id: "m", content: [], usage: { input_tokens: 21, cache_creation_input_tokens: 5 } },
        },
        {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "t", name: "mcp__read_file", input: {} },
        },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
        { type: "message_stop" },
    ]);
    const bytes = new TextEncoder().encode(events);
    const { url, logs } = await start(
        t,
        () =>
            new Response(
                new ReadableStream({
                    start(controller) {
                        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
                        controller.close();
                    },
                }),
                { headers: { "content-type": "text/event-stream", "request-id": "req_1", "set-cookie": "x=y" } },
            ),
    );
    const response = await post(url, request({ stream: true }));
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(response.headers.get("request-id"), "req_1");
    assert.equal(response.headers.get("set-cookie"), null);
    const text = await response.text();
    assert.equal(text, events.replace('"name":"mcp__read_file"', '"name":"read_file"'));
    const [entry] = logs;
    assert.equal(entry.status, 200);
    assert.equal(entry.model, "claude-sonnet-4-6");
    assert.equal(entry.stream, true);
    assert.equal(entry.input_tokens, 21);
    assert.equal(entry.cache_creation_input_tokens, 5);
    assert.equal(entry.output_tokens, 9);
    assert.equal(typeof entry.latency_ms, "number");
});

void test("non-streamed tool calls are restored too", async (t) => {
    const { url } = await start(t, () =>
        Response.json({
            type: "message",
            content: [{ type: "tool_use", id: "t", name: "mcp__read_file", input: { path: "a" } }],
            usage: { input_tokens: 2, output_tokens: 3 },
        }),
    );
    const body = (await (await post(url, request())).json()) as { content: { name: string }[] };
    assert.equal(body.content[0].name, "read_file");
});

void test("upstream errors keep status and type; the extra-usage refusal is flagged in the log", async (t) => {
    const message = "Third-party apps now draw from extra usage. You're out of extra usage.";
    const {
        url,
        logs,
        console: lines,
    } = await start(t, () =>
        Response.json(
            { type: "error", error: { type: "invalid_request_error", message } },
            { status: 400, headers: { "request-id": "req_2" } },
        ),
    );
    const response = await post(url, request());
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("request-id"), "req_2");
    assert.deepEqual(await response.json(), { type: "error", error: { type: "invalid_request_error", message } });
    assert.equal(logs[0].error_type, "invalid_request_error");
    assert.equal(logs[0].extra_usage, true);
    assertNoSecrets([...logs.map((entry) => JSON.stringify(entry)), ...lines]);
});

void test("an upstream 401 makes the next request refresh, once", async (t) => {
    let refreshes = 0;
    const { url, calls } = await start(
        t,
        (call) =>
            call.headers.authorization === `Bearer ${ACCESS}`
                ? Response.json(
                      { type: "error", error: { type: "authentication_error", message: "expired" } },
                      { status: 401 },
                  )
                : Response.json({ type: "message", content: [] }),
        {
            refresh: async () => {
                refreshes++;
                return {
                    kind: "ok",
                    credential: {
                        type: "oauth",
                        access: NEW_ACCESS,
                        refresh: NEW_REFRESH,
                        expires: Date.now() + 3_600_000,
                    },
                };
            },
        },
    );
    assert.equal((await post(url, request())).status, 401);
    assert.equal((await post(url, request())).status, 200);
    assert.equal((await post(url, request())).status, 200);
    assert.equal(refreshes, 1);
    assert.deepEqual(
        calls.map((call) => call.headers.authorization),
        [`Bearer ${ACCESS}`, `Bearer ${NEW_ACCESS}`, `Bearer ${NEW_ACCESS}`],
    );
});

void test("without a usable login every request is refused and never sent", async (t) => {
    const { url, calls, logs } = await start(t, () => assert.fail("no upstream call"), {
        record: { version: 1, state: "login_required", reason: "refresh_rejected" },
    });
    const response = await post(url, request());
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("x-should-retry"), "false");
    assert.deepEqual(await response.json(), {
        type: "error",
        error: { type: "api_error", message: "anthropic_proxy_login_required" },
    });
    const health = await fetch(`${url}/health`);
    assert.equal(health.status, 503);
    assert.deepEqual(await health.json(), { status: "login_required" });
    assert.equal(calls.length, 0);
    assert.equal(logs[0].error_type, "login_required");
});

void test("bad bodies and colliding tools are refused locally", async (t) => {
    const { url, calls } = await start(t, () => assert.fail("no upstream call"));
    const invalid = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "x-api-key": KEY }, body: "{" });
    assert.equal(invalid.status, 400);
    await invalid.body?.cancel();
    const array = await post(url, []);
    assert.equal(array.status, 400);
    await array.body?.cancel();
    const collision = await post(
        url,
        request({
            tools: [
                { name: "a", input_schema: {} },
                { name: "mcp_a", input_schema: {} },
            ],
        }),
    );
    assert.equal(collision.status, 400);
    assert.equal(((await collision.json()) as { error: { message: string } }).error.message, "tool_name_collision");
    assert.equal(calls.length, 0);
});

void test("logs hold numbers and fixed codes only, never tokens, keys or prompt text", async (t) => {
    const {
        url,
        logs,
        console: lines,
    } = await start(t, (call) =>
        Response.json({
            type: "message",
            content: [{ type: "text", text: JSON.stringify(call.body) }],
            usage: { input_tokens: 1, output_tokens: 1 },
        }),
    );
    await (await post(url, request({ model: `${PROMPT} model` }))).text();
    assert.equal(logs[0].model, "invalid");
    for (const entry of logs)
        for (const value of Object.values(entry)) assert.ok(["string", "number", "boolean"].includes(typeof value));
    assertNoSecrets([...logs.map((entry) => JSON.stringify(entry)), ...lines]);
});

void test("the probe reports success and the extra-usage refusal through the running proxy", async (t) => {
    let refuse = false;
    const { url, calls } = await start(t, () =>
        refuse
            ? Response.json(
                  {
                      type: "error",
                      error: { type: "invalid_request_error", message: "Third-party apps now draw from extra usage." },
                  },
                  { status: 400 },
              )
            : Response.json({ type: "message", content: [{ type: "text", text: "OK" }] }),
    );
    const probe = () => runProbe({ url, key: KEY, model: "claude-sonnet-4-6", transport: fetch });
    assert.deepEqual(await probe(), { status: 200, extraUsage: false });
    assert.deepEqual(
        (calls[0].body.tools as { name: string }[]).map((tool) => tool.name),
        ["mcp__read_file"],
    );
    refuse = true;
    assert.deepEqual(await probe(), { status: 400, extraUsage: true, errorType: "invalid_request_error" });
    assert.deepEqual(
        await runProbe({ url, key: "wrong-key-0123456789abcdef0123456789", model: "m", transport: fetch }),
        {
            status: 401,
            extraUsage: false,
            errorType: "authentication_error",
        },
    );
});
