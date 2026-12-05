/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentStore } from "./store.ts";
import { createAgentHttpServer, agentEnvironment, readSessionProof, type AgentHttpOptions } from "./server.ts";
import { ServiceSessions } from "./serviceSessions.ts";
import { type BoundDevice } from "./writeProof.ts";
import { Person, signText } from "./fixtures/proofKeys.ts";
import type { AgentManager } from "./matrix.ts";

void test("element-agents deployment settings override legacy settings without widening an empty allowlist", () => {
    const config = agentEnvironment({
        ELEMENT_AGENTS_ALLOWED_USERS: "@current:test",
        CLAWDIA_ALLOWED_USERS: "@legacy:test",
        ELEMENT_AGENTS_STATE_DIR: "/existing/agents",
        CLAWDIA_STATE_DIR: "/other/agents",
    });
    assert.deepEqual([...config.allowed], ["@current:test"]);
    assert.equal(config.stateDir, "/existing/agents");
    assert.equal(
        agentEnvironment({ ELEMENT_AGENTS_ALLOWED_USERS: "", CLAWDIA_ALLOWED_USERS: "@legacy:test" }).allowed.size,
        0,
    );
});

void test("OpenID tokens are on only with ELEMENT_AGENTS_OPENID exactly 1", () => {
    assert.equal(agentEnvironment({}).openid, false);
    for (const value of ["0", "true", "yes", " 1", ""])
        assert.equal(agentEnvironment({ ELEMENT_AGENTS_OPENID: value }).openid, false, value);
    assert.equal(agentEnvironment({ ELEMENT_AGENTS_OPENID: "1" }).openid, true);
});

void test("legacy deployment settings retain the existing agent state and identities", () => {
    const config = agentEnvironment({
        CLAWDIA_ALLOWED_USERS: "@owner:test",
        CLAWDIA_STATE_DIR: "/existing/private-state",
    });
    assert.deepEqual([...config.allowed], ["@owner:test"]);
    assert.equal(config.stateDir, "/existing/private-state");
});

void test("image state defaults preserve explicit legacy and canonical directories", () => {
    const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
    const stateSetting = dockerfile.match(/^ENV (\w+)=\/data /m)?.[1];
    assert.ok(stateSetting);
    const imageEnvironment = { [stateSetting]: "/data" };
    assert.equal(agentEnvironment(imageEnvironment).stateDir, "/data");
    assert.equal(
        agentEnvironment({ ...imageEnvironment, CLAWDIA_STATE_DIR: "/existing/private-state" }).stateDir,
        "/existing/private-state",
    );
    assert.equal(
        agentEnvironment({
            ...imageEnvironment,
            CLAWDIA_STATE_DIR: "/existing/private-state",
            ELEMENT_AGENTS_STATE_DIR: "/selected/private-state",
        }).stateDir,
        "/selected/private-state",
    );
});

async function fixture() {
    const store = new AgentStore(":memory:");
    const manager = {
        store,
        matrixRequest: async (_path: string, token: string) => {
            if (token === "invalid") throw new Error("matrix_401");
            return { user_id: token === "other" ? "@other:test" : "@owner:test" };
        },
        ensure: async (agent: { id: string }) => {
            store.token(agent.id, "test-only-bot-secret");
            store.room(agent.id, "!private:test");
            store.status(agent.id, "ready");
        },
    };
    const server = createAgentHttpServer(manager as unknown as AgentManager, new Set(["@owner:test"]), "test");
    const dir = await mkdtemp(path.join(tmpdir(), "agents-http-"));
    const socketPath =
        process.platform === "win32" ? `\\\\.\\pipe\\agents-${randomUUID()}` : path.join(dir, "api.sock");
    server.listen(socketPath);
    await once(server, "listening");

    return {
        store,
        socketPath,
        close: async () => {
            await new Promise<void>((done) => server.close(() => done()));
            store.close();
            await rm(dir, { recursive: true, force: true });
        },
    };
}

function request(
    socketPath: string,
    token?: string,
    payload: unknown = { name: "Analista" },
    key = randomUUID(),
): Promise<Response> {
    return new Promise((resolve, reject) => {
        const req = httpRequest(
            {
                socketPath,
                path: "/clawdia/agents",
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Idempotency-Key": key,
                    ...(token ? { Authorization: `Bearer ${token}` } : {}),
                },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.once("error", reject);
                res.once("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
            },
        );
        req.once("error", reject);
        req.end(JSON.stringify(payload));
    });
}

void test("requires a valid allowed Matrix identity before creating resources", async () => {
    const f = await fixture();
    try {
        assert.equal((await request(f.socketPath)).status, 401);
        assert.equal((await request(f.socketPath, "invalid")).status, 401);
        assert.equal((await request(f.socketPath, "other")).status, 403);
        assert.equal(f.store.all().length, 0);
    } finally {
        await f.close();
    }
});

void test("ignores a forged owner, returns only public registration data, and deduplicates", async () => {
    const f = await fixture();
    try {
        const key = randomUUID();
        const body = { name: "Analista", owner: "@other:test" };
        const first = await request(f.socketPath, "owner", body, key);
        const result = (await first.json()) as { id: string; roomId: string; userId: string };
        assert.equal(first.status, 200);
        assert.equal(f.store.get(result.id)?.owner, "@owner:test");
        assert.equal(result.roomId, "!private:test");
        assert.deepEqual(Object.keys(result).sort(), ["id", "roomId", "status", "userId"]);
        assert.deepEqual(await (await request(f.socketPath, "owner", body, key)).json(), result);
        assert.equal(f.store.all().length, 1);
        assert.equal((await request(f.socketPath, "owner", { name: "Changed" }, key)).status, 409);
    } finally {
        await f.close();
    }
});

void test("validates the creation body and bounds request size", async () => {
    const f = await fixture();
    try {
        for (const body of [null, [], { name: " " }, { name: "Agent", description: 42 }, { name: "x".repeat(9000) }]) {
            assert.equal((await request(f.socketPath, "owner", body)).status, 400);
        }
        assert.equal(f.store.all().length, 0);
    } finally {
        await f.close();
    }
});

