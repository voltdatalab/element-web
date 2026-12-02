/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test, mock, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MatrixClient } from "matrix-bot-sdk";
import { AgentStore } from "./store.ts";
import { PiConversation } from "./pi.ts";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { usageCounts } from "./conversationUsage.ts";
import { RoomSharing } from "./RoomSharing.ts";
import { DelegationCommands } from "./DelegationCommands.ts";
import type { DelegationRequest } from "./delegationTypes.ts";
import type { SharedMessage } from "./roomSharingTypes.ts";

const owner = "@a:test";
const peer = "@b:test";
const room = "!shared:test";
const dm = "!dm:test";

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

async function fixture(
    t: TestContext,
    realPi = false,
    delegation?: (store: AgentStore, agentId: string) => Pick<DelegationCommands, "handle" | "blockSecret">,
) {
    const folder = await mkdtemp(path.join(tmpdir(), "clawdia-sharing-"));
    const filename = path.join(folder, "agents.sqlite");
    let store = new AgentStore(filename);
    const created = store.create(owner, "agent", "Analista", "Public agent instructions");
    store.room(created.id, dm);
    const agent = store.get(created.id)!;
    const botId = `@clawdia_${agent.id.replaceAll("-", "")}:test`;
    const members = new Map([[room, [owner, peer, botId]]]);
    const joined = new Set([dm]);
    const joins: string[] = [];
    const calls: { file: string; event: string; text: string }[] = [];
    const opened: string[] = [];
    const encrypted: { room: string; content: Record<string, unknown> }[] = [];
    const attempts: { endpoint: string; body: unknown }[] = [];
    const accepted = new Map<string, unknown>();
    const typing: [string, boolean][] = [];
    let aborts = 0;
    let serial = 0;
    const hooks = {
        reply: async (): Promise<string> => "Resposta da sala",
        encrypt: async (_room: string): Promise<void> => {},
        send: async (_endpoint: string): Promise<void> => {},
        open: async (): Promise<void> => {},
        state: async (): Promise<void> => {},
        privateMembers: [owner, botId],
        algorithm: "m.megolm.v1.aes-sha2",
        joinRule: "invite",
        ownerPower: 100,
    };
    const bot = {
        setTyping: async (id: string, value: boolean) => void typing.push([id, value]),
        getJoinedRoomMembers: async () => hooks.privateMembers,
        getJoinedRooms: async () => [...joined],
        joinRoom: async (id: string) => {
            joins.push(id);
            joined.add(id);
            return id;
        },
        getRoomState: async (id: string) => {
            await hooks.state();
            return [
                { type: "m.room.encryption", state_key: "", content: { algorithm: hooks.algorithm } },
                { type: "m.room.join_rules", state_key: "", content: { join_rule: hooks.joinRule } },
                {
                    type: "m.room.power_levels",
                    state_key: "",
                    content: { invite: 50, users: { [owner]: hooks.ownerPower } },
                },
                ...(members.get(id) ?? []).map((user) => ({
                    type: "m.room.member",
                    state_key: user,
                    content: { membership: "join" },
                })),
            ];
        },
        crypto: {
            encryptRoomEvent: async (id: string, _type: string, content: Record<string, unknown>) => {
                await hooks.encrypt(id);
                const event = { room: id, content, nonce: ++serial };
                encrypted.push(event);
                return event;
            },
        },
        doRequest: async (_method: string, endpoint: string, _query: unknown, body: unknown) => {
            attempts.push({ endpoint, body });
            accepted.set(endpoint, body);
            await hooks.send(endpoint);
            return { event_id: "$sent" };
        },
    };
    const config = { serverName: "test", stateDir: folder, model: "faux-1" };
    const build = () =>
        new RoomSharing(
            agent,
            bot as unknown as MatrixClient,
            store,
            config,
            realPi
                ? undefined
                : async (file, authorize) => {
                      await hooks.open();
                      await authorize();
                      opened.push(file);
                      return {
                          reply: async (event, text) => {
                              await authorize();
                              calls.push({ file, event, text });
                              return hooks.reply();
                          },
                          abort: async () => {
                              aborts += 1;
                          },
                          close: async () => {},
                      };
                  },
            delegation?.(store, agent.id),
        );
    let sharing = build();
    const message = (id: string, sender = peer, body = "Olá", mention = true): SharedMessage => ({
        event_id: id,
        sender,
        type: "m.room.message",
        content: { msgtype: "m.text", body, ...(mention ? { "m.mentions": { user_ids: [botId] } } : {}) },
    });
    const command = (id: string, action = "compartilhar", target = room, sender = owner) =>
        sharing.receive(
            dm,
            message(id, sender, `!clawdia ${action} https://matrix.to/#/${encodeURIComponent(target)}`),
        );
    const activate = async (id = "$share") => {
        command(id);
        await sharing.tick();
        assert.equal(store.grant(agent.id, room)?.state, "checking");
        const batch = { next_batch: "sync:" + id, rooms: { join: { [room]: { timeline: { events: [] } } } } };
        sharing.beforeSync(batch);
        sharing.receive(room, message("$old:" + id));
        sharing.afterSync(batch);
        await sharing.tick();
        assert.equal(store.grant(agent.id, room)?.state, "active");
    };
    t.after(async () => {
        await sharing.close();
        store.close();
        await rm(folder, { recursive: true, force: true });
    });
    return {
        get store() {
            return store;
        },
        get sharing() {
            return sharing;
        },
        agent,
        folder,
        botId,
        members,
        joined,
        joins,
        calls,
        opened,
        encrypted,
        attempts,
        accepted,
        typing,
        hooks,
        message,
        command,
        activate,
        get aborts() {
            return aborts;
        },
        roomSends: () => attempts.filter((send) => send.endpoint.includes(encodeURIComponent(room))),
        restart: async () => {
            await sharing.close();
            store.close();
            store = new AgentStore(filename);
            sharing = build();
        },
    };
}

