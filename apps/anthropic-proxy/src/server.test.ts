/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { connect, type AddressInfo } from "node:net";
import path from "node:path";

import { CLAUDE_CODE_SYSTEM_PREFIX } from "./claudeCodeIdentity.ts";
import { loadConfig } from "./config.ts";
import { CredentialFile, type CredentialRecord } from "./CredentialFile.ts";
import { CredentialManager } from "./CredentialManager.ts";
import type { RefreshOutcome } from "./anthropicOAuth.ts";
import { runProbe } from "./probe.ts";
import { clientKeyMatches, createProxyServer, type LogEntry } from "./server.ts";
import { ACCESS, active, deferred, href, NEW_ACCESS, NEW_REFRESH, REFRESH, tempDir } from "./testSupport.ts";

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
    options: { record?: CredentialRecord; refresh?: () => Promise<RefreshOutcome>; key?: string } = {},
): Promise<{
    url: string;
    port: number;
    calls: Upstream[];
    logs: LogEntry[];
    credentials: CredentialManager;
    console: string[];
}> {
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
        config: loadConfig({ ANTHROPIC_PROXY_KEY: options.key ?? KEY }),
        credentials,
        upstream,
        log: (entry) => logs.push(entry),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const port = (server.address() as AddressInfo).port;
    return {
        url: `http://127.0.0.1:${port}`,
        port,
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
                    tokens: { access: NEW_ACCESS, refresh: NEW_REFRESH, expires: Date.now() + 3_600_000 },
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
    await (await post(url, request({ model: KEY }))).text();
    await (await post(url, request({ model: "claude-sonnet-4-6[1m]" }))).text();
    await (await post(url, request({ model: "claude-x\nforged" }))).text();
    assert.deepEqual(
        logs.map((entry) => entry.model),
        ["other", "other", "claude-sonnet-4-6[1m]", "other"],
    );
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

void test("a shared key shaped like a model id is still never logged as the model", async (t) => {
    const key = "claude-opus-5-5-0123456789abcdef0123456789";
    const {
        url,
        logs,
        console: lines,
    } = await start(t, () => Response.json({ type: "message", content: [] }), { key });
    for (const model of [key, key.slice(0, 40), "claude-opus-5-5"]) {
        const response = await post(url, request({ model }), { "x-api-key": key });
        assert.equal(response.status, 200);
        await response.text();
    }
    // Even a real model id is hidden when it is part of the key: no fragment of the key reaches the log.
    assert.deepEqual(
        logs.map((entry) => entry.model),
        ["other", "other", "other"],
    );
    for (const text of [...logs.map((entry) => JSON.stringify(entry)), ...lines]) assert.ok(!text.includes(key));
});

/** Send raw bytes to the server and return the raw reply. */
function raw(port: number, payload: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const socket = connect(port, "127.0.0.1", () => socket.end(payload));
        let reply = "";
        socket.on("data", (chunk: Buffer) => (reply += chunk.toString()));
        socket.on("end", () => resolve(reply));
        socket.on("error", reject);
    });
}

void test("a request target the HTTP parser accepts but URL rejects gets a 400 and the server keeps serving", async (t) => {
    const { url, port, calls, logs } = await start(t, () => assert.fail("no upstream call"));
    for (const target of ["http://[::1", "http://exa mple/", "//"]) {
        const reply = await raw(
            port,
            `POST ${target} HTTP/1.1\r\nHost: x\r\nx-api-key: ${KEY}\r\nConnection: close\r\n\r\n`,
        );
        assert.match(reply, /^HTTP\/1\.1 (400|404) /u, target);
    }
    assert.ok(logs.some((entry) => entry.error_type === "invalid_target"));
    assert.equal((await fetch(`${url}/health`)).status, 200);
    assert.equal(calls.length, 0);
});

void test("a client that leaves while the credential refreshes causes no upstream request", async (t) => {
    const release = deferred();
    const { url, calls, logs } = await start(t, () => Response.json({ type: "message", content: [] }), {
        record: active({ expires: Date.now() - 1 }),
        refresh: async () => {
            await release.promise;
            return {
                kind: "ok",
                tokens: { access: NEW_ACCESS, refresh: NEW_REFRESH, expires: Date.now() + 3_600_000 },
            };
        },
    });
    const leave = new AbortController();
    const pending = post(url, request(), { "x-api-key": KEY }).catch(() => undefined);
    void pending;
    const aborted = fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY },
        body: JSON.stringify(request()),
        signal: leave.signal,
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    leave.abort();
    await aborted;
    // The handler of the departed client ends now, while the shared refresh is still pending.
    const deadline = Date.now() + 5000;
    while (!logs.some((entry) => entry.error_type === "client_closed") && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(logs.filter((entry) => entry.error_type === "client_closed").length, 1);
    assert.equal(logs.find((entry) => entry.error_type === "client_closed")?.status, 499);
    release.resolve();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Only the request whose client stayed reached Anthropic.
    assert.equal(calls.length, 1);
    assert.equal(logs.filter((entry) => entry.error_type === "client_closed").length, 1);
});

void test("a client that stops reading and leaves mid-stream ends the handler and cancels the upstream stream", async (t) => {
    let cancelled = false;
    const chunk = new TextEncoder().encode(
        `event: ping\ndata: ${JSON.stringify({ type: "ping", pad: "x".repeat(64 * 1024) })}\n\n`,
    );
    const { url, logs } = await start(
        t,
        () =>
            new Response(
                new ReadableStream({
                    pull(controller) {
                        controller.enqueue(chunk);
                    },
                    cancel() {
                        cancelled = true;
                    },
                }),
                { headers: { "content-type": "text/event-stream" } },
            ),
    );
    const leave = new AbortController();
    const response = await fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY },
        body: JSON.stringify(request({ stream: true })),
        signal: leave.signal,
    });
    const reader = response.body!.getReader();
    await reader.read();
    // Stop reading long enough for the proxy to block on backpressure, then leave.
    await new Promise((resolve) => setTimeout(resolve, 200));
    leave.abort();
    const deadline = Date.now() + 5000;
    while (!logs.some((entry) => entry.error_type === "client_closed") && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
    const entry = logs.find((item) => item.error_type === "client_closed");
    assert.ok(entry, "the handler must finish and log the disconnect");
    assert.equal(entry.status, 499);
    assert.equal(cancelled, true);
});

void test("tool_choice naming a server tool keeps its name; tool search results come back under client names", async (t) => {
    const { url, calls } = await start(t, () =>
        Response.json({
            type: "message",
            content: [
                {
                    type: "tool_search_tool_result",
                    tool_use_id: "srvtoolu_1",
                    content: {
                        type: "tool_search_tool_search_result",
                        tool_references: [
                            { type: "tool_reference", tool_name: "mcp__read_file" },
                            { type: "tool_reference", tool_name: "mcp__context_notes" },
                        ],
                    },
                },
            ],
        }),
    );
    const body = (await (
        await post(
            url,
            request({
                tools: [
                    { name: "read_file", input_schema: { type: "object" }, defer_loading: true },
                    { name: "memory", input_schema: { type: "object" }, defer_loading: true },
                    { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" },
                ],
                tool_choice: { type: "tool", name: "tool_search_tool_regex" },
            }),
        )
    ).json()) as { content: { content: { tool_references: { tool_name: string }[] } }[] };
    assert.deepEqual(calls[0].body.tool_choice, { type: "tool", name: "tool_search_tool_regex" });
    assert.deepEqual(
        body.content[0].content.tool_references.map((reference) => reference.tool_name),
        ["read_file", "memory"],
    );
});