/** A homeserver stand-in that issues OpenID tokens and answers userinfo as Synapse does. */
async function openIdHomeserver(now: () => number) {
    const issued = new Map<string, { userId: string; expiresAt: number }>();
    const seen: string[] = [];
    let missing = false;
    let delayMs = 0;
    let bloated = false;
    let keyResponse: (authorization: string | undefined) => [number, unknown] | "disconnect" | "hold" = () => [503, {}];
    const server = createServer((request, response) => {
        seen.push(request.url!);
        const url = new URL(request.url!, "http://homeserver.test");
        const answer = (status: number, body: unknown): void => {
            response.writeHead(status, { "Content-Type": "application/json" });
            response.end(JSON.stringify(body));
        };
        if (url.pathname === "/_matrix/client/v3/keys/query") {
            request.resume();
            const result = keyResponse(request.headers.authorization);
            if (result === "disconnect") return request.socket.destroy();
            if (result !== "hold") answer(...result);
            return;
        }
        const reply = (): void => {
            if (missing || url.pathname !== "/_matrix/federation/v1/openid/userinfo")
                return answer(404, { errcode: "M_UNRECOGNIZED", error: "Unrecognized request" });
            const token = issued.get(url.searchParams.get("access_token") ?? "");
            if (!token || token.expiresAt <= now())
                return answer(401, { errcode: "M_UNKNOWN_TOKEN", error: "Access Token unknown or expired" });
            answer(200, bloated ? { sub: token.userId, padding: "x".repeat(70_000) } : { sub: token.userId });
        };
        if (delayMs) setTimeout(reply, delayMs);
        else reply();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        seen,
        setKeys: (answer: typeof keyResponse) => {
            keyResponse = answer;
        },
        /** A new OpenID token of `userId`, valid for `ttl` (Synapse: one hour). */
        mint(userId: string, ttl = 3_600_000): string {
            const token = randomBytes(18).toString("base64url");
            issued.set(token, { userId, expiresAt: now() + ttl });
            return token;
        },
        /** Answer 404 to everything, like a listener without the `federation` or `openid` resource. */
        removeEndpoint(): void {
            missing = true;
        },
        /** Hold each answer for `ms`, so that requests overlap. */
        delay(ms: number): void {
            delayMs = ms;
        },
        /** Answer valid tokens with a body of about 70 KB. */
        bloat(): void {
            bloated = true;
        },
        close: () => new Promise<void>((done) => server.close(() => done())),
    };
}

interface Answer {
    status: number;
    headers: IncomingHttpHeaders;
    text: string;
}

function call(
    socketPath: string,
    method: string,
    route: string,
    authorization?: string,
    body?: unknown,
    key: string = randomUUID(),
    extraHeaders: Record<string, string> = {},
): Promise<Answer> {
    return new Promise((resolve, reject) => {
        const req = httpRequest(
            {
                socketPath,
                path: route,
                method,
                headers: {
                    "Content-Type": "application/json",
                    "Idempotency-Key": key,
                    ...extraHeaders,
                    ...(authorization ? { Authorization: authorization } : {}),
                },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.once("error", reject);
                res.once("end", () =>
                    resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString() }),
                );
            },
        );
        req.once("error", reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
    });
}

/**
 * The HTTP API with OpenID on (unless `openid: false`), a homeserver stand-in, a movable clock and every console line
 * captured. `close()` fails if any token or session handed out appears in a log line.
 */
async function openIdFixture(
    options: {
        allowed?: string[];
        openid?: boolean;
        sessionProof?: NonNullable<AgentHttpOptions["openid"]>["sessionProof"];
        central?: AgentHttpOptions["central"];
    } = {},
) {
    let clock = 1_700_000_000_000;
    const now = (): number => clock;
    const hs = await openIdHomeserver(now);
    const store = new AgentStore(":memory:");
    const whoami: string[] = [];
    const manager = {
        store,
        matrixRequest: async (_path: string, token: string) => {
            whoami.push(token);
            if (token === "legacy-session-of-owner") return { user_id: "@owner:test" };
            throw new Error("matrix_401");
        },
        ensure: async (agent: { id: string }) => {
            store.token(agent.id, "test-only-bot-secret");
            store.room(agent.id, "!private:test");
            store.status(agent.id, "ready");
        },
    };
    const logs: string[] = [];
    const originals = { error: console.error, log: console.log, warn: console.warn, info: console.info };
    for (const level of ["error", "log", "warn", "info"] as const)
        console[level] = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
    const dir = await mkdtemp(path.join(tmpdir(), "agents-openid-"));
    const servers: ReturnType<typeof createAgentHttpServer>[] = [];
    /** Start an API process over the same store: a second call is a restart. */
    const start = async (): Promise<string> => {
        const server = createAgentHttpServer(
            manager as unknown as AgentManager,
            new Set(options.allowed ?? ["@owner:test", "@second:test"]),
            "test",
            options.openid === false
                ? { now }
                : { openid: { homeserver: hs.url, sessionProof: options.sessionProof }, central: options.central, now },
        );
        const socketPath = path.join(dir, `api-${servers.length}.sock`);
        server.listen(socketPath);
        await once(server, "listening");
        servers.push(server);
        return socketPath;
    };
    const secrets = new Set<string>(["test-only-bot-secret", "legacy-session-of-owner"]);
    const socketPath = await start();
    return {
        store,
        hs,
        whoami,
        logs,
        socketPath,
        start,
        advance: (ms: number): void => {
            clock += ms;
        },
        mint: (userId: string, ttl?: number): string => {
            const token = hs.mint(userId, ttl);
            secrets.add(token);
            return token;
        },
        /** Exchange a fresh OpenID token of `userId` for a session, which is also watched for in the logs. */
        exchange: async (userId = "@owner:test", at = socketPath): Promise<Answer & { session?: string }> => {
            const token = hs.mint(userId);
            secrets.add(token);
            const answer = await call(at, "POST", "/clawdia/session", `MatrixOpenID ${token}`);
            const session =
                answer.status === 200 ? (JSON.parse(answer.text) as { session: string }).session : undefined;
            if (session) secrets.add(session);
            return { ...answer, session };
        },
        close: async () => {
            await Promise.all(servers.map((server) => new Promise<void>((done) => server.close(() => done()))));
            Object.assign(console, originals);
            store.close();
            await hs.close();
            await rm(dir, { recursive: true, force: true });
            const written = logs.join("\n");
            for (const secret of secrets) assert.equal(written.includes(secret), false, "a token was logged");
        },
    };
}

const create = (f: { socketPath: string }, authorization?: string, key?: string, name = "Analista") =>
    call(f.socketPath, "POST", "/clawdia/agents", authorization, { name }, key);

void test("a store failure while reading a repetition answers 503, keeps the process and spends nothing", async () => {
    const f = await openIdFixture();
    const byRequest = f.store.byRequest.bind(f.store);
    try {
        f.store.byRequest = () => {
            throw new Error("database is not open");
        };
        const token = f.mint("@owner:test");
        const key = randomUUID();
        const failed = await create(f, `MatrixOpenID ${token}`, key);
        assert.equal(failed.status, 503);
        assert.deepEqual(JSON.parse(failed.text), { error: "provisioning_failed" });
        assert.deepEqual(f.logs, ["Agent API store read failed before the limit"]);
        f.store.byRequest = byRequest;
        // The same token was not spent, and the server still answers.
        assert.equal((await create(f, `MatrixOpenID ${token}`, key)).status, 200);
        assert.equal(f.store.all().length, 1);
    } finally {
        f.store.byRequest = byRequest;
        await f.close();
    }
});

void test("creates an agent for the person an OpenID token names, without the session token or whoami", async () => {
    const f = await openIdFixture();
    try {
        const token = f.mint("@owner:test");
        const answer = await create(f, `MatrixOpenID ${token}`);
        assert.equal(answer.status, 200);
        const result = JSON.parse(answer.text) as { id: string };
        assert.deepEqual(Object.keys(result).sort(), ["id", "roomId", "status", "userId"]);
        assert.equal(f.store.get(result.id)?.owner, "@owner:test");
        assert.equal(answer.text.includes(token), false);
        assert.deepEqual(f.whoami, []);
        assert.deepEqual(f.hs.seen, [`/_matrix/federation/v1/openid/userinfo?access_token=${token}`]);
    } finally {
        await f.close();
    }
});

