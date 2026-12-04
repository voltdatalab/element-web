/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, chmod } from "node:fs/promises";
import path from "node:path";
import { lock } from "proper-lockfile";
import MatrixBotSdk from "matrix-bot-sdk";
import { logMatrixError } from "./AgentMatrixClient.ts";
import { AgentStore } from "./store.ts";
import { AgentManager } from "./matrix.ts";
import { createInstallationModels, delegationProviders } from "./pi.ts";
import { assertTierModels, readModelTiers } from "./modelTiers.ts";
import { ServiceCodexCredentials } from "./ServiceCodexCredentials.ts";
import { describeStartupError, loadDelegationFactories, readDelegationConfig } from "./delegationConfig.ts";
import {
    isLocalUser,
    isOpenIdToken,
    OPENID_SCHEME,
    OpenIdUnavailable,
    openIdUser,
    SpentOpenIdTokens,
} from "./openid.ts";
import { CREATIONS, EXCHANGES, type Limit, READS, RequestLimits, ServiceSessions } from "./serviceSessions.ts";

/** Parse a bounded agent creation body without trusting owner identity from the browser. */
export async function readCreation(
    request: IncomingMessage,
): Promise<{ name: string; description: string; key: string }> {
    let bytes = 0;
    const parts: Buffer[] = [];
    for await (const part of request) {
        bytes += part.length;
        if (bytes > 8192) throw new Error("body_too_large");
        parts.push(Buffer.from(part));
    }
    const body = JSON.parse(Buffer.concat(parts).toString()) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid_request");
    const { name, description = "" } = body;
    const key = request.headers["idempotency-key"];
    if (
        typeof name !== "string" ||
        !name.trim() ||
        name.length > 120 ||
        typeof description !== "string" ||
        description.length > 2000 ||
        typeof key !== "string" ||
        !/^[a-f0-9-]{36}$/.test(key)
    )
        throw new Error("invalid_request");
    return { name: name.trim(), description: description.trim(), key };
}

/** Settings of {@link createAgentHttpServer} beyond the installation's Matrix identity. */
export interface AgentHttpOptions {
    /**
     * Present only with `ELEMENT_AGENTS_OPENID=1`: the homeserver (`MATRIX_HOMESERVER`) that vouches for Matrix OpenID
     * tokens. Without it the API answers as the previous image: creation only by the access token of the owner's
     * session, and no `/clawdia/session`.
     */
    openid?: { homeserver: string };
    /** Clock of sessions, spent tokens and request limits, in milliseconds. */
    now?: () => number;
}

/** An HTTP refusal. Bodies are fixed codes: no token, user or homeserver answer is ever echoed. */
interface Refusal {
    status: 401 | 403 | 429 | 503;
    error: "unauthorized" | "forbidden" | "rate_limited" | "identity_unavailable" | "provisioning_failed";
    retryAfter?: number;
}

/** An allowed person, and whether their request took one from a limit that gives it back when nothing is created. */
interface Person {
    userId: string;
    charged: boolean;
}

