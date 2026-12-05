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
import { CREATIONS, EXCHANGES, READS, RequestLimits, ServiceSessions } from "./serviceSessions.ts";

import {
    homeserverKeys,
    isAudience,
    KEYS_TIMEOUT_MS,
    PROOF_HEADER,
    parseProofHeader,
    proveSession,
    SESSION_PATH,
    type BoundDevice,
    type KeysQuery,
} from "./writeProof.ts";
import { centralRead, type CentralInstallation } from "./centralRead.ts";

type SessionProof = { mode: "off" } | { mode: "accept" | "require"; origin: string };

export function readSessionProof(env: NodeJS.ProcessEnv): SessionProof {
    const mode = env.ELEMENT_AGENTS_SESSION_PROOF ?? "off";
    if (mode === "off") return { mode };
    if (mode !== "accept" && mode !== "require") throw new Error("session_proof_mode_invalid");
    const origin = env.ELEMENT_AGENTS_PUBLIC_ORIGIN;
    if (!origin?.startsWith("https://") || !isAudience(origin)) throw new Error("session_proof_origin_invalid");
    return { mode, origin };
}

/** Try each selected agent once, skipping only a rejected credential. */
function rotatingKeys(store: AgentStore, homeserver: string): KeysQuery {
    let next = 0;
    return async (userId, deviceId) => {
        let credentials: string[];
        try {
            credentials = store.botTokens();
        } catch {
            return { ok: false, reason: "keys_store_unavailable", ms: 0 };
        }
        if (!credentials.length) return { ok: false, reason: "keys_no_credential", ms: 0 };
        const start = performance.now();
        const first = next++ % credentials.length;
        // TODO(design-Q1): Confirm the attempt budget. The total deadline includes reading each response.
        for (let offset = 0; offset < Math.min(3, credentials.length); offset++) {
            const timeoutMs = Math.floor(KEYS_TIMEOUT_MS - (performance.now() - start));
            if (timeoutMs <= 0) break;
            const result = await homeserverKeys(homeserver, credentials[(first + offset) % credentials.length], {
                timeoutMs,
            })(userId, deviceId);
            if (result.ok || result.status !== 401) return result;
        }
        return { ok: false, reason: "keys_credentials_unavailable", ms: performance.now() - start };
    };
}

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
    openid?: { homeserver: string; sessionProof?: SessionProof };
    /** Present only while the central reads are enabled. */
    central?: CentralInstallation;
    /** Clock of sessions, spent tokens and request limits, in milliseconds. */
    now?: () => number;
}

/** An HTTP refusal. Bodies are fixed codes: no token, user or homeserver answer is ever echoed. */
interface Refusal {
    status: 400 | 401 | 403 | 429 | 503;
    error:
        | "unauthorized"
        | "forbidden"
        | "rate_limited"
        | "identity_unavailable"
        | "provisioning_failed"
        | "invalid_request"
        | "client_outdated"
        | "proof_invalid"
        | "device_not_verified"
        | "proof_unavailable"
        | "read_unavailable";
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
    const proof = options.openid?.sessionProof ?? { mode: "off" };
    const keys = options.openid && rotatingKeys(store, options.openid.homeserver);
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

    /** Identify an allowed OpenID holder. Each route then applies its own limit and spend order. */
    const openIdPerson = async (token: string): Promise<string | Refusal> => {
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
        return userId;
    };

    const spend = (token: string, userId: string): Refusal | undefined => {
        const result = spent.spend(token, userId);
        if (result === "spent") return undefined;
        if (result === "reused") return { status: 401, error: "unauthorized" };
        return { status: 429, error: "rate_limited", retryAfter: result };
    };

    const openIdCreator = async (token: string, key: unknown): Promise<Person | Refusal> => {
        const userId = await openIdPerson(token);
        if (typeof userId !== "string") return userId;
        if (spent.has(token)) return { status: 401, error: "unauthorized" };
        const bucket = `create:${userId}`;
        let charged: boolean;
        try {
            // Reads the store: a failure there answers 503 and spends nothing, instead of rejecting outside any handler.
            charged = typeof key !== "string" || store.byRequest(userId, key) === undefined;
        } catch {
            console.error("Agent API store read failed before the limit");
            return { status: 503, error: "provisioning_failed" };
        }
        const wait = charged ? limits.take(bucket, CREATIONS) : 0;
        if (wait) return { status: 429, error: "rate_limited", retryAfter: wait };
        // Requests that use no limit still spend their token, so the person's share of spent tokens bounds them.
        const refusal = spend(token, userId);
        if (refusal) {
            if (charged) limits.refund(bucket, CREATIONS);
            return refusal;
        }
        return { userId, charged };
    };