void test("an OpenID token is exchanged once; a fresh one repeats the same idempotent creation", async () => {
    const f = await openIdFixture();
    try {
        const key = randomUUID();
        const token = f.mint("@owner:test");
        const first = await create(f, `MatrixOpenID ${token}`, key);
        assert.equal(first.status, 200);
        assert.deepEqual(JSON.parse((await create(f, `MatrixOpenID ${token}`, key)).text), { error: "unauthorized" });
        assert.equal(f.hs.seen.length, 1, "a spent token is refused before the homeserver is asked");
        const again = await create(f, `MatrixOpenID ${f.mint("@owner:test")}`, key);
        assert.equal(again.status, 200);
        assert.deepEqual(JSON.parse(again.text), JSON.parse(first.text));
        assert.equal(f.store.all().length, 1);
    } finally {
        await f.close();
    }
});

void test("refuses invalid, expired and malformed OpenID tokens without creating anything", async () => {
    const f = await openIdFixture();
    try {
        assert.equal((await create(f, "MatrixOpenID notIssuedByTheHomeserver")).status, 401);
        const expiring = f.mint("@owner:test", 60_000);
        f.advance(60_000);
        const expired = await create(f, `MatrixOpenID ${expiring}`);
        assert.equal(expired.status, 401);
        assert.deepEqual(JSON.parse(expired.text), { error: "unauthorized" });
        const asked = f.hs.seen.length;
        for (const malformed of ["MatrixOpenID ", "MatrixOpenID has space", `MatrixOpenID ${"x".repeat(513)}`])
            assert.equal((await create(f, malformed)).status, 401, malformed);
        assert.equal(f.hs.seen.length, asked, "a malformed token never reaches the homeserver");
        assert.equal((await create(f)).status, 401);
        assert.equal(f.store.all().length, 0);
    } finally {
        await f.close();
    }
});

void test("refuses a person of another server even when listed, and a local person not listed", async () => {
    const f = await openIdFixture({ allowed: ["@owner:test", "@owner:elsewhere.test"] });
    try {
        for (const userId of ["@owner:elsewhere.test", "@owner:test.elsewhere", "@intruder:test"]) {
            const answer = await create(f, `MatrixOpenID ${f.mint(userId)}`);
            assert.equal(answer.status, 403, userId);
            assert.deepEqual(JSON.parse(answer.text), { error: "forbidden" });
        }
        assert.equal(f.store.all().length, 0);
    } finally {
        await f.close();
    }
});

void test("a homeserver without the userinfo endpoint is unavailability, logged as a code", async () => {
    const f = await openIdFixture();
    try {
        f.hs.removeEndpoint();
        const answer = await create(f, `MatrixOpenID ${f.mint("@owner:test")}`);
        assert.equal(answer.status, 503);
        assert.deepEqual(JSON.parse(answer.text), { error: "identity_unavailable" });
        assert.deepEqual(f.logs, ["Agent API identity check failed openid_404"]);
        assert.equal(f.store.all().length, 0);
    } finally {
        await f.close();
    }
});

void test("during the transition both tokens are accepted, and a session of this service never reaches whoami", async () => {
    const f = await openIdFixture();
    try {
        const legacy = await create(f, "Bearer legacy-session-of-owner");
        assert.equal(legacy.status, 200);
        assert.deepEqual(f.whoami, ["legacy-session-of-owner"]);
        assert.deepEqual(f.logs, ["Agent API creation authenticated by a Matrix session token"]);
        assert.equal((await create(f, `MatrixOpenID ${f.mint("@owner:test")}`)).status, 200);
        const { session } = await f.exchange();
        assert.equal((await create(f, `Bearer ${session}`)).status, 401);
        assert.deepEqual(f.whoami, ["legacy-session-of-owner"], "a session is never sent to the homeserver");
        assert.equal((await create(f, "Bearer unknown")).status, 401);
        assert.equal(f.store.all().length, 2);
    } finally {
        await f.close();
    }
});

void test("without ELEMENT_AGENTS_OPENID the API answers as the previous image", async () => {
    const f = await openIdFixture({ openid: false });
    try {
        assert.equal((await create(f, `MatrixOpenID ${f.mint("@owner:test")}`)).status, 401);
        for (const method of ["POST", "GET", "DELETE"])
            assert.equal((await call(f.socketPath, method, "/clawdia/session")).status, 404, method);
        assert.deepEqual(f.hs.seen, []);
        assert.equal((await create(f, "Bearer legacy-session-of-owner")).status, 200);
        assert.equal(f.store.all().length, 1);
    } finally {
        await f.close();
    }
});

void test("a session is exchanged for an OpenID token, read with it, and ends at its expiry", async () => {
    const f = await openIdFixture();
    try {
        const token = f.mint("@owner:test");
        const exchanged = await call(f.socketPath, "POST", "/clawdia/session", `MatrixOpenID ${token}`);
        assert.equal(exchanged.status, 200);
        assert.equal(exchanged.headers["cache-control"], "no-store");
        const body = JSON.parse(exchanged.text) as { session: string; userId: string; expiresIn: number };
        assert.deepEqual(Object.keys(body).sort(), ["expiresIn", "session", "userId"]);
        assert.match(body.session, /^eas1_[A-Za-z0-9_-]{43}$/);
        assert.deepEqual([body.userId, body.expiresIn], ["@owner:test", 900]);
        assert.equal(exchanged.text.includes(token), false);
        assert.equal(
            (await call(f.socketPath, "POST", "/clawdia/session", `MatrixOpenID ${token}`)).status,
            401,
            "the OpenID token is spent",
        );
        const read = async () => call(f.socketPath, "GET", "/clawdia/session", `Bearer ${body.session}`);
        assert.deepEqual(JSON.parse((await read()).text), { userId: "@owner:test", expiresIn: 900 });
        f.advance(900_000 - 1_000);
        assert.deepEqual(JSON.parse((await read()).text), { userId: "@owner:test", expiresIn: 1 });
        f.advance(1_000);
        const expired = await read();
        assert.equal(expired.status, 401);
        assert.deepEqual(JSON.parse(expired.text), { error: "unauthorized" });
        // Only an OpenID token is exchanged, and only a session reads.
        assert.equal(
            (await call(f.socketPath, "POST", "/clawdia/session", "Bearer legacy-session-of-owner")).status,
            401,
        );
        const other = f.mint("@owner:test");
        assert.equal((await call(f.socketPath, "GET", "/clawdia/session", `Bearer ${other}`)).status, 401);
        assert.equal((await call(f.socketPath, "GET", "/clawdia/session", `MatrixOpenID ${other}`)).status, 401);
        assert.equal((await call(f.socketPath, "GET", "/clawdia/session")).status, 401);
        assert.equal((await call(f.socketPath, "PUT", "/clawdia/session", `Bearer ${body.session}`)).status, 404);
        assert.deepEqual(f.whoami, []);
        assert.equal(f.store.all().length, 0);
    } finally {
        await f.close();
    }
});

void test("a revoked session ends, and a restart ends every session", async () => {
    const f = await openIdFixture();
    try {
        const { session } = await f.exchange();
        const deleted = await call(f.socketPath, "DELETE", "/clawdia/session", `Bearer ${session}`);
        assert.equal(deleted.status, 204);
        assert.equal(deleted.text, "");
        assert.equal((await call(f.socketPath, "GET", "/clawdia/session", `Bearer ${session}`)).status, 401);
        const kept = (await f.exchange()).session;
        const restarted = await f.start();
        assert.equal((await call(restarted, "GET", "/clawdia/session", `Bearer ${kept}`)).status, 401);
        const fresh = await f.exchange("@owner:test", restarted);
        assert.equal(fresh.status, 200);
        assert.equal((await call(restarted, "GET", "/clawdia/session", `Bearer ${fresh.session}`)).status, 200);
    } finally {
        await f.close();
    }
});

