/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { applyClaudeCodeIdentity, IdentityError } from "./claudeCodeIdentity.ts";
import type { ProxyConfig } from "./config.ts";
import { CredentialUnavailable, type CredentialManager } from "./CredentialManager.ts";
import { restoreEventStream, restoreMessage, type Usage } from "./responseRestore.ts";

/** Betas every subscription request carries, before the client's own. */
export const OAUTH_BETAS = ["claude-code-20250219", "oauth-2025-04-20"] as const;

/** The only client headers sent upstream. The client's `x-api-key`, `x-stainless-*` and the rest are dropped. */
const FORWARDED_REQUEST_HEADERS = ["anthropic-version", "anthropic-beta", "content-type", "accept"] as const;

/** The only upstream headers returned to the client. */
function forwardedResponseHeader(name: string): boolean {
    return (
        name === "content-type" ||
        name === "request-id" ||
        name === "retry-after" ||
        name === "x-should-retry" ||
        name.startsWith("anthropic-ratelimit-")
    );
}

/** One log line per request: numbers and fixed codes only, never headers, bodies or tokens. */
export type LogEntry = Record<string, string | number | boolean>;

export interface ProxyServerOptions {
    config: ProxyConfig;
    credentials: CredentialManager;
    /** Captured at startup; never the guarded fetch of an OAuth flow. */
    upstream: typeof fetch;
    upstreamUrl?: string;
    log?: (entry: LogEntry) => void;
    now?: () => number;
    maxBodyBytes?: number;
}

function digest(value: string): Buffer {
    return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time comparison whatever the lengths: both sides are hashed first. */
export function clientKeyMatches(given: unknown, expected: string): boolean {
    const candidate = typeof given === "string" ? given : "";
    return timingSafeEqual(digest(candidate), digest(expected)) && candidate.length > 0;
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const text = JSON.stringify(body);
    response.writeHead(status, {
        ...headers,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
    });
    response.end(text);
}

function sendError(
    response: ServerResponse,
    status: number,
    type: string,
    message: string,
    headers: Record<string, string> = {},
): void {
    sendJson(response, status, { type: "error", error: { type, message } }, headers);
}

class BodyTooLarge extends Error {}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > limit) throw new BodyTooLarge();
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

/** A model id safe to log; anything else is logged as `invalid`. */
function loggableModel(model: unknown): string {
    return typeof model === "string" && /^[A-Za-z0-9._:@-]{1,100}$/u.test(model) ? model : "invalid";
}

function mergeBetas(client: string | undefined): string {
    const betas = [...OAUTH_BETAS, ...(client ?? "").split(",").map((beta) => beta.trim())].filter(Boolean);
    return [...new Set(betas)].join(",");
}

function errorFields(body: unknown): { type: string; message: string } {
    const error = (body as { error?: { type?: unknown; message?: unknown } } | undefined)?.error;
    return {
        type: typeof error?.type === "string" && /^[a-z_]{1,64}$/u.test(error.type) ? error.type : "api_error",
        message: typeof error?.message === "string" ? error.message : "upstream error",
    };
}