    /**
     * Who creates: an OpenID token while `ELEMENT_AGENTS_OPENID=1`, or the access token of the owner's session. A
     * repetition of a creation the person already made (same `key`) creates nothing, so it takes nothing from the
     * creation limit; this is read before the limit, and again by the creation itself.
     */
    const creator = async (authorization: string | undefined, key: unknown): Promise<Person | Refusal> => {
        if (options.openid && authorization?.startsWith(OPENID_SCHEME))
            return openIdCreator(authorization.slice(OPENID_SCHEME.length), key);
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
            try {
                for await (const part of request.iterator({ destroyOnReturn: false })) {
                    if (part.length === 0) continue;
                    request.resume();
                    return refuse(response, { status: 400, error: "invalid_request" });
                }
            } catch {
                return refuse(response, { status: 400, error: "invalid_request" });
            }
            const token = authorization?.startsWith(OPENID_SCHEME) ? authorization.slice(OPENID_SCHEME.length) : "";
            if (!isOpenIdToken(token) || ServiceSessions.looksLike(token))
                return refuse(response, { status: 401, error: "unauthorized" });
            const rawHeader = request.headers[PROOF_HEADER];
            const header = proof.mode === "off" ? undefined : parseProofHeader(rawHeader);
            if (proof.mode === "require" && !header)
                return refuse(response, {
                    status: 400,
                    error: rawHeader === undefined ? "client_outdated" : "proof_invalid",
                });
            const userId = await openIdPerson(token);
            if (typeof userId !== "string") return refuse(response, userId);
            // No await between checking the spent record and reserving this token's place in it.
            const refusal = spend(token, userId);
            if (refusal) return refuse(response, refusal);

            let device: BoundDevice | undefined;
            if (proof.mode !== "off") {
                if (header && keys) {
                    const result = await proveSession(
                        { header, openIdToken: token, audience: proof.origin, body: "", userId },
                        keys,
                    );
                    if (result.ok) {
                        device = { deviceId: result.deviceId, deviceKey: result.deviceKey };
                        console.error("Agent API session proof", "verified");
                    } else {
                        console.error("Agent API session proof", result.error, result.reason);
                        if (proof.mode === "require") {
                            const unavailable = result.error === "proof_unavailable";
                            return refuse(response, {
                                status: unavailable ? 503 : 403,
                                error: result.error,
                                retryAfter: unavailable ? 10 : undefined,
                            });
                        }
                    }
                } else {
                    console.error("Agent API session proof", rawHeader === undefined ? "no_proof" : "malformed_header");
                }
            }
            const wait = limits.take(`exchange:${userId}`, EXCHANGES);
            if (wait) return refuse(response, { status: 429, error: "rate_limited", retryAfter: wait });
            const issued = sessions.issue(userId, device);
            return send(response, 200, {
                session: issued.token,
                userId,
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
        if (request.url === SESSION_PATH && options.openid) return session(request, response);
        if (request.method === "GET" && options.openid && options.central && request.url) {
            const url = request.url;
            if (
                url === "/clawdia/workspace" ||
                url === "/clawdia/agents" ||
                /^\/clawdia\/agents\/[a-f0-9-]{36}(?:\/delegations)?$/u.test(url)
            ) {
                const authorization = request.headers.authorization;
                const current = sessions.resolve(authorization?.startsWith("Bearer ") ? authorization.slice(7) : "");
                if (!current) return refuse(response, { status: 401, error: "unauthorized" });
                const wait = limits.take(`read:${current.userId}`, READS);
                if (wait) return refuse(response, { status: 429, error: "rate_limited", retryAfter: wait });
                try {
                    const result = centralRead(store, current.userId, url, options.central);
                    return result === undefined
                        ? send(response, 404, { error: "not_found" })
                        : send(response, 200, result);
                } catch {
                    console.error("Agent API central read failed");
                    return refuse(response, { status: 503, error: "read_unavailable" });
                }
            }
        }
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
    central: boolean;
    accountLabel: string | null;
} {
    const central = env.ELEMENT_AGENTS_CENTRAL ?? "0";
    if (central !== "0" && central !== "1") throw new Error("central_flag_invalid");
    const accountLabel = env.ELEMENT_AGENTS_ACCOUNT_LABEL || null;
    if (
        accountLabel !== null &&
        (Array.from(accountLabel).length > 80 || /[\r\n\u0085\u2028\u2029]/u.test(accountLabel))
    )
        throw new Error("account_label_invalid");
    return {
        allowed: new Set(
            (env.ELEMENT_AGENTS_ALLOWED_USERS ?? env.CLAWDIA_ALLOWED_USERS ?? "").split(",").filter(Boolean),
        ),
        stateDir: path.resolve(
            env.ELEMENT_AGENTS_STATE_DIR ?? env.CLAWDIA_STATE_DIR ?? env.ELEMENT_AGENTS_DEFAULT_STATE_DIR ?? "./state",
        ),
        openid: env.ELEMENT_AGENTS_OPENID === "1",
        central: central === "1",
        accountLabel,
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
    const { allowed, stateDir, openid, central, accountLabel } = agentEnvironment();
    const sessionProof = readSessionProof(process.env);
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
    const server = createAgentHttpServer(
        manager,
        allowed,
        serverName,
        openid
            ? {
                  openid: { homeserver, sessionProof },
                  ...(central
                      ? {
                            central: {
                                provider,
                                model,
                                tiers: modelTiers,
                                factories,
                                authMode:
                                    provider === "anthropic"
                                        ? process.env.PI_ANTHROPIC_AUTH || "api_key"
                                        : provider === "openai-codex"
                                          ? "oauth"
                                          : "api_key",
                                accountLabel,
                            },
                        }
                      : {}),
              }
            : {},
    );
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