void test("each person has a limit of exchanges, reads and creations, answered with Retry-After", async () => {
    const f = await openIdFixture();
    try {
        for (let i = 0; i < 10; i++) assert.equal((await f.exchange()).status, 200);
        const limited = await f.exchange();
        assert.equal(limited.status, 429);
        assert.deepEqual(JSON.parse(limited.text), { error: "rate_limited" });
        assert.equal(limited.headers["retry-after"], "60");
        assert.equal((await f.exchange("@second:test")).status, 200, "another person keeps their own limit");
        f.advance(60_000);
        const { session } = await f.exchange();
        assert.ok(session);

        const read = () => call(f.socketPath, "GET", "/clawdia/session", `Bearer ${session}`);
        for (let i = 0; i < 60; i++) assert.equal((await read()).status, 200);
        const tooMany = await read();
        assert.equal(tooMany.status, 429);
        assert.equal(tooMany.headers["retry-after"], "1");
        f.advance(1_000);
        assert.equal((await read()).status, 200);

        for (let i = 0; i < 5; i++)
            assert.equal((await create(f, `MatrixOpenID ${f.mint("@owner:test")}`)).status, 200);
        const kept = f.mint("@owner:test");
        const refused = await create(f, `MatrixOpenID ${kept}`);
        assert.equal(refused.status, 429);
        assert.equal(refused.headers["retry-after"], "600");
        f.advance(600_000);
        assert.equal(
            (await create(f, `MatrixOpenID ${kept}`)).status,
            200,
            "a limited request does not spend the token",
        );
        assert.equal(f.store.all().length, 6);
    } finally {
        await f.close();
    }
});

void test("failed verifications have no shared limit, so nobody can lock an allowed person out", async () => {
    const f = await openIdFixture({ allowed: ["@owner:test", "@owner:elsewhere.test"] });
    try {
        for (let i = 0; i < 100; i++) assert.equal((await create(f, `MatrixOpenID unknownToken${i}`)).status, 401);
        // Valid tokens of an unlisted person and of a listed person of another server are failures too.
        for (const outsider of ["@intruder:test", "@owner:elsewhere.test"])
            for (let i = 0; i < 20; i++)
                assert.equal(
                    (await call(f.socketPath, "POST", "/clawdia/session", `MatrixOpenID ${f.mint(outsider)}`)).status,
                    403,
                );
        assert.equal(f.hs.seen.length, 140);
        assert.equal((await f.exchange()).status, 200);
        assert.equal((await create(f, `MatrixOpenID ${f.mint("@owner:test")}`)).status, 200);
        assert.equal(f.store.all().length, 1);
    } finally {
        await f.close();
    }
});

void test("a service session sent as an OpenID token is refused without asking the homeserver", async () => {
    const f = await openIdFixture();
    try {
        const { session } = await f.exchange();
        const asked = f.hs.seen.length;
        assert.equal((await create(f, `MatrixOpenID ${session}`)).status, 401);
        assert.equal((await call(f.socketPath, "POST", "/clawdia/session", `MatrixOpenID ${session}`)).status, 401);
        assert.equal(f.hs.seen.length, asked, "a session never reaches the homeserver");
        assert.equal(f.store.all().length, 0);
    } finally {
        await f.close();
    }
});

void test("of requests racing with one OpenID token, the losers use none of the person's limits", async () => {
    const f = await openIdFixture();
    try {
        f.hs.delay(100);
        const raced = f.mint("@owner:test");
        const creations = await Promise.all(Array.from({ length: 8 }, () => create(f, `MatrixOpenID ${raced}`)));
        assert.deepEqual(creations.map((answer) => answer.status).sort(), [200, 401, 401, 401, 401, 401, 401, 401]);
        assert.equal(f.store.all().length, 1);
        const exchanged = f.mint("@owner:test");
        const exchanges = await Promise.all(
            Array.from({ length: 12 }, () =>
                call(f.socketPath, "POST", "/clawdia/session", `MatrixOpenID ${exchanged}`),
            ),
        );
        assert.deepEqual(exchanges.map((answer) => answer.status).sort(), [200, ...Array<number>(11).fill(401)]);
        f.hs.delay(0);
        // Only the winners took from the limits: four creations and nine exchanges remain.
        for (let i = 0; i < 4; i++)
            assert.equal((await create(f, `MatrixOpenID ${f.mint("@owner:test")}`)).status, 200, `creation ${i}`);
        for (let i = 0; i < 9; i++) assert.equal((await f.exchange()).status, 200, `exchange ${i}`);
        assert.equal((await f.exchange()).status, 429);
    } finally {
        await f.close();
    }
});

void test("only creations that insert an agent use the creation limit; the token stays single-use", async () => {
    const f = await openIdFixture();
    try {
        const openId = () => `MatrixOpenID ${f.mint("@owner:test")}`;
        const key = randomUUID();
        for (let i = 0; i < 6; i++) assert.equal((await create(f, openId(), key)).status, 200, `repeat ${i}`);
        assert.equal(f.store.all().length, 1);
        for (let i = 0; i < 6; i++)
            assert.equal(
                (await call(f.socketPath, "POST", "/clawdia/agents", openId(), { name: " " })).status,
                400,
                `invalid ${i}`,
            );
        assert.equal((await create(f, openId(), key, "Outro nome")).status, 409, "a conflict creates nothing");
        // A token that created nothing is spent all the same.
        const used = f.mint("@owner:test");
        assert.equal((await call(f.socketPath, "POST", "/clawdia/agents", `MatrixOpenID ${used}`, {})).status, 400);
        assert.equal((await create(f, `MatrixOpenID ${used}`)).status, 401);
        // Creations are still limited: one was used above, four remain.
        for (let i = 0; i < 4; i++) assert.equal((await create(f, openId())).status, 200, `creation ${i}`);
        const kept = f.mint("@owner:test");
        const limited = await create(f, `MatrixOpenID ${kept}`);
        assert.equal(limited.status, 429);
        assert.equal(limited.headers["retry-after"], "600");
        f.advance(600_000);
        assert.equal(
            (await create(f, `MatrixOpenID ${kept}`)).status,
            200,
            "a limited request does not spend its token",
        );
        assert.equal(f.store.all().length, 6);
    } finally {
        await f.close();
    }
});