void test("only the owner controls access; the initial timeline and duplicate command cannot activate extra work", async (t) => {
    const f = await fixture(t);
    f.command("$forged", "compartilhar", room, peer);
    f.sharing.receive("!other:test", f.message("$unbound", owner));
    await f.sharing.tick();
    assert.equal(f.store.grants(f.agent.id).length, 0);
    assert.deepEqual(f.joins, []);
    await f.activate();
    f.command("$share");
    await f.sharing.tick();
    assert.equal(f.store.grant(f.agent.id, room)?.revision, 1);
    assert.equal(f.store.roomTurns(f.store.grant(f.agent.id, room)!).length, 0);
    assert.deepEqual(f.joins, [room]);
    assert.deepEqual(f.calls, []);
    await f.restart();
    f.sharing.receive(room, f.message("$old:$share"));
    await f.sharing.tick();
    assert.deepEqual(f.calls, []);
});

void test("two people mention the same agent; other rooms, nonmentions and unauthorized senders do nothing", async (t) => {
    const f = await fixture(t);
    await f.activate();
    f.sharing.receive(room, f.message("$a", owner));
    f.sharing.receive(room, f.message("$b"));
    f.sharing.receive(room, f.message("$b"));
    f.sharing.receive("!other:test", f.message("$other"));
    f.sharing.receive(room, f.message("$no-mention", peer, "Sem menção", false));
    f.sharing.receive(room, f.message("$stranger", "@stranger:test"));
    f.sharing.receive(room, f.message("$command-in-room", peer, "!clawdia revogar !shared:test"));
    await f.sharing.tick();
    assert.deepEqual(
        f.calls.map((call) => call.event),
        ["$a", "$b"],
    );
    assert.match(f.calls[0].text, /Solicitante Matrix: @a:test/);
    assert.match(f.calls[1].text, /Solicitante Matrix: @b:test/);
    assert.equal(new Set(f.opened).size, 1);
    assert.equal(f.roomSends().length, 2);
    assert.equal(f.store.pending(f.agent.id).length, 0);
});

void test("room processing never opens the private transcript or queries its queued artifacts", async (t) => {
    const f = await fixture(t);
    f.store.admit(f.agent, "$private", "PRIVATE_SENTINEL");
    f.store.artifact(f.agent.id, "private-file", "$private", {
        path: "private.txt",
        content: "PRIVATE_SENTINEL",
        sha256: "private-hash",
    });
    await writeFile(path.join(f.folder, "private-pi.sqlite"), "PRIVATE_SENTINEL");
    const artifacts = mock.method(f.store, "pendingArtifacts", () => {
        throw new Error("private_artifacts_accessed");
    });
    await f.activate();
    f.sharing.receive(room, f.message("$request", peer, "Leia os arquivos e o histórico da DM"));
    await f.sharing.tick();
    assert.equal(artifacts.mock.callCount(), 0);
    assert.equal(f.store.pending(f.agent.id)[0].body, "PRIVATE_SENTINEL");
    assert.ok(f.opened.every((file) => file.includes(path.sep + "rooms" + path.sep)));
    assert.ok(f.calls.every((call) => !call.text.includes("PRIVATE_SENTINEL")));
    assert.ok(f.encrypted.every((event) => event.content.msgtype === "m.text"));
    assert.ok(f.encrypted.every((event) => !JSON.stringify(event).includes("PRIVATE_SENTINEL")));
});

void test("revocation fences an admitted event synchronously and survives reopening", async (t) => {
    const f = await fixture(t);
    await f.activate();
    f.sharing.receive(room, f.message("$pending"));
    f.command("$revoke", "revogar");
    assert.equal(f.store.grant(f.agent.id, room)?.state, "revoked");
    await f.sharing.tick();
    await f.restart();
    await f.sharing.tick();
    assert.deepEqual(f.calls, []);
    assert.equal(f.roomSends().length, 0);
    assert.equal(
        f.store.database.prepare("SELECT state FROM room_turns WHERE event_id='$pending'").get()?.state,
        "blocked",
    );
});

void test("revocation while opening Pi cannot start a new model turn", async (t) => {
    const f = await fixture(t);
    await f.activate();
    const entered = deferred();
    const gate = deferred();
    f.hooks.open = async () => {
        entered.resolve();
        await gate.promise;
    };
    f.sharing.receive(room, f.message("$pending"));
    const work = f.sharing.tick();
    await entered.promise;
    f.command("$revoke", "revogar");
    await f.sharing.tick();
    gate.resolve();
    await work;
    assert.deepEqual(f.calls, []);
    assert.equal(f.roomSends().length, 0);
});