/** Serve authenticated, idempotent provisioning through the installation's Matrix identity. */
export function createAgentHttpServer(
    manager: Pick<AgentManager, "matrixRequest" | "ensure" | "store">,
    allowed: ReadonlySet<string>,
    serverName: string,
    options: AgentHttpOptions = {},
): ReturnType<typeof createServer> {
    const store = manager.store;
    const now = options.now ?? Date.now;
    const limits = new RequestLimits(now);
    const spent = new SpentOpenIdTokens(now);
    const sessions = new ServiceSessions(now);
    const send = (
        response: ServerResponse,
        status: number,
        body: unknown,
        headers: Record<string, string> = {},
    ): void => {
        response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
        response.end(JSON.stringify(body));
    };
    const refuse = (response: ServerResponse, refusal: Refusal): void =>
        send(
            response,
            refusal.status,
            { error: refusal.error },
            refusal.retryAfter ? { "Retry-After": String(refusal.retryAfter) } : {},
        );

    /**
     * The allowed person an OpenID token names, spending the token and taking one request from the person's limit for
     * `kind`, unless `free(person)`. In order: its shape, a session of this service and the spent record (no homeserver
     * call), the homeserver, the person (this server, then the allowlist), the spent record again, the limit and the
     * spend. From the second look at the spent record to the spend nothing is awaited, so of requests racing with one
     * token exactly one wins and the others take nothing from the limit. A request refused by the limit, or by a full
     * share of spent tokens, does not spend its token. Failures have no limit of their own: a shared one would let
     * anyone lock the owners out (see {@link RequestLimits}).
     */
    const openIdPerson = async (
        token: string,
        kind: "create" | "exchange",
        limit: Limit,
        free: (userId: string) => boolean = () => false,
    ): Promise<Person | Refusal> => {
        // A session of this service is never sent to the homeserver, whatever scheme it comes under.
        if (!isOpenIdToken(token) || ServiceSessions.looksLike(token) || spent.has(token))
            return { status: 401, error: "unauthorized" };
        let userId: string | null;
        try {
            // The homeserver is installation configuration, never supplied by the caller.
            userId = await openIdUser(options.openid!.homeserver, token);
        } catch (error) {
            const code = error instanceof OpenIdUnavailable ? error.code : "openid_error";
            console.error("Agent API identity check failed", code);
            return { status: 503, error: "identity_unavailable" };
        }
        if (userId === null) return { status: 401, error: "unauthorized" };
        if (!isLocalUser(userId, serverName) || !allowed.has(userId)) return { status: 403, error: "forbidden" };
        // Another request with this token may have won while this one waited for the homeserver.
        if (spent.has(token)) return { status: 401, error: "unauthorized" };
        const bucket = `${kind}:${userId}`;
        let charged: boolean;
        try {
            // Reads the store: a failure there answers 503 and spends nothing, instead of rejecting outside any handler.
            charged = !free(userId);
        } catch {
            console.error("Agent API store read failed before the limit");
            return { status: 503, error: "provisioning_failed" };
        }
        const wait = charged ? limits.take(bucket, limit) : 0;
        if (wait) return { status: 429, error: "rate_limited", retryAfter: wait };
        // Requests that use no limit still spend their token, so the person's share of spent tokens bounds them.
        const outcome = spent.spend(token, userId);
        if (outcome !== "spent" && charged) limits.refund(bucket, limit);
        if (outcome === "reused") return { status: 401, error: "unauthorized" };
        if (outcome !== "spent") return { status: 429, error: "rate_limited", retryAfter: outcome };
        return { userId, charged };
    };

    /**
     * Who creates: an OpenID token while `ELEMENT_AGENTS_OPENID=1`, or the access token of the owner's session. A
     * repetition of a creation the person already made (same `key`) creates nothing, so it takes nothing from the
     * creation limit; this is read before the limit, and again by the creation itself.
     */
    const creator = async (authorization: string | undefined, key: unknown): Promise<Person | Refusal> => {
        if (options.openid && authorization?.startsWith(OPENID_SCHEME))
            return openIdPerson(
                authorization.slice(OPENID_SCHEME.length),
                "create",
                CREATIONS,
                (userId) => typeof key === "string" && store.byRequest(userId, key) !== undefined,
            );
        if (!authorization?.startsWith("Bearer ")) return { status: 401, error: "unauthorized" };
        // Transition: the access token of the owner's session, checked by whoami as in the previous image. It goes away
        // in step 4 of the activation order (README), once every client sends OpenID tokens. A session of this service never reaches the homeserver.
        const token = authorization.slice(7);
        if (options.openid && ServiceSessions.looksLike(token)) return { status: 401, error: "unauthorized" };
        try {
            const identity = (await manager.matrixRequest("/_matrix/client/v3/account/whoami", token, "GET")) as {
                user_id: string;
                is_guest?: boolean;
            };
            if (!allowed.has(identity.user_id) || identity.is_guest) return { status: 403, error: "forbidden" };
            // No identifier: the count of these lines shows whether any client still sends the session token.
            console.error("Agent API creation authenticated by a Matrix session token");
            return { userId: identity.user_id, charged: false };
        } catch {
            return { status: 401, error: "unauthorized" };
        }
    };

    /** `POST` exchanges an OpenID token for a session of this service; `GET` reads it and `DELETE` ends it. */
    const session = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
        const authorization = request.headers.authorization;
        if (request.method === "POST") {
            if (!authorization?.startsWith(OPENID_SCHEME)) return send(response, 401, { error: "unauthorized" });
            const person = await openIdPerson(authorization.slice(OPENID_SCHEME.length), "exchange", EXCHANGES);
            if ("status" in person) return refuse(response, person);
            const issued = sessions.issue(person.userId);
            return send(response, 200, {
                session: issued.token,
                userId: person.userId,
                expiresIn: Math.floor((issued.session.expiresAt - now()) / 1000),
            });
        }
        if (request.method !== "GET" && request.method !== "DELETE") return send(response, 404, { error: "not_found" });
        const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
        const current = sessions.resolve(token);
        if (!current) return send(response, 401, { error: "unauthorized" });
        // Ending a session is never limited: it can happen once per session, and only makes things safer.
        if (request.method === "DELETE") {
            sessions.revoke(token);
            response.writeHead(204, { "Cache-Control": "no-store" });
            return void response.end();
        }
        const wait = limits.take(`read:${current.userId}`, READS);
        if (wait) return refuse(response, { status: 429, error: "rate_limited", retryAfter: wait });
        return send(response, 200, {
            userId: current.userId,
            expiresIn: Math.floor((current.expiresAt - now()) / 1000),
        });
    };

    return createServer(async (request, response) => {
        if (request.url === "/health" && request.method === "GET") return send(response, 200, { status: "ready" });
        if (request.url === "/clawdia/session" && options.openid) return session(request, response);
        if (request.url !== "/clawdia/agents" || request.method !== "POST")
            return send(response, 404, { error: "not_found" });
        const person = await creator(request.headers.authorization, request.headers["idempotency-key"]);
        if ("status" in person) return refuse(response, person);
        const owner = person.userId;
        // A creation by OpenID that was not a repetition took one request from the owner's creation limit. Only a
        // request that inserts a new agent keeps it: an invalid body, a conflict or a repetition gives it back.
        let unused = person.charged;
        try {
            const creation = await readCreation(request);
            const repeated = store.byRequest(owner, creation.key) !== undefined;
            const agent = store.create(owner, creation.key, creation.name, creation.description);
            if (!repeated) unused = false;
            await manager.ensure(agent);
            const ready = store.get(agent.id)!;
            return send(response, 200, {
                id: ready.id,
                status: ready.status,
                roomId: ready.room_id,
                userId: `@clawdia_${ready.id.replaceAll("-", "")}:${serverName}`,
            });
        } catch (error) {
            const code =
                error instanceof SyntaxError
                    ? "invalid_request"
                    : error instanceof Error
                      ? error.message
                      : "provisioning_failed";
            const status =
                code === "request_conflict" ? 409 : ["invalid_request", "body_too_large"].includes(code) ? 400 : 503;
            return send(response, status, { error: status === 503 ? "provisioning_failed" : code });
        } finally {
            if (unused) limits.refund(`create:${owner}`, CREATIONS);
        }
    });
}