void test("one person spending OpenID tokens on requests that create nothing locks out only themselves", async () => {
    const f = await openIdFixture();
    try {
        // Review 2, A2-1: creations with an invalid body give their limit back but spend their token. Before the record
        // of spent tokens had a share per person, 4096 of them filled it for everyone (429 to every person, 65 min).
        let locked: Answer | undefined;
        let spentByOwner = 0;
        for (let i = 0; i <= 4096 && !locked; i++) {
            const answer = await call(
                f.socketPath,
                "POST",
                "/clawdia/agents",
                `MatrixOpenID ${f.mint("@owner:test")}`,
                {
                    name: " ",
                },
            );
            if (answer.status === 429) locked = answer;
            else {
                assert.equal(answer.status, 400, `invalid ${i}`);
                spentByOwner++;
            }
        }
        assert.ok(locked, "the person's share of spent tokens has an end");
        assert.ok(spentByOwner >= 256, `a share of ${spentByOwner} tokens is far above legitimate use`);
        assert.equal(f.store.all().length, 0);
        // Every other person still creates and exchanges.
        assert.equal((await create(f, `MatrixOpenID ${f.mint("@second:test")}`)).status, 200, "creation of @second");
        assert.equal((await f.exchange("@second:test")).status, 200, "exchange of @second");
        // The person who filled their share waits, for creation and exchange alike, until their oldest token expires.
        const owner = await create(f, `MatrixOpenID ${f.mint("@owner:test")}`);
        assert.equal(owner.status, 429);
        assert.equal(owner.headers["retry-after"], locked.headers["retry-after"]);
        assert.ok(Number(locked.headers["retry-after"]) > 3000, `Retry-After ${locked.headers["retry-after"]}`);
        assert.equal((await f.exchange()).status, 429);
        // A token refused for a full share is not recorded: it is accepted once the share has room, and only once.
        const kept = f.mint("@owner:test", 2 * 3_600_000);
        assert.equal((await call(f.socketPath, "POST", "/clawdia/session", `MatrixOpenID ${kept}`)).status, 429);
        f.advance(65 * 60_000);
        assert.equal((await create(f, `MatrixOpenID ${f.mint("@owner:test")}`)).status, 200);
        assert.equal((await f.exchange()).status, 200);
        assert.equal((await call(f.socketPath, "POST", "/clawdia/session", `MatrixOpenID ${kept}`)).status, 200);
        assert.equal((await call(f.socketPath, "POST", "/clawdia/session", `MatrixOpenID ${kept}`)).status, 401);
    } finally {
        await f.close();
    }
});

void test("repeating a creation that already inserted its agent never uses the creation limit", async () => {
    const f = await openIdFixture();
    try {
        const openId = () => `MatrixOpenID ${f.mint("@owner:test")}`;
        const keys = Array.from({ length: 5 }, () => randomUUID());
        for (const key of keys) assert.equal((await create(f, openId(), key)).status, 200);
        assert.equal((await create(f, openId())).status, 429, "the limit is spent");
        // Review 2, A2-2: the repetition of the last creation, in sequence, was answered 429 with Retry-After 600.
        for (const key of keys) {
            const repeated = await create(f, openId(), key);
            assert.equal(repeated.status, 200, `repeat ${key}`);
        }
        const again = f.mint("@owner:test");
        assert.equal((await create(f, `MatrixOpenID ${again}`, keys[4])).status, 200);
        assert.equal((await create(f, `MatrixOpenID ${again}`, keys[4])).status, 401, "the token is still single-use");
        assert.equal((await create(f, openId(), keys[4], "Outro nome")).status, 409, "a conflict is not a repetition");
        assert.equal(f.store.all().length, 5);
        const limited = await create(f, openId());
        assert.equal(limited.status, 429);
        assert.equal(limited.headers["retry-after"], "600", "repetitions neither took nor gave back any creation");
        f.advance(600_000);
        assert.equal((await create(f, openId())).status, 200);
        assert.equal((await create(f, openId())).status, 429);
    } finally {
        await f.close();
    }
});

void test("a session can always be ended, even with the person's read limit spent", async () => {
    const f = await openIdFixture();
    try {
        const { session } = await f.exchange();
        const read = () => call(f.socketPath, "GET", "/clawdia/session", `Bearer ${session}`);
        for (let i = 0; i < 60; i++) assert.equal((await read()).status, 200);
        assert.equal((await read()).status, 429);
        const ended = await call(f.socketPath, "DELETE", "/clawdia/session", `Bearer ${session}`);
        assert.equal(ended.status, 204);
        f.advance(1_000);
        assert.equal((await read()).status, 401, "the session ended");
    } finally {
        await f.close();
    }
});

void test("an oversized userinfo answer is unavailability, logged as a code", async () => {
    const f = await openIdFixture();
    try {
        f.hs.bloat();
        const answer = await create(f, `MatrixOpenID ${f.mint("@owner:test")}`);
        assert.equal(answer.status, 503);
        assert.deepEqual(JSON.parse(answer.text), { error: "identity_unavailable" });
        assert.deepEqual(f.logs, ["Agent API identity check failed openid_answer_too_large"]);
        assert.equal(f.store.all().length, 0);
    } finally {
        await f.close();
    }
});

void test("the session-token line counts authenticated attempts, including those that create nothing", async () => {
    const f = await openIdFixture();
    try {
        assert.equal(
            (await call(f.socketPath, "POST", "/clawdia/agents", "Bearer legacy-session-of-owner", {})).status,
            400,
        );
        assert.equal((await create(f, "Bearer legacy-session-of-owner")).status, 200);
        assert.equal((await create(f, "Bearer unknown")).status, 401);
        assert.deepEqual(f.logs, Array<string>(2).fill("Agent API creation authenticated by a Matrix session token"));
    } finally {
        await f.close();
    }
});

void test("creating and exchanging leave the schema stable: the previous image still inserts agents by position", async () => {
    const f = await openIdFixture();
    try {
        const schema = (): unknown =>
            f.store.database.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
        const before = schema();
        assert.equal((await create(f, `MatrixOpenID ${f.mint("@owner:test")}`)).status, 200);
        assert.equal((await f.exchange()).status, 200);
        assert.equal((await create(f, "Bearer legacy-session-of-owner")).status, 200);
        assert.deepEqual(schema(), before);
        const columns = f.store.database.prepare("SELECT name FROM pragma_table_info('agents')").all();
        assert.deepEqual(
            columns.map((column) => column.name),
            ["id", "owner", "request_key", "name", "description", "status", "password", "bot_token", "room_id"],
        );
        // The statement of the :10 image (store.ts:273 at 4cc627d8c7).
        f.store.database
            .prepare("INSERT INTO agents VALUES (?, ?, ?, ?, ?, 'preparing', ?, NULL, NULL)")
            .run(randomUUID(), "@owner:test", randomUUID(), "Older image", "", randomUUID());
        assert.equal(f.store.all().length, 3);
    } finally {
        await f.close();
    }
});

const PROOF_ORIGIN = "https://agents.test";
const proofHash = (text: string): string => createHash("sha256").update(text).digest("base64url");

function sessionHeader(person: Person, token: string, device = "DEVICE"): string {
    const challenge = proofHash(token);
    const text = [
        "chat.agentes.session_proof.v1",
        PROOF_ORIGIN,
        challenge,
        "POST",
        "/clawdia/session",
        proofHash(""),
        person.userId,
        device,
        "",
    ].join("\n");
    return `v1.${challenge}.${signText(text, person.devices.get(device)!)}.${device}`;
}

void test("proof mode and HTTPS origin are validated even before OpenID is enabled", () => {
    assert.deepEqual(readSessionProof({}), { mode: "off" });
    assert.deepEqual(
        readSessionProof({ ELEMENT_AGENTS_SESSION_PROOF: "accept", ELEMENT_AGENTS_PUBLIC_ORIGIN: PROOF_ORIGIN }),
        { mode: "accept", origin: PROOF_ORIGIN },
    );
    for (const value of ["", "true", "off ", "observe"])
        assert.throws(() => readSessionProof({ ELEMENT_AGENTS_SESSION_PROOF: value }), /session_proof_mode_invalid/);
    for (const value of [
        undefined,
        "http://agents.test",
        "https://agents.test/",
        "https://agents.test?x",
        "https://u@agents.test",
    ])
        assert.throws(
            () =>
                readSessionProof({
                    ELEMENT_AGENTS_SESSION_PROOF: "require",
                    ELEMENT_AGENTS_PUBLIC_ORIGIN: value,
                }),
            /session_proof_origin_invalid/,
        );
});