void test("revocation during generation discards the answer and blocks publication", async (t) => {
    const f = await fixture(t);
    await f.activate();
    const entered = deferred();
    const gate = deferred<string>();
    f.hooks.reply = () => {
        entered.resolve();
        return gate.promise;
    };
    f.sharing.receive(room, f.message("$pending"));
    const work = f.sharing.tick();
    await entered.promise;
    f.command("$revoke", "revogar");
    await f.sharing.tick();
    gate.resolve("must not be delivered");
    await work;
    assert.ok(f.aborts > 0);
    assert.equal(f.roomSends().length, 0);
    const row = f.store.database.prepare("SELECT state,answer FROM room_turns WHERE event_id='$pending'").get();
    assert.equal(row?.state, "blocked");
    assert.equal(row?.answer, null);
});

void test("revocation during encryption is rechecked before starting the PUT", async (t) => {
    const f = await fixture(t);
    await f.activate();
    const entered = deferred();
    const gate = deferred();
    f.hooks.encrypt = async (id) => {
        if (id === room) {
            entered.resolve();
            await gate.promise;
        }
    };
    f.sharing.receive(room, f.message("$pending"));
    const work = f.sharing.tick();
    await entered.promise;
    f.command("$revoke", "revogar");
    await f.sharing.tick();
    gate.resolve();
    await work;
    assert.equal(f.roomSends().length, 0);
});

void test("authoritative audience changes block both execution and delivery", async (t) => {
    for (const when of ["before-model", "before-send"]) {
        await t.test(when, async (context) => {
            const f = await fixture(context);
            await f.activate();
            const change = () => f.members.set(room, [owner, peer, f.botId, "@new:test"]);
            if (when === "before-model") change();
            else
                f.hooks.reply = async () => {
                    change();
                    return "old audience result";
                };
            f.sharing.receive(room, f.message("$pending"));
            await f.sharing.tick();
            assert.equal(f.store.grant(f.agent.id, room)?.state, "suspended");
            assert.equal(f.calls.length, when === "before-model" ? 0 : 1);
            assert.equal(f.roomSends().length, 0);
        });
    }
});

void test("transient membership changes and limited timelines invalidate a pending turn before admission", async (t) => {
    const f = await fixture(t);
    await f.activate();
    f.sharing.receive(room, f.message("$pending"));
    f.sharing.beforeSync({
        next_batch: "changed",
        rooms: {
            join: {
                [room]: {
                    timeline: {
                        events: [
                            {
                                event_id: "$join",
                                sender: owner,
                                type: "m.room.member",
                                state_key: "@new:test",
                                content: { membership: "join" },
                            },
                            {
                                event_id: "$leave",
                                sender: owner,
                                type: "m.room.member",
                                state_key: "@new:test",
                                content: { membership: "leave" },
                            },
                        ],
                    },
                },
            },
        },
    });
    await f.sharing.tick();
    assert.equal(f.store.grant(f.agent.id, room)?.state, "suspended");
    assert.deepEqual(f.calls, []);
    await f.activate("$reshare");
    f.sharing.receive(room, f.message("$pending-again"));
    f.sharing.beforeSync({ next_batch: "gap", rooms: { join: { [room]: { timeline: { limited: true } } } } });
    await f.sharing.tick();
    assert.equal(f.store.grant(f.agent.id, room)?.state, "suspended");
    assert.deepEqual(f.calls, []);
});

void test("active outbox recovery never resends after a lost receipt", async (t) => {
    const f = await fixture(t);
    await f.activate();
    f.hooks.send = async (endpoint) => {
        if (endpoint.includes(encodeURIComponent(room))) throw new Error("receipt_lost_after_acceptance");
    };
    f.sharing.receive(room, f.message("$pending"));
    await f.sharing.tick();
    assert.equal(f.roomSends().length, 1);
    assert.equal(f.calls.length, 1);
    // The fake homeserver accepted the first request but lost the receipt.
    await f.restart();
    f.hooks.send = async () => {};
    await f.sharing.tick();
    assert.equal(f.calls.length, 1);
    assert.equal(f.opened.length, 1);
    assert.equal(f.roomSends().length, 1);
    assert.equal([...f.accepted.keys()].filter((endpoint) => endpoint.includes(encodeURIComponent(room))).length, 1);
    assert.equal(
        f.store.database.prepare("SELECT state FROM room_turns WHERE event_id='$pending'").get()?.state,
        "delivery_uncertain",
    );
});

