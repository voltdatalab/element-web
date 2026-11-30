/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { test } from "node:test";
import MatrixBotSdk from "matrix-bot-sdk";
import { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { main } from "./server.ts";

void test("three absent direct maps do not retry or prevent SDK sync", async (t) => {
    // Install the service logger without opening any service resources.
    process.env.MATRIX_SERVER_NAME = "";
    await assert.rejects(main(), /service_not_configured/);
    const logs = t.mock.method(console, "error", () => {});
    const original = MatrixBotSdk.getRequestFn();
    t.after(() => MatrixBotSdk.setRequestFn(original));
    const calls: string[] = [];
    const routes: Record<string, object> = {
        "whoami": { user_id: "@private:test" },
        "m.direct": { errcode: "M_NOT_FOUND", error: "private response" },
        "joined_rooms": { joined_rooms: [] },
        "sync": { next_batch: "private" },
    };
    MatrixBotSdk.setRequestFn(({ uri }: { uri: string }, callback: (err: null, res: object, body: object) => void) => {
        const route = new URL(uri).pathname.split("/").at(-1)!;
        assert.ok(Object.hasOwn(routes, route));
        calls.push(route);
        callback(null, { statusCode: route === "m.direct" ? 404 : 200, body: routes[route] }, routes[route]);
    });
    for (let i = 0; i < 3; i++) {
        const client = new AgentMatrixClient("https://private.invalid", "private-token");
        const synced = new Promise<void>((resolve) => {
            client.afterSync = () => {
                client.stop();
                resolve();
            };
        });
        await client.start();
        await synced;
    }
    assert.deepEqual(calls, Array.from({ length: 3 }, () => ["whoami", "m.direct", "joined_rooms", "sync"]).flat());
    assert.deepEqual(
        logs.mock.calls.map((call) => call.arguments),
        Array.from({ length: 3 }, () => ["Matrix client operation failed", "direct_map", "M_NOT_FOUND"]),
    );
    MatrixBotSdk.LogService.error("private-module", "private", { errcode: "private" });
    assert.deepEqual(logs.mock.calls.at(-1)?.arguments, ["Matrix client operation failed", "sdk", "unknown"]);
});

void test("overlapping Matrix requests keep their labels across interleaved callbacks", async (t) => {
    process.env.MATRIX_SERVER_NAME = "";
    await assert.rejects(main(), /service_not_configured/);
    const logs = t.mock.method(console, "error", () => {});
    const original = MatrixBotSdk.getRequestFn();
    t.after(() => MatrixBotSdk.setRequestFn(original));
    const pending: (() => void)[] = [];
    MatrixBotSdk.setRequestFn((_request: unknown, callback: (err: null, res: object, body: object) => void) => {
        const body = { errcode: "M_FORBIDDEN" };
        const gate = Promise.withResolvers<void>();
        pending.push(gate.resolve);
        void gate.promise.then(() => callback(null, { statusCode: 403, body }, body));
    });
    const client = new AgentMatrixClient("https://private.invalid", "fixture");
    const routes = ["whoami", "joined_rooms", "sync"];
    const requests = routes.map((route) =>
        assert.rejects(client.doRequest("GET", `/_matrix/client/v3/${route === "whoami" ? "account/" : ""}${route}`)),
    );
    assert.equal(pending.length, routes.length);
    for (const index of [1, 0, 2]) {
        pending[index]();
        await requests[index];
    }
    assert.deepEqual(
        logs.mock.calls.map((call) => call.arguments),
        ["joined_rooms", "whoami", "sync"].map((label) => ["Matrix client operation failed", label, "M_FORBIDDEN"]),
    );
});