function assertSessionIssued(
    response: Answer,
    calls: readonly { result?: ReturnType<ServiceSessions["issue"]> }[],
): ReturnType<ServiceSessions["issue"]> {
    const { session: token } = JSON.parse(response.text) as { session?: unknown };
    assert.ok(typeof token === "string" && token.length > 0, "a successful POST must return a session token");
    assert.equal(calls.length, 1, "a successful POST must issue one session for this request");
    const issued = calls[0].result;
    assert.ok(issued);
    assert.ok(issued.token === token, "the POST must return the token issued for this request");
    return issued;
}

for (const mode of ["off", "accept", "require"] as const) {
    void test(`session proof mode table: ${mode}`, async (t) => {
        const issue = t.mock.method(ServiceSessions.prototype, "issue");
        const f = await openIdFixture({ sessionProof: mode === "off" ? { mode } : { mode, origin: PROOF_ORIGIN } });
        try {
            const person = new Person("@owner:test");
            const wrong = new Person("@second:test");
            const keySet = person.answer({
                DEVICE: person.device("DEVICE"),
                ODD: person.device("ODD", { crossSigned: false }),
            });
            wrong.device("DEVICE");
            const agent = f.store.create(person.userId, randomUUID(), "agent", "");
            f.store.token(agent.id, "test-only-bot-secret");
            let queries = 0;
            let keys: [number, unknown] = [200, keySet];
            f.hs.setKeys(() => {
                queries++;
                return keys;
            });
            const post = async (token: string, proof?: string, body?: unknown) => {
                const before = issue.mock.callCount();
                const response = await call(
                    f.socketPath,
                    "POST",
                    "/clawdia/session",
                    `MatrixOpenID ${token}`,
                    body,
                    undefined,
                    proof === undefined ? {} : { "X-Element-Agents-Proof": proof },
                );
                const issued =
                    response.status === 200 ? assertSessionIssued(response, issue.mock.calls.slice(before)) : undefined;
                return { ...response, issued };
            };
            const live: string[] = [];
            const device =
                mode === "off"
                    ? undefined
                    : {
                          deviceId: "DEVICE",
                          deviceKey: person.devices.get("DEVICE")!.publicKey,
                      };
            const check = (
                result: Awaited<ReturnType<typeof post>>,
                status: number,
                code?: string,
                bound?: BoundDevice,
            ): void => {
                assert.equal(result.status, status, result.text);
                if (code) assert.equal(JSON.parse(result.text).error, code);
                if (status !== 200) return;
                const { issued } = result;
                assert.ok(issued);
                assert.deepEqual(issued.session, {
                    userId: person.userId,
                    expiresAt: 1_700_000_000_000 + 900_000,
                    ...(bound ? { device: bound } : {}),
                });
                live.push(issued.token);
            };
            const logged = (message: string, offset: number): void => {
                assert.deepEqual(f.logs.slice(offset), mode === "accept" ? [`Agent API session proof ${message}`] : []);
            };
            const valid = (token: string): string => sessionHeader(person, token);
            const token = f.mint(person.userId);
            check(await post(token, valid(token), {}), 400, "invalid_request");
            assert.equal(f.hs.seen.length, 0, "body is checked before token lookup");
            check(await post(token, valid(token)), 200, undefined, device);
            check(await post(token, valid(token)), 401, "unauthorized");

            for (const [header, code, reason] of [
                [undefined, "client_outdated", "no_proof"],
                ["broken", "proof_invalid", "malformed_header"],
            ] as const) {
                const token = f.mint(person.userId);
                const calls: number = f.hs.seen.length;
                const logOffset = f.logs.length;
                check(await post(token, header), mode === "require" ? 400 : 200, mode === "require" ? code : undefined);
                if (mode === "require") {
                    assert.equal(f.hs.seen.length, calls);
                    check(await post(token, valid(token)), 200, undefined, device);
                } else logged(reason, logOffset);
            }
            check(await post("invalid-test-token", valid("invalid-test-token")), 401, "unauthorized");
            const excluded = f.mint("@excluded:test");
            check(await post(excluded, valid(excluded)), 403, "forbidden");
            check(await post(excluded, valid(excluded)), 403, "forbidden");

            const failures = [
                {
                    header: (token: string) => sessionHeader(wrong, token),
                    status: 403,
                    code: "proof_invalid",
                    reason: "signature",
                },
                {
                    header: (token: string) => sessionHeader(person, token, "ODD"),
                    status: 403,
                    code: "device_not_verified",
                    reason: "device_not_cross_signed",
                },
                {
                    header: valid,
                    status: 503,
                    code: "proof_unavailable",
                    reason: "keys_http_error",
                    answer: [503, {}] as [number, unknown],
                },
                {
                    header: valid,
                    status: 503,
                    code: "proof_unavailable",
                    reason: "keys_person_missing",
                    answer: [200, { device_keys: {} }] as [number, unknown],
                },
            ];
            for (const scenario of failures) {
                keys = scenario.answer ?? [200, keySet];
                const token = f.mint(person.userId);
                const logOffset = f.logs.length;
                const result = await post(token, scenario.header(token));
                check(
                    result,
                    mode === "require" ? scenario.status : 200,
                    mode === "require" ? scenario.code : undefined,
                );
                if (mode === "require" && scenario.status === 503) assert.ok(result.headers["retry-after"]);
                if (mode !== "require") logged(`${scenario.code} ${scenario.reason}`, logOffset);
                check(await post(token, valid(token)), 401, "unauthorized");
            }
            keys = [200, keySet];
            // 3 exchanges succeeded before the failure cases; only off/accept spent four extra places.
            for (let i = mode === "require" ? 3 : 7; i < 10; i++) {
                const token = f.mint(person.userId);
                const response = await post(token, valid(token));
                check(response, 200, undefined, device);
            }
            const limited = f.mint(person.userId);
            check(await post(limited, valid(limited)), 429, "rate_limited");
            if (mode === "require") {
                const bad = f.mint(person.userId);
                check(await post(bad, sessionHeader(wrong, bad)), 403, "proof_invalid");
                assert.equal((await call(f.socketPath, "GET", "/clawdia/session", `Bearer ${live[1]}`)).status, 401);
                for (const session of live.slice(-8))
                    assert.equal(
                        (await call(f.socketPath, "GET", "/clawdia/session", `Bearer ${session}`)).status,
                        200,
                    );
            }
            f.advance(60_000);
            check(await post(limited, valid(limited)), 401, "unauthorized");
            assert.equal(queries === 0, mode === "off");
            assert.equal(
                f.logs.some((line) => line.includes("keys_person_missing")),
                mode !== "off",
            );
        } finally {
            await f.close();
        }
    });
}