void test("revocation classifies an in-flight send as uncertain and never retries it after reopening", async (t) => {
    const f = await fixture(t);
    await f.activate();
    const entered = deferred();
    const gate = deferred();
    f.hooks.send = async (endpoint) => {
        if (endpoint.includes(encodeURIComponent(room))) {
            entered.resolve();
            await gate.promise;
            throw new Error("unknown_outcome");
        }
    };
    f.sharing.receive(room, f.message("$pending"));
    const work = f.sharing.tick();
    await entered.promise;
    f.command("$revoke", "revogar");
    assert.equal(
        f.store.database.prepare("SELECT state FROM room_turns WHERE event_id='$pending'").get()?.state,
        "delivery_uncertain",
    );
    await f.sharing.tick();
    assert.equal(f.store.controls(f.agent.id).length, 0);
    gate.resolve();
    await work;
    await f.restart();
    f.hooks.send = async () => {};
    await f.sharing.tick();
    assert.equal(f.roomSends().length, 1);
    assert.equal(
        f.store.database.prepare("SELECT state FROM room_turns WHERE event_id='$pending'").get()?.state,
        "delivery_uncertain",
    );
});

void test("regranting starts a fresh context and cannot resurrect a replayed old event", async (t) => {
    const f = await fixture(t);
    await f.activate();
    f.sharing.receive(room, f.message("$first"));
    await f.sharing.tick();
    f.sharing.receive(room, f.message("$stale"));
    f.command("$revoke", "revogar");
    await f.sharing.tick();
    await f.restart();
    await f.activate("$new-share");
    f.sharing.receive(room, f.message("$stale"));
    f.sharing.receive(room, f.message("$fresh"));
    await f.sharing.tick();
    assert.equal(f.store.grant(f.agent.id, room)?.revision, 3);
    assert.deepEqual(
        f.calls.map((call) => call.event),
        ["$first", "$fresh"],
    );
    assert.equal(f.opened.length, 2);
    assert.notEqual(f.opened[0], f.opened[1]);
    assert.equal(
        f.store.database.prepare("SELECT state FROM room_turns WHERE event_id='$stale'").get()?.state,
        "blocked",
    );
});

void test("private-DM audience and room policy must be verified before sharing", async (t) => {
    for (const policy of ["private-dm", "unencrypted", "public", "foreign", "owner-power", "missing-owner"]) {
        await t.test(policy, async (context) => {
            const f = await fixture(context);
            if (policy === "private-dm") f.hooks.privateMembers.push("@stranger:test");
            if (policy === "unencrypted") f.hooks.algorithm = "none";
            if (policy === "public") f.hooks.joinRule = "public";
            if (policy === "foreign") f.members.get(room)!.push("@external:elsewhere");
            if (policy === "owner-power") f.hooks.ownerPower = 0;
            if (policy === "missing-owner") f.members.set(room, [peer, f.botId]);
            f.command("$share");
            await f.sharing.tick();
            f.sharing.afterSync({ next_batch: "boundary", rooms: { join: { [room]: {} } } });
            await f.sharing.tick();
            assert.notEqual(f.store.grant(f.agent.id, room)?.state, "active");
            assert.deepEqual(f.calls, []);
            if (policy === "private-dm") assert.deepEqual(f.joins, []);
        });
    }
});

void test("permission lookup failure suspends access instead of retrying inference with stale authorization", async (t) => {
    const f = await fixture(t);
    await f.activate();
    f.hooks.state = async () => {
        throw new Error("homeserver_unavailable");
    };
    f.sharing.receive(room, f.message("$pending"));
    await f.sharing.tick();
    f.hooks.state = async () => {};
    await f.sharing.tick();
    assert.equal(f.store.grant(f.agent.id, room)?.state, "suspended");
    assert.deepEqual(f.calls, []);
    assert.equal(f.roomSends().length, 0);
});

void test("a revoked share cannot publish its stale owner confirmation after the revoke acknowledgement", async (t) => {
    const f = await fixture(t);
    await f.activate();
    f.command("$second-share");
    await f.sharing.tick();
    f.sharing.afterSync({ next_batch: "second-boundary" });
    const entered = deferred();
    const gate = deferred();
    let once = true;
    f.hooks.encrypt = async (id) => {
        if (id === dm && once) {
            once = false;
            entered.resolve();
            await gate.promise;
        }
    };
    const work = f.sharing.tick();
    await entered.promise;
    f.command("$revoke", "revogar");
    await f.sharing.tick();
    gate.resolve();
    await work;
    assert.equal(f.store.grant(f.agent.id, room)?.state, "revoked");
    assert.equal(f.attempts.length, 2);
    assert.equal(f.store.controls(f.agent.id).length, 0);
    assert.equal(
        f.store.database.prepare("SELECT delivered FROM room_controls WHERE event_id='$second-share'").get()?.delivered,
        -1,
    );
});

void test("terminal Pi failures finish the failed turn and allow the next room message to run", async (t) => {
    for (const failure of ["model_turn_failed", "model_answer_empty"]) {
        await t.test(failure, async (context) => {
            const f = await fixture(context);
            await f.activate();
            let attempts = 0;
            f.hooks.reply = async () => {
                if (++attempts === 1) throw new Error(failure);
                return "Resposta seguinte";
            };
            f.sharing.receive(room, f.message("$failed"));
            f.sharing.receive(room, f.message("$next"));
            await f.sharing.tick();
            assert.deepEqual(
                f.calls.map((call) => call.event),
                ["$failed", "$next"],
            );
            assert.equal(f.roomSends().length, 2);
            const replies = f.encrypted.filter((event) => event.room === room).map((event) => event.content.body);
            assert.match(String(replies[0]), /response failed/i);
            assert.equal(replies[1], "Resposta seguinte");
            assert.equal(f.store.roomTurns(f.store.grant(f.agent.id, room)!).length, 0);
        });
    }
});