/** The request handler: `GET /health` and `POST /v1/messages`, nothing else. */
export function createProxyHandler(options: ProxyServerOptions): (req: IncomingMessage, res: ServerResponse) => void {
    const upstreamUrl = options.upstreamUrl ?? "https://api.anthropic.com";
    const log = options.log ?? ((entry: LogEntry) => console.log(JSON.stringify(entry)));
    const now = options.now ?? Date.now;
    const maxBodyBytes = options.maxBodyBytes ?? 64 * 1024 * 1024;
    const { config, credentials } = options;

    async function messages(request: IncomingMessage, response: ServerResponse, started: number): Promise<void> {
        const entry: LogEntry = { event: "request" };
        const finish = (status: number, extra: LogEntry = {}): void =>
            log({ ...entry, status, latency_ms: now() - started, ...extra });

        if (!clientKeyMatches(request.headers["x-api-key"], config.clientKey)) {
            // Drain without reading into memory, then answer without details.
            request.resume();
            sendError(response, 401, "authentication_error", "unauthorized");
            return finish(401, { error_type: "client_unauthorized" });
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse((await readBody(request, maxBodyBytes)).toString("utf8"));
        } catch (error) {
            if (error instanceof BodyTooLarge) {
                sendError(response, 413, "request_too_large", "request too large");
                return finish(413, { error_type: "request_too_large" });
            }
            sendError(response, 400, "invalid_request_error", "invalid JSON body");
            return finish(400, { error_type: "invalid_json" });
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            sendError(response, 400, "invalid_request_error", "body must be a JSON object");
            return finish(400, { error_type: "invalid_json" });
        }
        const input = parsed as Record<string, unknown>;
        entry.model = loggableModel(input.model);
        entry.stream = input.stream === true;

        let transformed;
        try {
            transformed = applyClaudeCodeIdentity(input, config.identity);
        } catch (error) {
            const code = error instanceof IdentityError ? error.message : "invalid_request";
            sendError(response, 400, "invalid_request_error", code);
            return finish(400, { error_type: code });
        }

        let token: string;
        try {
            token = await credentials.accessToken();
        } catch (error) {
            const code = error instanceof CredentialUnavailable ? error.code : "credential_unreadable";
            // Only a refresh proven unsent is worth retrying; the SDK honours this header.
            const retry = code === "refresh_unavailable" ? "true" : "false";
            sendError(response, 503, "api_error", `anthropic_proxy_${code}`, { "x-should-retry": retry });
            return finish(503, { error_type: code });
        }

        const headers: Record<string, string> = {};
        for (const name of FORWARDED_REQUEST_HEADERS) {
            const value = request.headers[name];
            if (typeof value === "string") headers[name] = value;
        }
        headers["anthropic-version"] ??= "2023-06-01";
        headers["anthropic-beta"] = mergeBetas(headers["anthropic-beta"]);
        headers["content-type"] = "application/json";
        headers["authorization"] = `Bearer ${token}`;
        headers["user-agent"] = `claude-code/${config.claudeCodeVersion} (external, cli)`;
        headers["x-app"] = "cli";

        const query =
            new URL(request.url ?? "/", "http://proxy").searchParams.get("beta") === "true" ? "?beta=true" : "";
        const abort = new AbortController();
        response.on("close", () => {
            if (!response.writableFinished) abort.abort();
        });
        let upstream: Response;
        try {
            upstream = await options.upstream(`${upstreamUrl}/v1/messages${query}`, {
                method: "POST",
                headers,
                body: JSON.stringify(transformed.body),
                redirect: "error",
                signal: abort.signal,
            });
        } catch {
            if (abort.signal.aborted) return finish(499, { error_type: "client_closed" });
            sendError(response, 502, "api_error", "upstream_unreachable");
            return finish(502, { error_type: "upstream_unreachable" });
        }

        if (upstream.status === 401) credentials.invalidate(token);
        const passed: Record<string, string> = {};
        upstream.headers.forEach((value, name) => {
            if (forwardedResponseHeader(name)) passed[name] = value;
        });

        if (!upstream.ok) {
            let body: unknown;
            try {
                body = JSON.parse(await upstream.text());
            } catch {
                body = undefined;
            }
            const { type, message } = errorFields(body);
            // Anthropic does not echo credentials, but never let the token back out even if it did.
            const safe = message.split(token).join("[redacted]");
            sendError(response, upstream.status, type, safe, passed);
            return finish(upstream.status, { error_type: type, extra_usage: /extra usage/iu.test(message) });
        }

        const usage: Usage = {};
        const contentType = upstream.headers.get("content-type") ?? "";
        if (contentType.includes("text/event-stream") && upstream.body) {
            response.writeHead(upstream.status, passed);
            const reader = upstream.body
                .pipeThrough(restoreEventStream(transformed.restore, config.identity, usage))
                .getReader();
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (!response.write(value)) await once(response, "drain");
                }
                response.end();
            } catch {
                response.destroy();
                return finish(upstream.status, { error_type: "stream_interrupted", ...usage });
            }
            return finish(upstream.status, { ...usage });
        }

        const text = await upstream.text();
        let message: unknown;
        try {
            message = JSON.parse(text);
        } catch {
            response.writeHead(upstream.status, passed);
            response.end(text);
            return finish(upstream.status, { error_type: "unparsed_response" });
        }
        restoreMessage(message, transformed.restore, config.identity, usage);
        sendJson(response, upstream.status, message, passed);
        return finish(upstream.status, { ...usage });
    }

    return (request, response) => {
        const started = now();
        const pathname = new URL(request.url ?? "/", "http://proxy").pathname;
        if (request.method === "GET" && pathname === "/health") {
            const status = credentials.status();
            sendJson(response, status === "ready" ? 200 : 503, { status });
            return;
        }
        if (request.method === "POST" && pathname === "/v1/messages") {
            messages(request, response, started).catch(() => {
                if (!response.headersSent) sendError(response, 500, "api_error", "proxy_error");
                else response.destroy();
                log({ event: "request", status: 500, error_type: "proxy_error", latency_ms: now() - started });
            });
            return;
        }
        request.resume();
        sendError(response, 404, "not_found_error", "not found");
    };
}

export function createProxyServer(options: ProxyServerOptions): Server {
    return createServer(createProxyHandler(options));
}