/**
 * Read deployment names while keeping existing installations compatible. `ELEMENT_AGENTS_OPENID` (exactly `1`) turns
 * on Matrix OpenID tokens: creation by OpenID and `/clawdia/session`, besides the session's access token.
 */
export function agentEnvironment(env: NodeJS.ProcessEnv = process.env): {
    allowed: ReadonlySet<string>;
    stateDir: string;
    openid: boolean;
} {
    return {
        allowed: new Set(
            (env.ELEMENT_AGENTS_ALLOWED_USERS ?? env.CLAWDIA_ALLOWED_USERS ?? "").split(",").filter(Boolean),
        ),
        stateDir: path.resolve(
            env.ELEMENT_AGENTS_STATE_DIR ?? env.CLAWDIA_STATE_DIR ?? env.ELEMENT_AGENTS_DEFAULT_STATE_DIR ?? "./state",
        ),
        openid: env.ELEMENT_AGENTS_OPENID === "1",
    };
}

/** Start the service with one writer for its state and Pi stores. */
export async function main(): Promise<void> {
    process.umask(0o077);
    const quiet = (): void => {};
    MatrixBotSdk.LogService.setLogger({
        trace: quiet,
        debug: quiet,
        info: quiet,
        warn: quiet,
        error: logMatrixError,
    });
    const homeserver = process.env.MATRIX_HOMESERVER?.replace(/\/$/, "");
    const serverName = process.env.MATRIX_SERVER_NAME;
    const adminToken = process.env.MATRIX_ADMIN_TOKEN;
    const model = process.env.PI_MODEL;
    const { allowed, stateDir, openid } = agentEnvironment();
    if (!homeserver || !serverName || !adminToken || !model || !allowed.size) throw new Error("service_not_configured");
    const { models, provider } = createInstallationModels();
    // The service model and each tier's child model are checked against the provider's catalog before anything
    // starts. Plain `openai` keeps its previous behavior (checked only when a conversation opens): its startup contract
    // and integration fixture run synthetic models.
    const known = (id: string): boolean => !!models.getModel(provider, id);
    if (delegationProviders.includes(provider)) assertTierModels({ orchestrator: model }, known);
    const modelTiers = readModelTiers();
    assertTierModels(modelTiers, known);
    // Factories load once, from the service's own files, before any agent starts.
    const delegation = readDelegationConfig();
    if (delegation.enabled && !delegationProviders.includes(provider))
        throw new Error("delegation_requires_service_codex");
    if (delegation.enabled && provider === "openai-codex")
        await ServiceCodexCredentials.fromEnv(process.env, true).read(provider);
    const factories = delegation.enabled
        ? await loadDelegationFactories(delegation, path.join(import.meta.dirname, "factories"))
        : undefined;
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await chmod(stateDir, 0o700);
    const release = await lock(stateDir, {
        realpath: true,
        lockfilePath: path.join(stateDir, "writer.lock"),
        stale: 10_000,
    });
    const store = new AgentStore(path.join(stateDir, "agents.sqlite"));
    const manager = new AgentManager(
        {
            homeserver,
            serverName,
            adminToken,
            model,
            stateDir,
            modelTiers,
            ...(factories ? { delegation: factories } : {}),
        },
        store,
    );
    const server = createAgentHttpServer(manager, allowed, serverName, openid ? { openid: { homeserver } } : {});
    server.requestTimeout = 30_000;
    server.listen(Number(process.env.PORT ?? 8787), process.env.HOST ?? "127.0.0.1");
    for (const agent of store.all())
        void manager.recover(agent).catch(() => console.error("Agent recovery failed", agent.id));
    const stop = async (): Promise<void> => {
        server.close();
        await manager.close();
        store.close();
        await release();
        // The Matrix SDK retains sync sockets after stop, so exit after durable cleanup.
        // oxlint-disable-next-line unicorn/no-process-exit
        process.exit(0);
    };
    process.once("SIGINT", () => void stop());
    process.once("SIGTERM", () => void stop());
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
    main().catch((error: unknown) => {
        const candidate = (error as { code?: unknown })?.code;
        const code =
            typeof candidate === "string" && /^[A-Z0-9_]{1,40}$/.test(candidate)
                ? candidate
                : "configuration_or_runtime";
        console.error("Agent service startup failed", describeStartupError(error) ?? code);
        process.exitCode = 1;
    });
}