void test("the per-owner spent budget precedes key lookup in accept and require", async () => {
    for (const mode of ["accept", "require"] as const) {
        const f = await openIdFixture({ sessionProof: { mode, origin: PROOF_ORIGIN } });
        try {
            const person = new Person("@owner:test");
            const keys = person.answer({ DEVICE: person.device("DEVICE") });
            const bot = f.store.create(person.userId, randomUUID(), "bot", "");
            f.store.token(bot.id, "test-only-bot-secret");
            let lookups = 0;
            f.hs.setKeys(() => {
                lookups++;
                return [200, keys];
            });
            for (let i = 0; i < 512; i++) {
                const response = await call(
                    f.socketPath,
                    "POST",
                    "/clawdia/agents",
                    `MatrixOpenID ${f.mint(person.userId)}`,
                    { name: " " },
                );
                assert.equal(response.status, 400);
            }
            const token = f.mint(person.userId, 2 * 3_600_000);
            const exchange = () =>
                call(f.socketPath, "POST", "/clawdia/session", `MatrixOpenID ${token}`, undefined, undefined, {
                    "X-Element-Agents-Proof": sessionHeader(person, token),
                });
            assert.equal((await exchange()).status, 429);
            assert.equal(lookups, 0);
            f.advance(65 * 60_000);
            assert.equal((await exchange()).status, 200);
            assert.equal(lookups, 1);
        } finally {
            await f.close();
        }
    }
});

void test("key credential rotation tolerates a 401 and treats store failures as unavailability", async () => {
    const f = await openIdFixture({ sessionProof: { mode: "require", origin: PROOF_ORIGIN } });
    try {
        const person = new Person("@owner:test");
        const valid = person.answer({ DEVICE: person.device("DEVICE") });
        const callWithProof = (token: string) =>
            call(f.socketPath, "POST", "/clawdia/session", `MatrixOpenID ${token}`, undefined, undefined, {
                "X-Element-Agents-Proof": sessionHeader(person, token),
            });
        const a = f.store.create(person.userId, randomUUID(), "A", "");
        const b = f.store.create(person.userId, randomUUID(), "B", "");
        const first = f.mint(person.userId);
        assert.equal((await callWithProof(first)).status, 503, "no bot token");
        f.store.token(a.id, "a-test-only");
        f.store.token(b.id, "b-test-only");
        f.store.status(b.id, "failed");
        let queries = 0;
        f.hs.setKeys((authorization) => {
            queries++;
            return authorization === "Bearer a-test-only" ? [401, {}] : [200, valid];
        });
        assert.equal((await callWithProof(f.mint(person.userId))).status, 200);
        assert.equal(queries, 2);
        assert.equal((await callWithProof(f.mint(person.userId))).status, 200);
        assert.equal(queries, 3, "starts with the next bot");
        f.store.botTokens = () => {
            throw new Error("synthetic database error");
        };
        assert.equal((await callWithProof(f.mint(person.userId))).status, 503);
        assert.equal((await call(f.socketPath, "GET", "/health")).status, 200);
    } finally {
        await f.close();
    }
});

void test("central reads require the owner's short session and project only their fields", async () => {
    const f = await openIdFixture({
        central: {
            provider: "anthropic",
            model: "configured",
            tiers: { simple: "small" },
            authMode: "proxy",
            accountLabel: "lab",
        },
    });
    try {
        const owned = f.store.create("@owner:test", randomUUID(), "Own", "Description");
        const other = f.store.create("@second:test", randomUUID(), "Other", "");
        const historic = randomUUID();
        f.store.database
            .prepare("INSERT INTO agents VALUES (?, ?, ?, ?, ?, 'preparing', ?, NULL, NULL)")
            .run(historic, "@owner:test", randomUUID(), "Legacy", "", "password");
        const finish = (owner: string, task: string, needsOwner: boolean): string => {
            const id = randomUUID();
            f.store.claimDelegation({
                agentId: owner,
                id,
                requestEventId: id,
                taskId: id,
                factoryId: "test",
                factoryHash: "test",
                role: "worker",
                station: "station",
                modelTier: "simple",
                argsSha256: "test",
                argumentsJson: task,
                needsOwner,
                preview: "internal preview",
                inputsChars: 0,
                evidenceChars: 0,
                maxChildrenPerRequest: 5,
                maxParallelChildren: 5,
            });
            if (!needsOwner) assert.equal(f.store.finishDelegation(owner, id, "done"), true);
            return id;
        };
        const child = finish(owned.id, '{"scope":"private to owner"}', true);
        const completed = finish(owned.id, "{}", false);
        finish(other.id, '{"scope":"other owner only"}', false);
        const usage = f.store.database.prepare(`
            INSERT INTO usage_calls (receipt,conversation,scope,day,provider,model,kind)
            VALUES (?,?,?,?,'anthropic',?,?)
        `);
        const ownerDm = createHash("sha256")
            .update(JSON.stringify(["dm", owned.id]))
            .digest("hex");
        const otherDm = createHash("sha256")
            .update(JSON.stringify(["dm", other.id]))
            .digest("hex");
        for (const [conversation, scope, day, model, kind] of [
            [ownerDm, "dm", "2026-12-05", "observed", "model"],
            [ownerDm, "dm", "2026-12-05", "observed", "model"],
            [ownerDm, "dm", "2026-12-03", "observed", "model"],
            [ownerDm, "dm", "2026-12-05", "tool-only", "tool"],
            [otherDm, "dm", "2026-12-05", "other-owner", "model"],
            [ownerDm, "room", "2026-12-05", "other-scope", "model"],
        ])
            usage.run(randomUUID(), conversation, scope, day, model, kind);
        const { session } = await f.exchange();
        const read = (url: string) => call(f.socketPath, "GET", url, `Bearer ${session}`);
        assert.equal(
            (await call(f.socketPath, "GET", "/clawdia/agents", "Bearer legacy-session-of-owner")).status,
            401,
        );
        assert.equal(
            (await call(f.socketPath, "GET", "/clawdia/workspace", `MatrixOpenID ${f.mint("@owner:test")}`)).status,
            401,
        );
        assert.deepEqual(JSON.parse((await read("/clawdia/workspace")).text), { userId: "@owner:test" });
        const list = JSON.parse((await read("/clawdia/agents")).text).agents;
        assert.deepEqual(
            list.map((a: { id: string }) => a.id),
            [historic, owned.id],
        );
        assert.deepEqual(Object.keys(list[0]).sort(), [
            "activeDelegations",
            "createdBy",
            "factory",
            "id",
            "model",
            "name",
            "owner",
            "status",
        ]);
        for (const suffix of ["", "/delegations"]) {
            const unknown = await read(`/clawdia/agents/${randomUUID()}${suffix}`);
            const hidden = await read(`/clawdia/agents/${other.id}${suffix}`);
            assert.equal(hidden.status, 404);
            assert.equal(hidden.text, unknown.text);
        }
        const detail = JSON.parse((await read(`/clawdia/agents/${owned.id}`)).text);
        assert.deepEqual(Object.keys(detail).sort(), [
            "createdAt",
            "createdBy",
            "description",
            "factory",
            "id",
            "model",
            "name",
            "owner",
            "status",
        ]);
        assert.equal(detail.createdBy, "@owner:test");
        assert.equal(detail.model.tiers.simple, "small");
        assert.equal(detail.model.tiers.hard, "configured");
        assert.equal(detail.model.accountLabel, "lab");
        assert.equal(list[1].owner, "@owner:test");
        assert.deepEqual(detail.model.used, [
            { day: "2026-12-05", provider: "anthropic", model: "observed" },
            { day: "2026-12-03", provider: "anthropic", model: "observed" },
        ]);
        assert.equal(JSON.parse((await read(`/clawdia/agents/${historic}`)).text).createdAt, null);
        assert.equal(list[1].activeDelegations, 1);
        const answer = await read(`/clawdia/agents/${owned.id}/delegations`);
        assert.doesNotMatch(answer.text, /other owner|internal preview/);
        const workers = JSON.parse(answer.text).delegations;
        assert.deepEqual(
            workers.map((work: { id: string }) => work.id),
            [completed, child],
        );
        assert.deepEqual(Object.keys(workers[0]).sort(), [
            "createdAt",
            "finishedAt",
            "id",
            "preview",
            "role",
            "state",
            "station",
            "task",
            "tier",
            "waitingForApproval",
        ]);
        assert.equal(workers[1].task, '{"scope":"private to owner"}');
        assert.equal(workers[1].preview, "");
        assert.equal(workers[1].waitingForApproval, true);
        assert.equal(workers[1].finishedAt, null);
        assert.ok(workers[0].finishedAt >= workers[0].createdAt);
        for (let i = 0; i < 51; i++) assert.equal((await read("/clawdia/workspace")).status, 200);
        assert.equal((await read("/clawdia/workspace")).status, 429, "all read routes share the same budget");
    } finally {
        await f.close();
    }
});