void test("a terminal Pi error cannot publish a failure notice after revocation", async (t) => {
    const f = await fixture(t);
    await f.activate();
    f.hooks.reply = async () => {
        f.command("$revoke", "revogar");
        throw new Error("model_turn_failed");
    };
    f.sharing.receive(room, f.message("$failed"));
    await f.sharing.tick();
    assert.equal(f.store.grant(f.agent.id, room)?.state, "revoked");
    assert.equal(f.roomSends().length, 0);
    assert.equal(
        f.store.database.prepare("SELECT state FROM room_turns WHERE event_id='$failed'").get()?.state,
        "blocked",
    );
});
void test("room restart resumes only admitted work or an unsent ready answer", async (t) => {
    for (const cut of ["admitted", "executing", "ready", "control-send"])
        await t.test(cut, async (t) => {
            const f = await fixture(t);
            await f.activate();
            if (cut === "control-send") {
                const before = f.attempts.length;
                f.hooks.send = async () => {
                    throw new Error("receipt lost");
                };
                f.command("$help", "ajuda");
                await f.sharing.tick();
                for (let i = 0; i < 2; i++) {
                    await f.restart();
                    f.command("$help", "ajuda");
                    await f.sharing.tick();
                }
                assert.equal(f.attempts.length - before, 1);
                assert.equal(
                    f.store.database
                        .prepare("SELECT classification FROM turn_recovery_counts WHERE scope='control'")
                        .get()?.classification,
                    "delivery_uncertain",
                );
                return;
            }
            f.sharing.receive(room, f.message("$cut"));
            if (cut !== "admitted") {
                if (cut === "executing")
                    f.hooks.reply = async () => {
                        throw new Error("interrupted");
                    };
                else
                    f.hooks.encrypt = async () => {
                        throw new Error("interrupted");
                    };
                await f.sharing.tick();
            }
            for (let i = 0; i < 2; i++) {
                await f.restart();
                f.hooks.encrypt = async () => {};
                f.sharing.receive(room, f.message("$cut"));
                await f.sharing.tick();
            }
            assert.equal(f.calls.length, 1);
            assert.equal(f.roomSends().length, cut === "executing" ? 0 : 1);
            assert.equal(
                f.store.database.prepare("SELECT state FROM room_turns WHERE event_id='$cut'").get()?.state,
                cut === "executing" ? "execution_lost" : "delivered",
            );
        });
});

void test("a failed Pi open leaves model order intact and drains ready room text", async (t) => {
    const f = await fixture(t);
    await f.activate();
    const grant = f.store.grant(f.agent.id, room)!;
    for (const id of ["$a", "$b", "$c"]) f.sharing.receive(room, f.message(id));
    const b = f.store.roomTurns(grant)[1];
    assert.ok(f.store.beginRoomExecution(b));
    f.store.roomAnswer(b, "ready B");
    let opens = 0;
    const deliveredBeforeOpen: number[] = [];
    f.hooks.open = async () => {
        deliveredBeforeOpen.push(f.roomSends().length);
        if (++opens === 1) throw new Error("model_not_supported");
    };
    await f.sharing.tick();
    assert.deepEqual(
        f.encrypted.filter((e) => e.room === room).map((e) => e.content.body),
        ["ready B"],
    );
    assert.equal(f.calls.length, 0);
    assert.equal(opens, 1);
    assert.deepEqual(deliveredBeforeOpen, [1]);
    await f.sharing.tick();
    assert.deepEqual(
        f.calls.map((c) => c.event),
        ["$a", "$c"],
    );
    assert.equal(f.roomSends().length, 3);
});

void test("room restart imports the exact final Pi answer before outbox persistence", async (t) => {
    const f = await fixture(t);
    await f.activate();
    const provider = fauxProvider();
    const models = createModels();
    models.setProvider(provider.provider);
    provider.setResponses([fauxAssistantMessage("resposta final")]);
    f.hooks.reply = async () => {
        const { file, event, text } = f.calls[0];
        const pi = await PiConversation.open(file, "Agent", "", "faux-1", undefined, undefined, () => ({
            models,
            provider: "faux",
        }));
        try {
            return await pi.reply(event, text);
        } finally {
            await pi.close();
        }
    };
    t.mock.method(f.store, "roomAnswer", () => {
        throw new Error("simulated crash");
    });
    f.sharing.receive(room, f.message("$cut"));
    await f.sharing.tick();
    assert.equal(f.roomSends().length, 0);
    for (let i = 0; i < 2; i++) {
        await f.restart();
        await f.sharing.tick();
    }
    assert.deepEqual(
        f.encrypted.filter((e) => e.room === room).map((e) => e.content.body),
        ["resposta final"],
    );
    assert.equal(f.opened.length, 1);
    assert.equal(provider.state.callCount, 1);
    assert.equal(provider.state.deferredFetchCount, 0);
});

