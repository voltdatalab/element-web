/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, mkdirSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { ServiceCodexCredentials } from "./ServiceCodexCredentials.ts";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentManager } from "./matrix.ts";
import type { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { createInstallationModels, PiConversation } from "./pi.ts";
import { FactoryChildren } from "./FactoryChildren.ts";
import { DelegationCommands } from "./DelegationCommands.ts";
import { canonical } from "./delegation.ts";
import { AgentStore } from "./store.ts";
import { usageCounts } from "./conversationUsage.ts";
import { loadFactory } from "./FactoryManifest.ts";
import { recoveryCounts, downgradeTurns } from "./turnRecovery.ts";

void test("service dispatch binds child usage and orphan recovery to separate SQLite and Pi receipts", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "child-service-"));
    const db = path.join(dir, "agents.sqlite");
    let store = new AgentStore(db);
    const a = store.create("@owner:test", "key", "Agent", "");
    store.token(a.id, "fixture");
    store.room(a.id, "!dm:test");
    const agent = store.get(a.id)!;
    const factory = await loadFactory(path.join(import.meta.dirname, "factories"), "principal");
    const model = fauxProvider({ provider: "openai-codex", models: [{ id: "gpt-6.1-sol" }] });
    const open = PiConversation.open.bind(PiConversation);
    const access = path.join(dir, "fixture-access.json");
    writeFileSync(access, JSON.stringify({ access: "fixture-only", expires: Date.now() + 3_600_000 }), { mode: 0o600 });
    const resolver = t.mock.method(ServiceCodexCredentials, "fromEnv");
    t.mock.method(globalThis, "fetch", async () => {
        throw new Error("unexpected_network");
    });
    const oauth = path.join(dir, "own", "oauth.json");
    await new ServiceCodexCredentials(oauth, access).installLogin({
        access: "synthetic-owned",
        refresh: "synthetic-refresh",
        expires: Date.now() + 3_600_000,
    });
    const install = (_env?: NodeJS.ProcessEnv, strict = false) => {
        const result = createInstallationModels(
            {
                PI_PROVIDER: "openai-codex",
                PI_CODEX_ACCESS_FILE: access,
                PI_CODEX_OAUTH_FILE: oauth,
            },
            strict,
        );
        const provider = result.models.getProvider(result.provider)!;
        result.models.setProvider({ ...provider, streamSimple: model.provider.streamSimple });
        return result;
    };
    const copy = (name: string) => {
        const target = path.join(dir, name);
        mkdirSync(path.join(target, a.id), { recursive: true });
        store.database.prepare("VACUUM INTO ?").run(path.join(target, "agents.sqlite"));
        const child = store.delegations(a.id)[0];
        const files = ["pi.sqlite", `child-${child.id}.sqlite`];
        for (const f of files) {
            const file = path.join(dir, a.id, f);
            if (!existsSync(file) || (name === "unproved" && f === "pi.sqlite")) continue;
            const pi = new DatabaseSync(file, { readOnly: true });
            try {
                pi.prepare("VACUUM INTO ?").run(path.join(target, a.id, f));
            } finally {
                pi.close();
            }
        }
    };
    t.mock.method(PiConversation, "open", (...args: Parameters<typeof PiConversation.open>) => {
        if (args[9] && args[0].startsWith(path.join(dir, a.id))) {
            copy("reserved");
            copy("unproved");
        }
        args[6] = install;
        return open(...args);
    });
    const config = {
        model: "gpt-6.1-sol",
        homeserver: "https://invalid.test",
        serverName: "test",
        adminToken: "",
        delegation: new Map([[a.id, factory]]),
    };
    const sent: string[] = [];
    const client = Object.assign(new EventEmitter(), {
        start: async () => {},
        stop: () => {},
        getJoinedRoomMembers: async () => [a.owner, `@clawdia_${a.id.replaceAll("-", "")}:test`],
        crypto: { encryptRoomEvent: async (_r: string, _t: string, body: unknown) => body },
        doRequest: async (_m: string, _p: string, _q: unknown, b: { body: string }) => {
            sent.push(b.body);
            return {};
        },
    });
    class Manager extends AgentManager {
        protected override machine() {
            return undefined;
        }
        protected override createClient(): AgentMatrixClient {
            return client as unknown as AgentMatrixClient;
        }
    }
    let manager = new Manager({ ...config, stateDir: dir }, store);
    try {
        const args = {
            role: "analista",
            station: "executar",
            objective: "SYNTHETIC_BRIEF",
            inputs: ["SYNTHETIC_INPUT"],
            evidence: "SYNTHETIC_EVIDENCE",
        };
        model.setResponses([
            fauxAssistantMessage(fauxToolCall("delegate", args), { stopReason: "toolUse" }),
            async (ctx, opts, _s, m) => {
                assert.equal(
                    ctx.messages.flatMap((msg) => (msg.role === "system" ? (msg.toolsAdded ?? []) : [])).length,
                    0,
                );
                assert.ok(!JSON.stringify(ctx).includes("PARENT_PRIVATE"));
                copy("dispatch");
                await opts?.onProviderStreamEvent?.(
                    { type: "response.completed", response: { usage: { input_tokens: 17, output_tokens: 5 } } },
                    m,
                );
                return fauxAssistantMessage("filho");
            },
            fauxAssistantMessage("pai"),
        ]);
        const bot = await manager.recover(agent);
        await manager.drain(agent, bot);
        client.emit("room.message", agent.room_id, {
            event_id: "$turn",
            sender: a.owner,
            content: { msgtype: "m.text", body: "PARENT_PRIVATE" },
        });
        await manager.drain(agent, bot);
        assert.deepEqual(sent, ["pai"]);
        assert.equal(resolver.mock.callCount(), 2);
        const rows = usageCounts(dir);
        assert.deepEqual(
            rows.map((r) => [
                r.scope,
                r.model_calls,
                r.tool_calls,
                r.input_tokens,
                r.output_tokens,
                r.provider,
                r.model,
                r.cost,
            ]),
            [
                ["child", 1, 0, 17, 5, "openai-codex", "gpt-6.1-sol", "unavailable"],
                ["dm", 2, 1, null, null, "openai-codex", "gpt-6.1-sol", "unavailable"],
            ],
        );
        assert.notEqual(rows[0].conversation, rows[1].conversation);
        await manager.close();
        store.close();
        await downgradeTurns(dir, true);
        const old = new DatabaseSync(db);
        old.function("turn_recovery_writer", () => 1);
        assert.equal(old.prepare("UPDATE agents SET status='preparing'").run().changes, 1);
        old.close();
        for (const cut of ["reserved", "dispatch", "unproved"]) {
            const stateDir = path.join(dir, cut);
            const calls = model.state.callCount;
            model.setResponses([fauxAssistantMessage("recuperado")]);
            for (let replay = 0; replay < 2; replay++) {
                store = new AgentStore(path.join(stateDir, "agents.sqlite"));
                manager = new Manager({ ...config, stateDir }, store);
                client.removeAllListeners();
                const recovered = await manager.recover(agent);
                await manager.drain(agent, recovered);
                await manager.close();
                store.close();
            }
            assert.equal(model.state.callCount - calls, cut === "reserved" ? 1 : 0);
            assert.deepEqual(
                recoveryCounts(stateDir)
                    .filter((r) => r.scope === "child")
                    .map((r) => r.classification),
                cut === "reserved" ? [] : ["execution_lost"],
            );
        }
        assert.deepEqual(sent, ["pai"]); // A child result is not a terminal Pi answer from the parent.
    } finally {
        await manager.close().catch(() => {});
        try {
            store.close();
        } catch {}
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("approval authorizes one event, ID and exact brief at open and at provider dispatch", async (t) => {
    const factory = await loadFactory(path.join(import.meta.dirname, "factories"), "principal");
    for (const cut of ["denied", "args", "before-open", "before-dispatch"])
        await t.test(cut, async (t) => {
            const dir = mkdtempSync(path.join(tmpdir(), "approval-cut-"));
            const store = new AgentStore(path.join(dir, "agents.sqlite"));
            t.after(() => {
                store.close();
                rmSync(dir, { recursive: true, force: true });
            });
            const agent = store.create("@owner:test", "key", "Agent", "");
            const event = "$approved";
            const args = {
                role: "analista",
                station: "entregar",
                objective: "ONLY_THIS_BRIEF",
                inputs: [],
                evidence: "synthetic",
            };
            const origin = fauxProvider({ provider: "openai-codex", models: [{ id: "gpt-6.1-sol" }] });
            origin.setResponses([
                fauxAssistantMessage(fauxToolCall("delegate", args), { stopReason: "toolUse" }),
                fauxAssistantMessage("pending"),
            ]);
            const parent = await PiConversation.open(
                path.join(dir, "pi.sqlite"),
                "Agent",
                "",
                "gpt-6.1-sol",
                undefined,
                undefined,
                () => {
                    const { models } = createInstallationModels({ OPENAI_API_KEY: "synthetic" });
                    models.setProvider(origin.provider);
                    return { models, provider: "openai-codex" };
                },
                undefined,
                { agentId: agent.id, store, factory },
            );
            store.admit(agent, "$turn", "original");
            try {
                await parent.reply("$turn", "original");
            } finally {
                await parent.close();
            }
            const id = store.delegations(agent.id)[0].id;
            const commands = new DelegationCommands(agent.id, store, factory.hash, async () => {});
            if (cut === "denied") commands.handle("$denied", "!clawdia recusar " + id, true);
            commands.handle(event, "!clawdia aprovar " + id, true);
            commands.handle(event, "!clawdia aprovar " + id, true);
            if (cut === "args")
                store.database
                    .prepare("UPDATE child_work SET args=?")
                    .run(canonical({ ...args, objective: "CHANGED" }));
            const faux = fauxProvider({ provider: "openai-codex", models: [{ id: "gpt-6.1-sol" }] });
            let installs = 0,
                externalDispatches = 0;
            const install = () => {
                installs++;
                const { models, provider } = createInstallationModels({ OPENAI_API_KEY: "synthetic" });
                models.setProvider({
                    ...faux.provider,
                    streamSimple: (model, ctx, opts) => {
                        if (cut === "before-dispatch") commands.handle("$cancel", "!clawdia cancelar " + id, true);
                        // Faux normally announces HTTP 200 before the scripted payload; this transport has not sent yet.
                        return faux.provider.streamSimple(model, ctx, { ...opts, onResponse: undefined });
                    },
                });
                assert.equal(provider, "openai");
                return { models, provider: "openai-codex" };
            };
            faux.setResponses([
                async (_ctx, opts, _state, m) => {
                    await opts?.onPayload?.({}, m);
                    externalDispatches++;
                    return fauxAssistantMessage("unexpected");
                },
            ]);
            const children = new FactoryChildren(
                store,
                agent.id,
                dir,
                factory,
                "gpt-6.1-sol",
                async () => {
                    if (cut === "before-open") commands.handle("$cancel", "!clawdia cancelar " + id, true);
                    return true;
                },
                install,
            );
            await assert.rejects(children.run(id, event));
            await assert.rejects(children.run(id, event));
            assert.equal(externalDispatches, 0);
            assert.equal(installs, cut === "before-dispatch" ? 1 : 0);
            assert.equal(usageCounts(dir).length, 0);
            assert.equal(existsSync(path.join(dir, `child-${id}.sqlite`)), cut === "before-dispatch");
        });
});

void test("confirmed notice installs a delivered :5 tombstone without dropping the factory receipt", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "off-receipt-"));
    try {
        const store = new AgentStore(path.join(dir, "agents.sqlite"));
        const a = store.create("@owner:test", "key", "Agent", "");
        store.bindFactory(a.id);
        const cmd = new DelegationCommands(a.id, store, "f".repeat(64), async () => {});
        cmd.handle("$typo", "!clawdia aprovar invalid", true);
        const item = store.nextOwnerNotice(a.id)!;
        assert.ok(store.reserveNotice(a.id, item.event_id, item.delegation_id, item.kind));
        store.ownerNoticeDelivered(a.id, item.event_id, item.delegation_id, item.kind);
        store.close();
        assert.deepEqual(recoveryCounts(dir), []);
        await downgradeTurns(dir, true);
        const old = new DatabaseSync(path.join(dir, "agents.sqlite"));
        try {
            assert.equal(old.prepare("SELECT delivered FROM room_controls WHERE event_id='$typo'").get()?.delivered, 1);
        } finally {
            old.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("bound factory parent and child cannot open on legacy credentials before OAuth promotion", async (t) => {
    const folder = mkdtempSync(path.join(tmpdir(), "strict-"));
    const access = path.join(folder, "access.json"),
        oauth = path.join(folder, "own/oauth.json");
    const env = { PI_PROVIDER: "openai-codex", PI_CODEX_ACCESS_FILE: access, PI_CODEX_OAUTH_FILE: oauth };
    const prior = { ...process.env };
    Object.assign(process.env, env);
    const store = new AgentStore(":memory:");
    t.after(() => {
        for (const key of Object.keys(env)) {
            if (prior[key] === undefined) delete process.env[key];
            else process.env[key] = prior[key];
        }
        store.close();
        rmSync(folder, { recursive: true, force: true });
    });
    writeFileSync(access, JSON.stringify({ access: "synthetic-legacy", expires: Date.now() + 3_600_000 }), {
        mode: 0o600,
    });
    const binding = {
        agentId: "test",
        store,
        factory: await loadFactory(path.join(import.meta.dirname, "factories"), "principal"),
    };
    const open = (kind: string) =>
        PiConversation.open(
            path.join(folder, kind + ".sqlite"),
            "Agent",
            "",
            "gpt-6.1-sol",
            undefined,
            undefined,
            undefined,
            undefined,
            kind === "parent" ? binding : undefined,
            kind === "child" ? 1 : undefined,
        );
    await (await open("off")).close();
    for (const k of ["parent", "child"]) await assert.rejects(open(k));
    await new ServiceCodexCredentials(oauth, access).installLogin({
        access: "synthetic-owned",
        refresh: "synthetic-refresh",
        expires: Date.now() + 3_600_000,
    });
    for (const k of ["parent", "child"]) await (await open(k)).close();
});

for (const phase of ["recovery", "execution"] as const) {
    void test(`a lost child records its finish date during ${phase}`, async (t) => {
        const dir = mkdtempSync(path.join(tmpdir(), "lost-child-date-"));
        const store = new AgentStore(":memory:");
        t.after(() => {
            store.close();
            rmSync(dir, { recursive: true, force: true });
        });
        const factory = await loadFactory(path.join(import.meta.dirname, "factories"), "principal");
        const agent = store.create("@owner:test", "owner-request", "Agent", "");
        const id = "a1b2c3d4";
        const children = new FactoryChildren(store, agent.id, dir, factory, "test", async () => true);
        assert.equal(
            store.claimDelegation({
                agentId: agent.id,
                id,
                requestEventId: "$request",
                taskId: "task",
                factoryId: factory.factory,
                factoryHash: factory.hash,
                role: "worker",
                station: "station",
                modelTier: "simple",
                argsSha256: "test",
                argumentsJson: "{}",
                needsOwner: false,
                preview: "",
                inputsChars: 0,
                evidenceChars: 0,
                maxChildrenPerRequest: 1,
                maxParallelChildren: 1,
            }).kind,
            "run",
        );
        const dates = () =>
            store.database
                .prepare("SELECT created_at, finished_at FROM delegations WHERE agent_id=? AND id=?")
                .get(agent.id, id)!;
        assert.equal(dates().finished_at, null);
        if (phase === "recovery") await children.recover();
        else await assert.rejects(children.run(id), /child_not_authorized/);
        assert.equal(store.delegation(agent.id, id)?.state, "failed");
        assert.equal(store.delegation(agent.id, id)?.refusal, "execution_lost");
        const { created_at, finished_at } = dates();
        assert.equal(typeof finished_at, "number");
        assert.ok(Number(finished_at) >= Number(created_at));
        // Reprocessing a terminal child keeps the date that was recorded during the transition.
        await children.recover();
        await assert.rejects(children.run(id), /child_not_authorized/);
        assert.equal(dates().finished_at, finished_at);
    });
}
