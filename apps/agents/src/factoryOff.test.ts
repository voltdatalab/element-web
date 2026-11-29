/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentManager } from "./matrix.ts";
import type { AgentMatrixClient } from "./AgentMatrixClient.ts";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";
import { PiConversation } from "./pi.ts";
import { AgentStore } from "./store.ts";
import { usageCounts } from "./conversationUsage.ts";

// The same test file is executed against f2519417db and the candidate, not against a model of :5.
void test("f2519417db :5 OFF: DM dispatch, machine tool, reply, counters and approval command", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "off-flow-"));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const a = store.create("@owner:test", "key", "Agent", "");
    store.token(a.id, "fixture");
    store.room(a.id, "!dm:test");
    store.confirmMachine(a.id);
    const agent = store.get(a.id)!;
    const self = `@clawdia_${a.id.replaceAll("-", "")}:test`;
    const faux = fauxProvider();
    const outputs: string[] = [];
    let tools = 0;
    faux.setResponses([
        fauxAssistantMessage(fauxToolCall("restart_machine", {}), { stopReason: "toolUse" }),
        fauxAssistantMessage("resposta"),
    ]);
    const open = PiConversation.open.bind(PiConversation);
    t.mock.method(PiConversation, "open", (...args: Parameters<typeof PiConversation.open>) => {
        args[6] = () => {
            const models = createModels();
            models.setProvider(faux.provider);
            return { models, provider: "faux" };
        };
        return open(...args);
    });
    const client = Object.assign(new EventEmitter(), {
        start: async () => {},
        stop: () => {},
        getJoinedRoomMembers: async () => [agent.owner, self],
        crypto: { encryptRoomEvent: async (_r: string, _t: string, body: unknown) => body },
        doRequest: async (_m: string, _p: string, _q: unknown, b: { body: string }) => {
            outputs.push(b.body);
            return {};
        },
    });
    class Manager extends AgentManager {
        protected override createClient(): AgentMatrixClient {
            return client as unknown as AgentMatrixClient;
        }
        protected override machine(): FirecrackerMachine {
            return {
                ensure: async () => {},
                request: async () => {
                    tools++;
                    return {};
                },
            } as unknown as FirecrackerMachine;
        }
    }
    const manager = new Manager(
        { stateDir: dir, model: "faux-1", homeserver: "https://invalid.test", serverName: "test", adminToken: "" },
        store,
    );
    try {
        const bot = await manager.recover(agent);
        await manager.drain(agent, bot);
        const emit = (id: string, body: string) => {
            const event = {
                type: "m.room.message",
                event_id: id,
                sender: agent.owner,
                content: { msgtype: "m.text", body },
            };
            client.emit("room.decrypted_event", agent.room_id, event);
            client.emit("room.message", agent.room_id, event);
        };
        emit("$command", "!clawdia aprovar aaaa0001");
        emit("$normal", "texto");
        await manager.drain(agent, bot);
        assert.equal(
            store.database.prepare("SELECT kind FROM room_controls WHERE event_id='$command'").get()?.kind,
            "help",
        );
        assert.equal(store.database.prepare("SELECT 1 FROM messages WHERE event_id='$command'").get(), undefined);
        assert.equal(
            store.database.prepare("SELECT delivered FROM messages WHERE event_id='$normal'").get()?.delivered,
            1,
        );
        assert.ok(outputs.includes("resposta"));
        assert.equal(tools, 1);
        assert.equal(faux.state.callCount, 2);
        const [row] = usageCounts(dir);
        assert.deepEqual(
            [row.scope, row.provider, row.model, row.model_calls, row.tool_calls, row.cost],
            ["dm", "faux", "faux-1", 2, 1, "unavailable"],
        );
    } finally {
        await manager.close();
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("f2519417db :5 OFF: model configuration gates listen; default and configured ports are unchanged", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "off-start-"));
    const stub =
        "import { Server } from 'node:http'; Server.prototype.listen=function(port,host){console.log('LISTEN',port,host);throw Error('offline_stop')};";
    try {
        for (const [key, port, expected] of [
            ["", "", ""],
            ["fixture", "", "8787"],
            ["fixture", "9191", "9191"],
        ]) {
            const run = spawnSync(
                process.execPath,
                [
                    "--import",
                    "data:text/javascript," + encodeURIComponent(stub),
                    path.join(import.meta.dirname, "server.ts"),
                ],
                {
                    encoding: "utf8",
                    env: {
                        PATH: process.env.PATH,
                        TMPDIR: tmpdir(),
                        HOME: dir,
                        ELEMENT_AGENTS_STATE_DIR: path.join(dir, "state" + expected),
                        ELEMENT_AGENTS_ALLOWED_USERS: "@owner:test",
                        ELEMENT_AGENTS_DELEGATION: "0",
                        ELEMENT_AGENTS_FACTORY_BINDINGS: "not-json",
                        MATRIX_ADMIN_TOKEN: "fixture",
                        MATRIX_SERVER_NAME: "test",
                        MATRIX_HOMESERVER: "https://invalid.test",
                        PI_MODEL: "synthetic",
                        OPENAI_API_KEY: key,
                        ...(port ? { PORT: port } : {}),
                    },
                },
            );
            assert.equal(run.status, 1);
            assert.equal(run.stdout.trim(), expected ? `LISTEN ${expected} 127.0.0.1` : "");
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