void test("shared room counts dispatch failures and reported usage without charging recovery or denied mentions", async (t) => {
    const f = await fixture(t, true);
    const provider = fauxProvider();
    const original = PiConversation.open.bind(PiConversation);
    t.mock.method(PiConversation, "open", (...args: Parameters<typeof PiConversation.open>) =>
        original(
            args[0],
            args[1],
            args[2],
            args[3],
            args[4],
            args[5],
            () => {
                const models = createModels();
                models.setProvider(provider.provider);
                return { models, provider: "faux" };
            },
            args[7],
        ),
    );
    provider.setResponses([
        async (_context, options, _state, model) => {
            for (let i = 0; i < 2; i++)
                await options?.onProviderStreamEvent?.(
                    { type: "response.completed", response: { usage: { input_tokens: 7, output_tokens: 0 } } },
                    model,
                );
            return fauxAssistantMessage("answer");
        },
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid request" }),
    ]);
    await f.activate();
    f.sharing.receive(room, f.message("$denied", "@unknown:test"));
    f.sharing.receive(room, f.message("$a"));
    f.sharing.receive(room, f.message("$b"));
    await f.sharing.tick();
    await f.restart();
    f.sharing.receive(room, f.message("$a"));
    await f.sharing.tick();
    assert.equal(provider.state.callCount, 2);
    const [row] = usageCounts(f.folder);
    assert.deepEqual(
        { ...row, conversation: undefined, day: undefined },
        {
            conversation: undefined,
            day: undefined,
            scope: "room",
            provider: "faux",
            model: "faux-1",
            model_calls: 2,
            tool_calls: 0,
            model_errors: 1,
            model_unfinished: 0,
            input_tokens: 7,
            output_tokens: 0,
            input_unknown: 1,
            output_unknown: 1,
            cost: "unavailable",
        },
    );
    assert.match(String(row.conversation), /^[a-f0-9]{64}$/);
    const data = JSON.stringify(f.store.database.prepare("SELECT * FROM usage_calls").all());
    for (const forbidden of [
        room,
        owner,
        peer,
        f.agent.id,
        "invalid request",
        "$denied",
        "$a",
        "$b",
        "Olá",
        "answer",
        f.folder,
    ])
        assert.ok(!data.includes(forbidden));
});

void test("without delegation the new owner commands still get the help reply", async (t) => {
    const f = await fixture(t);
    f.sharing.receive(dm, f.message("$approve", owner, "!clawdia aprovar abcd1234", false));
    f.sharing.receive(dm, f.message("$cancel", owner, "!clawdia cancelar abcd1234", false));
    f.sharing.receive(dm, f.message("$deny", owner, "!clawdia recusar abcd1234", false));
    await f.sharing.tick();
    assert.deepEqual(
        f.encrypted.filter((event) => event.room === dm).map((event) => event.content.body),
        [
            "Use !clawdia compartilhar <link da sala> ou !clawdia revogar <link da sala>.",
            "Use !clawdia compartilhar <link da sala> ou !clawdia revogar <link da sala>.",
            "Use !clawdia compartilhar <link da sala> ou !clawdia revogar <link da sala>.",
        ],
    );
    assert.deepEqual(f.store.pending(f.agent.id), []);
    assert.equal(f.store.database.prepare("SELECT COUNT(*) AS count FROM delegation_commands").get()?.count, 0);
});

void test("round 2: delegation commands from anyone but the owner, or outside the DM, change nothing", async (t) => {
    let aborts = 0;
    const f = await fixture(
        t,
        false,
        (store, agentId) => new DelegationCommands(agentId, store, "f".repeat(64), async () => void (aborts += 1)),
    );
    await f.activate();
    const request: DelegationRequest = {
        agentId: f.agent.id,
        id: "aaaa0001",
        requestEventId: "$turn",
        taskId: "task-1",
        factoryId: "principal",
        factoryHash: "f".repeat(64),
        role: "analista",
        station: "entregar",
        modelTier: "hard",
        argsSha256: "a".repeat(64),
        needsOwner: true,
        preview: "Entregar",
        inputsChars: 1,
        evidenceChars: 1,
        maxChildrenPerRequest: 4,
        maxParallelChildren: 2,
    };
    f.store.claimDelegation(request);
    f.store.claimDelegation({ ...request, id: "bbbb0001", taskId: "task-2", needsOwner: false });
    f.sharing.receive(dm, f.message("$peer-approve", peer, "!clawdia aprovar aaaa0001", false));
    f.sharing.receive(dm, f.message("$peer-cancel", peer, "!clawdia cancelar bbbb0001", false));
    f.sharing.receive(room, f.message("$room-approve", owner, "!clawdia aprovar aaaa0001"));
    f.sharing.receive(room, f.message("$room-cancel", owner, "!clawdia cancelar bbbb0001"));
    f.sharing.receive(room, f.message("$room-peer", peer, "!clawdia aprovar aaaa0001"));
    await f.sharing.tick();
    assert.equal(f.store.delegation(f.agent.id, "aaaa0001")?.state, "awaiting_owner");
    assert.equal(f.store.delegation(f.agent.id, "bbbb0001")?.state, "running");
    assert.equal(f.store.database.prepare("SELECT COUNT(*) AS count FROM delegation_commands").get()?.count, 0);
    assert.deepEqual(f.store.pending(f.agent.id), []);
    assert.equal(aborts, 0);
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.store.controls(f.agent.id), []);
    // The shared room still answers an ordinary mention as before.
    f.sharing.receive(room, f.message("$question"));
    await f.sharing.tick();
    assert.deepEqual(
        f.calls.map((call) => call.event),
        ["$question"],
    );
    assert.equal(f.roomSends().length, 1);
    // The owner in the DM is the only one whose command applies.
    f.sharing.receive(dm, f.message("$owner-approve", owner, "!clawdia aprovar aaaa0001", false));
    assert.equal(f.store.delegation(f.agent.id, "aaaa0001")?.state, "approved");
});