void test("the central flag is off by default and accepts only 0 or 1", () => {
    assert.equal(agentEnvironment({}).central, false);
    assert.equal(agentEnvironment({ ELEMENT_AGENTS_CENTRAL: "0" }).central, false);
    assert.equal(agentEnvironment({ ELEMENT_AGENTS_CENTRAL: "1" }).central, true);
    for (const value of ["", "on", "true", " 1", "2"])
        assert.throws(() => agentEnvironment({ ELEMENT_AGENTS_CENTRAL: value }), /central_flag_invalid/);
});

void test("with central disabled the four reads are indistinguishable from a missing route", async () => {
    const f = await openIdFixture();
    try {
        const createAgent = await create(f, `MatrixOpenID ${f.mint("@owner:test")}`);
        assert.equal(createAgent.status, 200);
        const id = JSON.parse(createAgent.text).id as string;
        const { status, session } = await f.exchange();
        assert.equal(status, 200);
        const bearer = `Bearer ${session}`;
        const missing = await call(f.socketPath, "GET", "/no-such-route");
        assert.equal(missing.status, 404);
        for (const route of [
            "/clawdia/workspace",
            "/clawdia/agents",
            `/clawdia/agents/${id}`,
            `/clawdia/agents/${id}/delegations`,
        ]) {
            for (const auth of [undefined, bearer]) {
                const result = await call(f.socketPath, "GET", route, auth);
                assert.equal(result.status, missing.status);
                assert.deepEqual(result.headers, { ...missing.headers, date: result.headers.date });
                assert.equal(result.text, missing.text);
            }
        }
        assert.equal((await call(f.socketPath, "GET", "/clawdia/session", bearer)).status, 200);
        assert.equal((await call(f.socketPath, "DELETE", "/clawdia/session", bearer)).status, 204);
    } finally {
        await f.close();
    }
});

void test("the public account label is optional, single-line and limited to 80 characters", () => {
    assert.equal(agentEnvironment({}).accountLabel, null);
    const label = "📘".repeat(80);
    assert.equal(agentEnvironment({ ELEMENT_AGENTS_ACCOUNT_LABEL: label }).accountLabel, label);
    for (const value of ["a".repeat(81), ...["\n", "\r", "\u0085", "\u2028", "\u2029"].map((line) => `one${line}two`)])
        assert.throws(() => agentEnvironment({ ELEMENT_AGENTS_ACCOUNT_LABEL: value }), /account_label_invalid/);
});

void test("key lookup moves to another credential only on 401 and tries at most three", async (t) => {
    const f = await openIdFixture({ sessionProof: { mode: "require", origin: PROOF_ORIGIN } });
    try {
        const person = new Person("@owner:test");
        person.device("DEVICE");
        const post = () => {
            const token = f.mint(person.userId);
            return call(f.socketPath, "POST", "/clawdia/session", `MatrixOpenID ${token}`, undefined, undefined, {
                "X-Element-Agents-Proof": sessionHeader(person, token),
            });
        };
        for (const name of ["a", "b", "c", "d"]) {
            const bot = f.store.create(person.userId, name, name, "");
            f.store.token(bot.id, `test-${name}`);
        }
        const credentials: (string | undefined)[] = [];
        type KeyReply = [number, unknown] | "disconnect" | "hold";
        let result: KeyReply = [401, {}];
        let elapsed = 0;
        t.mock.method(performance, "now", () => elapsed++);
        const timeout = AbortSignal.timeout;
        const deadlines = t.mock.method(AbortSignal, "timeout", (ms: number) =>
            timeout(result === "hold" ? Math.min(ms, 500) : ms),
        );
        f.hs.setKeys((authorization) => {
            credentials.push(authorization);
            return result;
        });
        assert.equal((await post()).status, 503);
        assert.deepEqual(credentials.splice(0), ["Bearer test-a", "Bearer test-b", "Bearer test-c"]);
        const budgets = deadlines.mock.calls.slice(1).map((entry) => entry.arguments[0]);
        assert.equal(budgets.length, 3);
        assert.ok(budgets[0] <= 10_000 && budgets[2] < budgets[0], "each retry inherits the remaining deadline");
        const failures: [KeyReply, string][] = [
            [[502, {}], "b"],
            ["disconnect", "c"],
            ["hold", "d"],
        ];
        for (const [failure, expected] of failures) {
            result = failure;
            const refusal = await post();
            assert.equal(refusal.status, 503);
            assert.deepEqual(JSON.parse(refusal.text), { error: "proof_unavailable" });
            assert.deepEqual(credentials.splice(0), [`Bearer test-${expected}`]);
        }
    } finally {
        await f.close();
    }
});

void test("accept logs unavailable credentials and issues an unbound session", async (t) => {
    const issue = t.mock.method(ServiceSessions.prototype, "issue");
    const f = await openIdFixture({ sessionProof: { mode: "accept", origin: PROOF_ORIGIN } });
    try {
        const person = new Person("@owner:test");
        person.device("DEVICE");
        const post = () => {
            const token = f.mint(person.userId);
            return call(f.socketPath, "POST", "/clawdia/session", `MatrixOpenID ${token}`, undefined, undefined, {
                "X-Element-Agents-Proof": sessionHeader(person, token),
            });
        };
        const expectFallback = async (reason: string): Promise<void> => {
            const offset = f.logs.length;
            const before = issue.mock.callCount();
            const response = await post();
            assert.equal(response.status, 200);
            const issued = assertSessionIssued(response, issue.mock.calls.slice(before));
            assert.equal(issued.session.device, undefined);
            assert.deepEqual(f.logs.slice(offset), [`Agent API session proof proof_unavailable ${reason}`]);
        };
        await expectFallback("keys_no_credential");
        const bot = f.store.create(person.userId, "bot", "Test", "");
        f.store.token(bot.id, "test-only-bot-secret");
        f.hs.setKeys(() => "disconnect");
        await expectFallback("keys_unreachable");
        t.mock.method(f.store, "botTokens", () => {
            throw new Error("synthetic store error");
        });
        await expectFallback("keys_store_unavailable");
    } finally {
        await f.close();
    }
});