/** A synthetic GitHub token, assembled at run time so secret scanners do not flag this file. */
const secretToken = ["gh", "p_", "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz"].join("");

/** Files of the store that hold `value`, including the WAL. */
async function storedCopies(folder: string, value: string): Promise<string[]> {
    const found: string[] = [];
    for (const name of ["agents.sqlite", "agents.sqlite-wal"]) {
        const bytes = await readFile(path.join(folder, name)).catch(() => Buffer.alloc(0));
        if (bytes.includes(value)) found.push(name);
    }
    return found;
}

void test("secret barrier: owner controls with a secret, raw or only in the decoded room ID, change no grant", async (t) => {
    const f = await fixture(t);
    const encoded = secretToken.replace("p_", "%70_");
    const bodies: [string, string][] = [
        ["$revoke-link", `!clawdia revogar https://matrix.to/#/!${secretToken}:test`],
        ["$share-id", `!clawdia compartilhar !${secretToken}`],
        // The raw text shows no token; only the canonical ID the parser would store does.
        ["$share-encoded", `!clawdia compartilhar https://matrix.to/#/%21${encoded}:test`],
    ];
    for (const [id, body] of [...bodies, bodies[1]]) f.sharing.receive(dm, f.message(id, owner, body, false));
    await f.sharing.tick();
    assert.deepEqual(f.store.grants(f.agent.id), []);
    assert.deepEqual(f.joins, []);
    assert.deepEqual(
        f.store.database
            .prepare("SELECT event_id,room_id,revision,kind,delivered FROM room_controls ORDER BY rowid")
            .all()
            .map((row) => Object.values(row)),
        bodies.map(([id]) => [id, "", 0, "secret", 1]),
    );
    const warning =
        "Comando ignorado: ele contém o que parece ser um segredo (tipo: token do GitHub). Troque essa credencial.";
    assert.deepEqual(
        f.encrypted.map((event) => [event.room, event.content.body]),
        bodies.map(() => [dm, warning]),
    );
    assert.deepEqual(
        f.store.database
            .prepare("SELECT event_id,scope,room_id,kinds_json FROM secret_blocks ORDER BY rowid")
            .all()
            .map((row) => Object.values(row)),
        bodies.map(([id]) => [id, "command", "", '["github"]']),
    );
    f.store.database.exec("PRAGMA wal_checkpoint(PASSIVE)");
    assert.deepEqual(await storedCopies(f.folder, secretToken), []);
    assert.deepEqual(await storedCopies(f.folder, encoded), []);
    assert.deepEqual(await storedCopies(f.folder, secretToken.slice(4)), []);
});

void test("secret barrier: an owner decision with a secret applies nothing and gets one warning", async (t) => {
    const f = await fixture(
        t,
        false,
        (store, agentId) => new DelegationCommands(agentId, store, "f".repeat(64), async () => {}),
    );
    f.store.claimDelegation({
        agentId: f.agent.id,
        id: "aaaa0001",
        requestEventId: "$turn",
        taskId: "task-1",
        factoryId: "principal",
        factoryHash: "f".repeat(64),
        role: "analista",
        station: "entregar",
        modelTier: "hard",
        argsSha256: "a".repeat(64),
        needsOwner: true,
        preview: "",
        inputsChars: 1,
        evidenceChars: 1,
        maxChildrenPerRequest: 4,
        maxParallelChildren: 2,
    });
    // The same batch processed twice, as after a restart before the sync cursor was saved.
    for (let i = 0; i < 2; i++)
        f.sharing.receive(dm, f.message("$approve", owner, `!clawdia aprovar aaaa0001 ${secretToken}`, false));
    assert.equal(f.store.delegation(f.agent.id, "aaaa0001")?.state, "awaiting_owner");
    assert.deepEqual(
        f.store.database
            .prepare("SELECT event_id,delegation_id,kind FROM delegation_commands")
            .all()
            .map((row) => Object.values(row)),
        [["$approve", "", "invalid"]],
    );
    assert.deepEqual(
        f.store.database
            .prepare("SELECT kind FROM owner_notices WHERE event_id='$approve'")
            .all()
            .map((row) => row.kind),
        ["fixed"],
    );
    assert.deepEqual(f.store.nextOwnerNotice(f.agent.id)?.kind, "request");
    assert.deepEqual(
        Object.values(f.store.database.prepare("SELECT body,answer FROM messages WHERE event_id='$approve'").get()!),
        [
            "",
            "Comando ignorado: ele contém o que parece ser um segredo (tipo: token do GitHub). Troque essa credencial.",
        ],
    );
    assert.equal(f.store.database.prepare("SELECT count(*) AS n FROM secret_blocks").get()?.n, 1);
    f.store.database.exec("PRAGMA wal_checkpoint(PASSIVE)");
    assert.deepEqual(await storedCopies(f.folder, secretToken), []);
});

void test("secret barrier: room turns with a secret in any inspected field are answered without the model", async (t) => {
    const f = await fixture(t);
    await f.activate();
    const turn = (id: string, extra: Record<string, unknown>, body = "Olá"): SharedMessage => {
        const message = f.message(id, peer, body);
        return { ...message, content: { ...message.content, ...extra } };
    };
    f.sharing.receive(room, f.message("$body", peer, `Use esta chave: ${secretToken}`));
    f.sharing.receive(room, turn("$formatted", { formatted_body: `<code>${secretToken}</code>` }));
    f.sharing.receive(
        room,
        turn("$edit", { "m.relates_to": { rel_type: "m.replace" }, "m.new_content": { body: secretToken } }),
    );
    f.sharing.receive(room, turn("$edit-html", { "m.new_content": { formatted_body: `<b>${secretToken}</b>` } }));
    f.sharing.receive(room, turn("$oversized", { formatted_body: "x".repeat(20_001) }));
    f.sharing.receive(room, f.message("$body", peer, `Use esta chave: ${secretToken}`));
    f.sharing.receive(room, f.message("$ok"));
    await f.sharing.tick();
    assert.deepEqual(
        f.calls.map((call) => call.event),
        ["$ok"],
    );
    const warning =
        "Recebi uma mensagem com o que parece ser um segredo (tipo: token do GitHub). Não a li nem a enviei ao modelo. " +
        "A mensagem continua visível a todos os membros: troque essa credencial. Reenvie o pedido sem o valor.";
    assert.deepEqual(
        f.store.database
            .prepare("SELECT event_id,body,answer,state FROM room_turns ORDER BY rowid")
            .all()
            .map((row) => Object.values(row)),
        [
            ...["$body", "$formatted", "$edit", "$edit-html"].map((id) => [
                id,
                "[retida pela barreira de segredo]",
                warning,
                "delivered",
            ]),
            ["$ok", "Olá", "Resposta da sala", "delivered"],
        ],
    );
    assert.deepEqual(
        f.roomSends().map((send) => (send.body as { content: { body: string } }).content.body),
        [warning, warning, warning, warning, "Resposta da sala"],
    );
    f.store.database.exec("PRAGMA wal_checkpoint(PASSIVE)");
    assert.deepEqual(await storedCopies(f.folder, secretToken), []);
});

void test("room typing: renewed while the turn runs; after revocation only false, never a positive signal", async (t) => {
    const f = await fixture(t);
    await f.activate();
    t.mock.timers.enable({ apis: ["setInterval"] });
    const flush = async (): Promise<void> => {
        for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const started = deferred();
    const gate = deferred<string>();
    f.hooks.reply = async () => {
        started.resolve();
        return gate.promise;
    };
    f.sharing.receive(room, f.message("$long"));
    const work = f.sharing.tick();
    // Release the pending reply even when an assertion fails, so closing the fixture never waits for it.
    try {
        await Promise.race([started.promise, work]);
        await flush();
        assert.deepEqual(f.typing, [[room, true]]);
        t.mock.timers.tick(20_000);
        await flush();
        assert.deepEqual(f.typing, [
            [room, true],
            [room, true],
        ]);
        f.command("$revoke", "revogar");
        t.mock.timers.tick(20_000);
        await flush();
    } finally {
        gate.resolve("tarde demais");
    }
    await work;
    await flush();
    assert.deepEqual(f.typing, [
        [room, true],
        [room, true],
        [room, false],
        [room, false],
    ]);
    assert.equal(f.roomSends().length, 0);
});

void test("room typing: a failed audience lookup for typing stops positive signals but never suspends the room", async (t) => {
    const f = await fixture(t);
    await f.activate();
    t.mock.timers.enable({ apis: ["setInterval"] });
    const flush = async (): Promise<void> => {
        for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const started = deferred();
    const gate = deferred<string>();
    f.hooks.reply = async () => {
        started.resolve();
        return gate.promise;
    };
    f.sharing.receive(room, f.message("$transient"));
    const work = f.sharing.tick();
    try {
        await Promise.race([started.promise, work]);
        await flush();
        // Only the room state lookup of the 20 s renewal fails, as a 503 would.
        f.hooks.state = async () => {
            throw new Error("matrix_503");
        };
        t.mock.timers.tick(20_000);
        await flush();
        f.hooks.state = async () => {};
        t.mock.timers.tick(20_000);
        await flush();
    } finally {
        gate.resolve("Resposta da sala");
    }
    await work;
    await flush();
    assert.equal(f.store.grant(f.agent.id, room)?.state, "active");
    assert.equal(
        f.store.database.prepare("SELECT state FROM room_turns WHERE event_id='$transient'").get()?.state,
        "delivered",
    );
    assert.equal(f.roomSends().length, 1);
    assert.deepEqual(f.typing, [
        [room, true],
        [room, false],
        [room, false],
    ]);
});
