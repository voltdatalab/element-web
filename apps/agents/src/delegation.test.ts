/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    AssistantEntry,
    configure,
    Harness,
    type ToolExecutionResult,
    type ConversationRecord,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { loadFactory } from "./FactoryManifest.ts";
import type { ResolvedFactory } from "./factoryTypes.ts";
import { AgentStore } from "./store.ts";
import { PiConversation, conversationInstructions, createConversationRegistry } from "./pi.ts";
import {
    brief,
    childInstructions,
    checkDelegation,
    createDelegationExtension,
    delegationInstructions,
    type DelegationBinding,
} from "./delegation.ts";
import {
    DelegationCommands,
    noticeBody,
    noticeTransaction,
    sendApprovalNotices,
    type ApprovalNotice,
    type NoticeClient,
} from "./DelegationCommands.ts";
import { RoomSharing } from "./RoomSharing.ts";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";
import type { MatrixClient } from "matrix-bot-sdk";
import { setTimeout as sleep } from "node:timers/promises";
import { AgentManager } from "./matrix.ts";
import { AgentMatrixClient } from "./AgentMatrixClient.ts";

/** Render the station-ID fallback for rows without the originating manifest. */
function approvalNotices(
    store: Pick<AgentStore, "awaitingDelegations">,
    agentId: string,
    eventId: string,
): ApprovalNotice[] {
    return store.awaitingDelegations(agentId, eventId).map((row) => ({
        delegationId: row.id,
        transaction: noticeTransaction(eventId, row.id),
        body: noticeBody(row),
    }));
}

const FACTORIES = path.join(import.meta.dirname, "factories");
const DESCRIPTION = "PARENT_DESCRIPTION_SENTINEL coordena a factory.";
const args = (overrides: Record<string, unknown> = {}) => ({
    role: "analista",
    station: "executar",
    objective: "Resumir o material público",
    inputs: ["Material público A"],
    evidence: "Lista de fontes",
    ...overrides,
});
const delegateCall = (overrides: Record<string, unknown> = {}) =>
    fauxAssistantMessage(fauxToolCall("delegate", args(overrides)), { stopReason: "toolUse" });

function output(value: string, isError = false): ToolExecutionResult {
    return { output: [{ type: "text", text: value }], ...(isError ? { isError } : {}) };
}

/** A refusal for the model: a stable code and nothing created. */
function refused(code: string): ToolExecutionResult {
    return output(`delegation_refused ${code}`, true);
}

/** A child that ran and ended without a usable answer. */
function failed(code: string): ToolExecutionResult {
    return output(`delegation_failed ${code}`, true);
}

/** Compatibility fixture for the original task-owned Pi layout, not a service execution path. */
function legacyRunner(binding: () => DelegationBinding): NonNullable<DelegationBinding["runChild"]> {
    return async (id, args, role, api, context) => {
        const { agentId, store, factory } = binding();
        const delegation = { id };
        const abortChildren = async (): Promise<void> => {
            const owned = await api.commit((tx) => tx.scanConversations({ ownerTaskId: api.taskId }, 1), context);
            for (const item of owned.items) await (await api.conversation(item.id, context))?.abort(context);
        };
        // The store, not the in-memory abort, decides whether a child's work may still reach the model.
        const stopped = (id: string): "delegation_aborted" | "factory_changed" | undefined => {
            const state = store.delegation(agentId, id)?.state;
            if (state === "aborted") return "delegation_aborted";
            if (state === "refused") return "factory_changed";
            return undefined;
        };
        const model = (await api.agent(context)).model;
        const child = await api.commit(async (tx) => {
            // The ownership index remembers the child, so a rerun after a restart reuses it.
            const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
            if (existing !== undefined) return existing.id;
            const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
            // A task-owned conversation starts as a copy of the DM's agent; replace everything it must not keep.
            await configure(tx, created.id, {
                ...(model ? { model } : {}),
                extensions: [],
                tools: null,
                modelTools: null,
                instructions: childInstructions(args.role, role),
                maxTurns: factory.limits.max_child_turns,
            });
            return created.id;
        }, context);
        store.delegationChild(agentId, delegation.id, String(child));
        const before = stopped(delegation.id);
        if (before) {
            await abortChildren();
            return refused(before);
        }
        const handle = (await api.conversation(child, context))!;
        const submitted = await handle.submit(
            { type: "input", content: brief(args), requestId: `delegate:${api.taskId}` },
            context,
        );
        const settled = await submitted.wait(context);
        const answer =
            settled.status === "done" && settled.type === "input"
                ? await api.commit((tx) => tx.entry(AssistantEntry, settled.answer), context)
                : undefined;
        const content = (answer?.model ?? [])
            .map((message) =>
                message.role === "assistant"
                    ? message.content
                          .filter((part) => part.type === "text")
                          .map((part) => part.text)
                          .join("")
                    : "",
            )
            .filter(Boolean)
            .join("\n");
        // A transition that did not happen means the owner cancelled meanwhile: the child's text is dropped.
        if (!store.finishDelegation(agentId, delegation.id, content ? "done" : "failed")) {
            const after = stopped(delegation.id);
            if (after) {
                await abortChildren();
                return refused(after);
            }
        }
        if (settled.status !== "done" || settled.type !== "input") {
            return failed(`child_unanswered ${settled.status === "unanswered" ? settled.reason : "unknown"}`);
        }
        return content ? output(content) : failed("child_answer_empty");
    };
}

/** Real Harness, real SQLite files and the faux model; the DM conversation opened as `PiConversation.open` does. */
async function fixture(
    t: TestContext,
    factory?: ResolvedFactory,
    wrap?: (store: AgentStore) => DelegationBinding["store"],
) {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-delegation-"));
    let store = new AgentStore(path.join(dir, "agents.sqlite"));
    const agent = store.create("@owner:test", "key", "Orquestrador", DESCRIPTION);
    mkdirSync(path.join(dir, agent.id));
    let binding: DelegationBinding = {
        agentId: agent.id,
        factory: factory ?? (await loadFactory(FACTORIES, "principal")),
        store: wrap ? wrap(store) : store,
        runChild: legacyRunner(() => binding),
    };
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    let harness: Harness | undefined;
    const open = async () => {
        harness = await Harness.open(
            await openNodeSqliteStorage(path.join(dir, agent.id, "pi.sqlite")),
            { models, registry: createConversationRegistry(undefined, binding) },
            BACKGROUND_CONTEXT,
        );
        await harness.root(BACKGROUND_CONTEXT, {
            agent: {
                model: { provider: "faux", modelId: "faux-1" },
                instructions: conversationInstructions("Orquestrador", DESCRIPTION, false, binding.factory),
                maxTurns: 4,
            },
        });
        harness.resume();
        return new PiConversation(harness);
    };
    const conversation = await open();
    t.after(async () => {
        await harness?.close(BACKGROUND_CONTEXT);
        store.close();
        rmSync(dir, { recursive: true, force: true });
    });
    return {
        dir,
        get store() {
            return store;
        },
        reopenStore: () => {
            store.close();
            store = new AgentStore(path.join(dir, "agents.sqlite"));
            binding = { ...binding, store };
        },
        agent,
        faux,
        get binding() {
            return binding;
        },
        conversation,
        get harness() {
            return harness!;
        },
        /** Close and reopen the Harness; a factory argument stands for manifests changed across the restart. */
        reopen: async (changed?: ResolvedFactory) => {
            await harness!.close(BACKGROUND_CONTEXT);
            if (changed) binding = { ...binding, factory: changed };
            return open();
        },
        /** Every conversation the DM's tool calls own: the children. */
        children: async (): Promise<readonly ConversationRecord[]> => {
            const root = await harness!.root(BACKGROUND_CONTEXT);
            return (
                await harness!.commit(
                    (tx) => tx.scanConversations({ ownerConversationId: root.id }, 50),
                    BACKGROUND_CONTEXT,
                )
            ).items;
        },
        /** The text of every tool result the DM transcript holds for `delegate`. */
        toolResults: async (): Promise<string[]> => {
            const root = await harness!.root(BACKGROUND_CONTEXT);
            const view = await root.context(BACKGROUND_CONTEXT);
            return view.messages
                .filter((message) => message.role === "toolResult" && message.toolName === "delegate")
                .map((message) =>
                    message.role === "toolResult"
                        ? message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
                        : "",
                );
        },
    };
}

void test("criterion 2: the child sees only the brief, has no tools and none of the parent's instructions", async (t) => {
    const f = await fixture(t);
    f.faux.setResponses([fauxAssistantMessage("Anotado.")]);
    assert.equal(await f.conversation.reply("$private", "PRIVATE_SENTINEL guarde isto"), "Anotado.");
    const seen: string[] = [];
    f.faux.setResponses([
        delegateCall(),
        (context) => {
            seen.push(JSON.stringify(context));
            return fauxAssistantMessage("RESULTADO_FILHO com fontes");
        },
        (context) => {
            assert.ok(JSON.stringify(context).includes("RESULTADO_FILHO"));
            return fauxAssistantMessage("Pronto");
        },
    ]);
    assert.equal(await f.conversation.reply("$ask", "Peça ao analista um resumo"), "Pronto");
    assert.equal(seen.length, 1);
    assert.ok(!seen[0].includes("PRIVATE_SENTINEL"), "child saw the DM history");
    assert.ok(!seen[0].includes("PARENT_DESCRIPTION_SENTINEL"), "child saw the parent's instructions");
    assert.ok(seen[0].includes("Resumir o material público"), "child did not get the brief");
    // The child's only input is exactly the brief the service serialized; nothing else is appended.
    const childInput = (JSON.parse(seen[0]) as { messages: { role: string; content: unknown }[] }).messages.filter(
        (message) => message.role === "user",
    );
    assert.equal(childInput.length, 1);
    const content = childInput[0].content;
    const text =
        typeof content === "string" ? content : (content as { text: string }[]).map((part) => part.text).join("");
    assert.equal(
        text,
        `Delegated task brief (JSON):\n${JSON.stringify(
            {
                role: "analista",
                station: "executar",
                objective: "Resumir o material público",
                inputs: ["Material público A"],
                evidence: "Lista de fontes",
            },
            null,
            2,
        )}`,
    );
    const children = await f.children();
    assert.equal(children.length, 1);
    const child = (await f.harness.conversation(children[0].id, BACKGROUND_CONTEXT))!;
    const agent = await child.agent(BACKGROUND_CONTEXT);
    assert.equal(agent.tools.length, 0);
    assert.equal(agent.extensions.length, 0);
    assert.equal(agent.maxTurns, f.binding.factory.limits.max_child_turns);
    assert.ok(!agent.instructions?.includes("PARENT_DESCRIPTION_SENTINEL"));
    assert.ok(agent.instructions?.includes(f.binding.factory.roles.analista.purpose));
    assert.deepEqual(agent.model, { provider: "faux", modelId: "faux-1" });
    const rows = f.store.delegations(f.agent.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, "done");
    assert.equal(rows[0].request_event_id, "$ask");
    assert.equal(rows[0].factory_hash, f.binding.factory.hash);
    assert.equal(rows[0].model_tier, "hard");
    assert.equal(rows[0].child_conversation_id, String(children[0].id));
    assert.deepEqual(await f.toolResults(), ["RESULTADO_FILHO com fontes"]);
});

async function refusedInOneTurn(t: TestContext, call: Record<string, unknown>, factory?: ResolvedFactory) {
    const f = await fixture(t, factory);
    f.faux.setResponses([delegateCall(call), fauxAssistantMessage("Entendido.")]);
    assert.equal(await f.conversation.reply("$ask", "Delegue"), "Entendido.");
    return f;
}

void test("criterion 1: roles, kinds, isolation and stations outside the manifest are refused and create nothing", async (t) => {
    const cases: [Record<string, unknown>, string][] = [
        [{ role: "inexistente" }, "unknown_role"],
        [{ role: "constructor" }, "unknown_role"],
        [{ role: "infra" }, "persistent_not_supported"],
        [{ role: "executor" }, "isolation_unavailable"],
        [{ station: "inexistente" }, "unknown_station"],
        [{ station: "toString" }, "unknown_station"],
    ];
    for (const [call, code] of cases) {
        const f = await refusedInOneTurn(t, call);
        assert.deepEqual(await f.toolResults(), [`delegation_refused ${code}`], code);
        assert.equal((await f.children()).length, 0, code);
        assert.deepEqual(f.store.delegations(f.agent.id), [], code);
        assert.equal(f.faux.state.callCount, 2, code);
    }
});

void test("criterion 1: the per-request and parallel limits refuse an extra child", async (t) => {
    const principal = await loadFactory(FACTORIES, "principal");
    const one = {
        ...principal,
        limits: { ...principal.limits, max_children_per_request: 1, max_parallel_children: 1 },
    };
    const f = await fixture(t, one);
    f.faux.setResponses([
        delegateCall(),
        fauxAssistantMessage("primeiro"),
        delegateCall({ objective: "Outro pedaço" }),
        fauxAssistantMessage("Feito."),
    ]);
    assert.equal(await f.conversation.reply("$ask", "Delegue duas vezes"), "Feito.");
    assert.deepEqual(await f.toolResults(), ["primeiro", "delegation_refused max_children_per_request"]);
    assert.equal((await f.children()).length, 1);
    assert.equal(f.store.delegations(f.agent.id).length, 1);
    // A child still running for another turn holds the only parallel slot.
    f.store.claimDelegation({
        ...f.store.delegations(f.agent.id)[0],
        agentId: f.agent.id,
        id: "orphan01",
        requestEventId: "$other",
        taskId: "orphan-task",
        factoryId: "principal",
        factoryHash: one.hash,
        modelTier: "hard",
        argsSha256: "0".repeat(64),
        inputsChars: 1,
        evidenceChars: 1,
        needsOwner: false,
        maxChildrenPerRequest: 1,
        maxParallelChildren: 1,
    });
    f.faux.setResponses([delegateCall({ objective: "Terceiro" }), fauxAssistantMessage("Aguardo.")]);
    assert.equal(await f.conversation.reply("$next", "Mais um"), "Aguardo.");
    assert.equal((await f.toolResults()).at(-1), "delegation_refused max_parallel_children");
    assert.equal((await f.children()).length, 1);
    assert.equal(f.store.delegations(f.agent.id).length, 2);
});

void test("a child that tries to delegate has no such tool and nothing nests", async (t) => {
    const f = await fixture(t);
    const childSaw: string[] = [];
    f.faux.setResponses([
        delegateCall(),
        fauxAssistantMessage(fauxToolCall("delegate", args({ objective: "Neto" })), { stopReason: "toolUse" }),
        (context) => {
            childSaw.push(JSON.stringify(context));
            return fauxAssistantMessage("Sem ferramenta, segue o resultado.");
        },
        fauxAssistantMessage("Pronto."),
    ]);
    assert.equal(await f.conversation.reply("$ask", "Delegue"), "Pronto.");
    assert.deepEqual(await f.toolResults(), ["Sem ferramenta, segue o resultado."]);
    assert.equal((await f.children()).length, 1);
    assert.equal(f.store.delegations(f.agent.id).length, 1);
    const child = (await f.children())[0];
    const nested = await f.harness.commit(
        (tx) => tx.scanConversations({ ownerConversationId: child.id }, 10),
        BACKGROUND_CONTEXT,
    );
    assert.equal(nested.items.length, 0);
    assert.ok(!childSaw[0].includes("delegation_refused"), "the child reached the service policy");
});

void test("the service rechecks depth and arguments itself, in the documented order", async () => {
    const factory = await loadFactory(FACTORIES, "principal");
    assert.deepEqual(checkDelegation(factory, args({ role: "infra" }), 2), { ok: false, code: "depth_exceeded" });
    for (const bad of [
        args({ objective: "x".repeat(2001) }),
        args({ inputs: "texto" }),
        args({ inputs: Array.from({ length: 9 }, () => "x") }),
        args({ evidence: "" }),
        { ...args(), extra: 1 },
        null,
    ]) {
        assert.deepEqual(checkDelegation(factory, bad, 1), { ok: false, code: "invalid_arguments" });
    }
    assert.deepEqual(checkDelegation(factory, args({ role: "infra", station: "inexistente" }), 1), {
        ok: false,
        code: "persistent_not_supported",
    });
    assert.deepEqual(checkDelegation(factory, args({ role: "executor", station: "inexistente" }), 1), {
        ok: false,
        code: "isolation_unavailable",
    });
    const entregar = checkDelegation(factory, args({ station: "entregar" }), 1);
    assert.ok(entregar.ok && entregar.needsOwner);
    const executar = checkDelegation(factory, args(), 1);
    assert.ok(executar.ok && !executar.needsOwner);
});

/** A faux response that blocks until its request is aborted, and reports when it started. */
function blocking() {
    let entered!: () => void;
    const started = new Promise<void>((done) => {
        entered = done;
    });
    const respond = async (_context: unknown, options?: { signal?: AbortSignal }) => {
        entered();
        await new Promise<void>((_resolve, reject) => {
            const signal = options!.signal!;
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            if (signal.aborted) reject(signal.reason);
        });
        return fauxAssistantMessage("must not finish");
    };
    return { started, respond };
}

void test("criterion 3: replaying the same Matrix event delivers the first result without a second child", async (t) => {
    const f = await fixture(t);
    f.faux.setResponses([delegateCall(), fauxAssistantMessage("RESULTADO"), fauxAssistantMessage("Pronto")]);
    assert.equal(await f.conversation.reply("$ask", "Delegue"), "Pronto");
    const calls = f.faux.state.callCount;
    assert.equal(await f.conversation.reply("$ask", "Delegue"), "Pronto");
    assert.equal(f.faux.state.callCount, calls);
    assert.equal((await f.children()).length, 1);
    assert.equal(f.store.delegations(f.agent.id).length, 1);
    assert.deepEqual(await f.toolResults(), ["RESULTADO"]);
});

void test(
    "criterion 3: a restart while waiting for the child resumes the same child and call",
    { timeout: 20_000 },
    async (t) => {
        const f = await fixture(t);
        const child = blocking();
        f.faux.setResponses([
            delegateCall(),
            child.respond,
            fauxAssistantMessage("RESULTADO depois do reinício"),
            fauxAssistantMessage("Pronto"),
        ]);
        const first = f.conversation.reply("$ask", "Delegue").then(
            () => "answered",
            () => "interrupted",
        );
        await child.started;
        const reopened = await f.reopen();
        assert.equal(await first, "interrupted");
        assert.equal(await reopened.reply("$ask", "Delegue"), "Pronto");
        assert.equal((await f.children()).length, 1);
        const rows = f.store.delegations(f.agent.id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].state, "done");
        assert.deepEqual(await f.toolResults(), ["RESULTADO depois do reinício"]);
        assert.equal(f.faux.state.callCount, 4);
    },
);

void test("criterion 4: a delegation that needs the owner waits for the DM command, once per event", async (t) => {
    const f = await fixture(t);
    const commands = new DelegationCommands(f.agent.id, f.store, f.binding.factory.hash, async () =>
        assert.fail("nothing to abort"),
    );
    f.faux.setResponses([delegateCall({ station: "entregar" }), fauxAssistantMessage("Aguardando o dono.")]);
    assert.equal(await f.conversation.reply("$ask", "Entregue o relatório"), "Aguardando o dono.");
    const [row] = f.store.delegations(f.agent.id);
    assert.equal(row.state, "awaiting_owner");
    assert.match(row.id, /^[a-f0-9]{8}$/);
    assert.deepEqual(await f.toolResults(), [`pending_owner_approval ${row.id}`]);
    assert.equal((await f.children()).length, 0);
    const action = f.binding.factory.stations.find((station) => station.id === row.station)?.do;
    assert.equal(
        noticeBody(row, action),
        `Delegação ${row.id}. Papel: analista. Estação: entregar. Ação: ` +
            "Publicar, gastar ou agir fora do sistema só depois do OK do dono. Mostrar antes o que sai e para onde. " +
            `Só o dono decide. Envie !clawdia aprovar ${row.id} ou !clawdia recusar ${row.id}.`,
    );
    assert.deepEqual(approvalNotices(f.store, f.agent.id, "$ask"), [
        {
            delegationId: row.id,
            transaction: noticeTransaction("$ask", row.id),
            body:
                `Delegação ${row.id}. Papel: analista. Estação: entregar. Ação: executar a estação entregar. ` +
                `Só o dono decide. Envie !clawdia aprovar ${row.id} ou !clawdia recusar ${row.id}.`,
        },
    ]);
    // The approval command is applied once per Matrix event, however often the event is replayed.
    assert.equal(commands.handle("$approve", `!clawdia aprovar ${row.id}`), true);
    assert.equal(commands.handle("$approve", `!clawdia aprovar ${row.id}`), true);
    assert.deepEqual(approvalNotices(f.store, f.agent.id, "$ask"), []);
    const pending = f.store.pending(f.agent.id).map((message) => ({ ...message }));
    assert.deepEqual(pending, [
        {
            event_id: "$approve",
            body: `O dono aprovou a delegação ${row.id}.`,
            answer: null,
        },
    ]);
    f.faux.setResponses([
        delegateCall({ station: "entregar" }),
        fauxAssistantMessage("RESULTADO aprovado"),
        fauxAssistantMessage("Entregue."),
    ]);
    assert.equal(await f.conversation.reply("$approve", pending[0].body), "Entregue.");
    const calls = f.faux.state.callCount;
    // The same approval event again: no new turn, no second child.
    assert.equal(commands.handle("$approve", `!clawdia aprovar ${row.id}`), true);
    assert.equal(await f.conversation.reply("$approve", pending[0].body), "Entregue.");
    assert.equal(f.faux.state.callCount, calls);
    assert.equal((await f.children()).length, 1);
    const rows = f.store.delegations(f.agent.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, "done");
    assert.equal(rows[0].approval_event_id, "$approve");
    // A later approval event finds nothing awaiting and gets a fixed answer, never a model turn.
    assert.equal(commands.handle("$late", `!clawdia aprovar ${row.id}`), true);
    assert.deepEqual(
        f.store
            .pending(f.agent.id)
            .filter((message) => message.event_id === "$late")
            .map((message) => message.answer),
        ["Nenhuma decisão aplicada. ID inválido ou pedido já decidido. Confira o ID exato no aviso."],
    );
    assert.equal(commands.handle("$other", "!clawdia aprovar"), true);
    assert.equal(commands.handle("$other", "!clawdia compartilhar !room:test"), false);
});

void test("criterion 4: a different argument set is a new delegation that waits again, outside the approval turn", async (t) => {
    const f = await fixture(t);
    const commands = new DelegationCommands(f.agent.id, f.store, f.binding.factory.hash, async () => {});
    f.faux.setResponses([delegateCall({ station: "entregar" }), fauxAssistantMessage("Aguardando.")]);
    await f.conversation.reply("$ask", "Entregue");
    const [row] = f.store.delegations(f.agent.id);
    commands.handle("$approve", `!clawdia aprovar ${row.id}`);
    // The approval turn itself accepts only the approved arguments (round 3, F1).
    f.faux.setResponses([
        delegateCall({ station: "entregar", objective: "Outro objetivo" }),
        fauxAssistantMessage("Não pode."),
    ]);
    await f.conversation.reply("$approve", "aprovado");
    assert.equal((await f.toolResults()).at(-1), "delegation_refused approval_turn_only");
    f.faux.setResponses([
        delegateCall({ station: "entregar", objective: "Outro objetivo" }),
        fauxAssistantMessage("Aguardando de novo."),
    ]);
    await f.conversation.reply("$later", "Entregue outro");
    assert.equal((await f.children()).length, 0);
    const rows = f.store.delegations(f.agent.id);
    assert.deepEqual(
        rows.map((item) => item.state),
        ["approved", "awaiting_owner"],
    );
    assert.match((await f.toolResults()).at(-1)!, /^pending_owner_approval [a-f0-9]{8}$/);
});

void test(
    "criterion 5: the owner's cancel aborts the child in flight and it never resumes",
    { timeout: 20_000 },
    async (t) => {
        const f = await fixture(t);
        let conversation = f.conversation;
        const commands = new DelegationCommands(f.agent.id, f.store, f.binding.factory.hash, () =>
            conversation.abort(),
        );
        const child = blocking();
        f.faux.setResponses([delegateCall(), child.respond, fauxAssistantMessage("NUNCA_USAR")]);
        const outcome = f.conversation.reply("$ask", "Delegue").then(
            () => "answered",
            (error: Error) => error.message,
        );
        await child.started;
        const [row] = f.store.delegations(f.agent.id);
        assert.equal(row.state, "running");
        assert.equal(commands.handle("$cancel", `!clawdia cancelar ${row.id}`), true);
        assert.equal(await outcome, "model_turn_failed");
        assert.equal(f.store.delegation(f.agent.id, row.id)?.state, "aborted");
        assert.equal(f.faux.state.callCount, 2);
        const children = await f.children();
        assert.equal(children.length, 1);
        const settled = await f.harness.commit(
            (tx) =>
                tx.submissionByRequest(children[0].id, `delegate:${f.store.delegation(f.agent.id, row.id)!.task_id}`),
            BACKGROUND_CONTEXT,
        );
        assert.equal(settled?.status, "unanswered");
        assert.deepEqual(
            f.store.pending(f.agent.id).map((message) => [message.event_id, message.answer]),
            [["$cancel", `Delegação ${row.id} cancelada.`]],
        );
        // Neither a restart nor a later approval brings it back.
        conversation = await f.reopen();
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(f.faux.state.callCount, 2);
        assert.equal(commands.handle("$approve", `!clawdia aprovar ${row.id}`), true);
        assert.equal(f.store.delegation(f.agent.id, row.id)?.state, "aborted");
        assert.equal((await f.children()).length, 1);
    },
);

void test("criterion 6: without a binding the conversation keeps today's tools and instructions", async (t) => {
    const today = "Your name is Nome. Desc Reply in the user's language. ";
    assert.equal(conversationInstructions("Nome", "Desc", false), today);
    assert.equal(
        conversationInstructions("Nome", "Desc", true),
        today +
            "Use the provided tools for all files and machine operations. Never claim a file was created or read without a successful tool result. File tools automatically attach the actual file to the DM. Your workspace is private to you and persists across machine restarts.",
    );
    const names = (registry: ReturnType<typeof createConversationRegistry>) =>
        registry
            .snapshot()
            .tools()
            .map((entry) => entry.tool.name);
    assert.deepEqual(names(createConversationRegistry()), []);
    const workspace = { machine: {} as FirecrackerMachine, record: () => {} };
    assert.deepEqual(names(createConversationRegistry(workspace)), ["write_file", "read_file", "restart_machine"]);
    const f = await fixture(t);
    assert.deepEqual(names(createConversationRegistry(workspace, f.binding)), [
        "write_file",
        "read_file",
        "restart_machine",
        "delegate",
    ]);
    // The real opening path, with a test-only key and no network: the option alone decides whether `delegate` exists.
    const saved = { key: process.env.OPENAI_API_KEY, provider: process.env.PI_PROVIDER };
    process.env.OPENAI_API_KEY = "test-only-api-key";
    delete process.env.PI_PROVIDER;
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-open-"));
    t.after(() => {
        if (saved.key === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = saved.key;
        if (saved.provider !== undefined) process.env.PI_PROVIDER = saved.provider;
        rmSync(dir, { recursive: true, force: true });
    });
    for (const [file, binding, expected] of [
        ["off.sqlite", undefined, []],
        ["on.sqlite", f.binding, ["delegate"]],
    ] as const) {
        const conversation = await PiConversation.open(
            path.join(dir, file),
            "Nome",
            "Desc",
            "gpt-6.1-sol",
            undefined,
            undefined,
            binding
                ? () => {
                      const models = createModels();
                      models.setProvider(
                          fauxProvider({ provider: "openai-codex", models: [{ id: "gpt-6.1-sol" }] }).provider,
                      );
                      return { models, provider: "openai-codex" };
                  }
                : undefined,
            undefined,
            binding,
        );
        try {
            // Read through the private Harness: PiConversation exposes no agent view and this test needs the real one.
            const harness = (conversation as unknown as { harness: Harness }).harness;
            const agent = await (await harness.root(BACKGROUND_CONTEXT)).agent(BACKGROUND_CONTEXT);
            assert.deepEqual(
                agent.tools.map((tool) => tool.name),
                expected,
            );
            assert.equal(agent.instructions?.includes("delegate"), binding !== undefined);
        } finally {
            await conversation.close();
        }
    }
});

void test("delegation commands reach the store only from the owner in the DM, before room controls", async (t) => {
    const f = await fixture(t);
    f.store.room(f.agent.id, "!dm:test");
    const agent = f.store.get(f.agent.id)!;
    const config = { serverName: "test", stateDir: path.join(tmpdir(), "unused"), model: "faux-1" };
    const commands = new DelegationCommands(agent.id, f.store, f.binding.factory.hash, async () => {});
    const sharing = new RoomSharing(agent, {} as MatrixClient, f.store, config, undefined, commands);
    const message = (id: string, sender: string, body: string) => ({
        event_id: id,
        sender,
        type: "m.room.message",
        content: { msgtype: "m.text", body },
    });
    sharing.receive("!dm:test", message("$forged", "@b:test", "!clawdia aprovar abcd1234"));
    sharing.receive("!other:test", message("$room", "@owner:test", "!clawdia aprovar abcd1234"));
    assert.deepEqual(f.store.pending(agent.id), []);
    sharing.receive("!dm:test", message("$approve", "@owner:test", "!clawdia aprovar abcd1234"));
    sharing.receive("!dm:test", message("$help", "@owner:test", "!clawdia aprovar"));
    assert.deepEqual(
        f.store.pending(agent.id).map((row) => row.event_id),
        ["$approve", "$help"],
    );
    assert.deepEqual(f.store.controls(agent.id), []);
    await sharing.close();
});

void test("a child that ends without an answer fails the call with its reason and is not retried", async (t) => {
    const principal = await loadFactory(FACTORIES, "principal");
    const f = await fixture(t, { ...principal, limits: { ...principal.limits, max_child_turns: 1 } });
    f.faux.setResponses([
        delegateCall(),
        fauxAssistantMessage(fauxToolCall("delegate", args()), { stopReason: "toolUse" }),
        fauxAssistantMessage("Não deu."),
    ]);
    assert.equal(await f.conversation.reply("$ask", "Delegue"), "Não deu.");
    assert.deepEqual(await f.toolResults(), ["delegation_failed child_unanswered turn_limit"]);
    assert.equal(f.store.delegations(f.agent.id)[0].state, "failed");
});

void test("a turn without a Matrix event id is refused before anything is recorded", async (t) => {
    const f = await fixture(t);
    f.faux.setResponses([delegateCall(), fauxAssistantMessage("Ok.")]);
    const root = await f.harness.root(BACKGROUND_CONTEXT);
    await (await root.submit({ type: "input", content: "Delegue" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    assert.deepEqual(await f.toolResults(), ["delegation_refused turn_unknown"]);
    assert.deepEqual(f.store.delegations(f.agent.id), []);
    assert.equal((await f.children()).length, 0);
});

void test("round 2: a station that names a role accepts only that role", async (t) => {
    const factory = await loadFactory(FACTORIES, "principal");
    assert.deepEqual(checkDelegation(factory, args({ station: "revisar" }), 1), {
        ok: false,
        code: "role_station_mismatch",
    });
    // The role checks come first, so an executor is already refused for its isolation.
    assert.deepEqual(checkDelegation(factory, args({ station: "revisar", role: "executor" }), 1), {
        ok: false,
        code: "isolation_unavailable",
    });
    assert.ok(checkDelegation(factory, args({ station: "revisar", role: "revisor" }), 1).ok);
    assert.ok(checkDelegation(factory, args({ station: "executar", role: "revisor" }), 1).ok);
    for (const [role, code] of [
        ["analista", "role_station_mismatch"],
        ["executor", "isolation_unavailable"],
    ]) {
        const f = await refusedInOneTurn(t, { station: "revisar", role });
        assert.deepEqual(await f.toolResults(), [`delegation_refused ${code}`]);
        assert.equal((await f.children()).length, 0);
        assert.deepEqual(f.store.delegations(f.agent.id), []);
    }
    const f = await fixture(t);
    f.faux.setResponses([
        delegateCall({ station: "revisar", role: "revisor" }),
        fauxAssistantMessage("Revisão feita."),
        fauxAssistantMessage("Pronto."),
    ]);
    assert.equal(await f.conversation.reply("$ask", "Revise"), "Pronto.");
    assert.deepEqual(await f.toolResults(), ["Revisão feita."]);
    assert.equal((await f.children()).length, 1);
    assert.equal(f.store.delegations(f.agent.id)[0].role, "revisor");
});

/** Blocks a child request until it is aborted; answers the DM conversation with a fixed text. */
function childBlocksParentAnswers(parentAnswer: string) {
    let entered!: () => void;
    const started = new Promise<void>((done) => {
        entered = done;
    });
    let childCalls = 0;
    const respond = async (context: unknown, options?: { signal?: AbortSignal }) => {
        if (!JSON.stringify(context).includes("You are a temporary specialist"))
            return fauxAssistantMessage(parentAnswer);
        childCalls += 1;
        entered();
        await new Promise<void>((_resolve, reject) => {
            const signal = options!.signal!;
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            if (signal.aborted) reject(signal.reason);
        });
        return fauxAssistantMessage("must not finish");
    };
    return {
        started,
        respond,
        get childCalls() {
            return childCalls;
        },
    };
}

void test(
    "round 2: a running child is not continued under a factory that changed across a restart",
    { timeout: 20_000 },
    async (t) => {
        const f = await fixture(t);
        const script = childBlocksParentAnswers("Parou.");
        f.faux.setResponses([delegateCall(), script.respond, script.respond, script.respond]);
        const first = f.conversation.reply("$ask", "Delegue").then(
            () => "answered",
            () => "interrupted",
        );
        await script.started;
        const changed = { ...f.binding.factory, hash: "0".repeat(64) };
        const reopened = await f.reopen(changed);
        assert.equal(await first, "interrupted");
        assert.equal(await reopened.reply("$ask", "Delegue"), "Parou.");
        assert.deepEqual(await f.toolResults(), ["delegation_refused factory_changed"]);
        const [row] = f.store.delegations(f.agent.id);
        assert.equal(row.state, "refused");
        assert.equal(row.refusal, "factory_changed");
        const children = await f.children();
        assert.equal(children.length, 1);
        const settled = await f.harness.commit(
            (tx) => tx.submissionByRequest(children[0].id, `delegate:${row.task_id}`),
            BACKGROUND_CONTEXT,
        );
        assert.equal(settled?.status, "unanswered");
    },
);

void test("round 2: an approval given under one factory version is not used under another", async (t) => {
    const f = await fixture(t);
    const commands = new DelegationCommands(f.agent.id, f.store, f.binding.factory.hash, async () => {});
    f.faux.setResponses([delegateCall({ station: "entregar" }), fauxAssistantMessage("Aguardando.")]);
    await f.conversation.reply("$ask", "Entregue");
    const [row] = f.store.delegations(f.agent.id);
    commands.handle("$approve", `!clawdia aprovar ${row.id}`);
    const conversation = await f.reopen({ ...f.binding.factory, hash: "1".repeat(64) });
    f.faux.setResponses([delegateCall({ station: "entregar" }), fauxAssistantMessage("Não executado.")]);
    assert.equal(await conversation.reply("$approve", "aprovado"), "Não executado.");
    assert.equal((await f.toolResults()).at(-1), "delegation_refused factory_changed");
    assert.equal((await f.children()).length, 0);
    assert.equal(f.store.delegation(f.agent.id, row.id)?.state, "refused");
    assert.equal(f.store.delegation(f.agent.id, row.id)?.refusal, "factory_changed");
    assert.equal(f.store.delegations(f.agent.id).length, 1);
});

void test("round 3 F1: the approval turn only resumes the approved delegation and opens no new quota", async (t) => {
    const principal = await loadFactory(FACTORIES, "principal");
    const one = {
        ...principal,
        limits: { ...principal.limits, max_children_per_request: 1, max_parallel_children: 1 },
    };
    const f = await fixture(t, one);
    const commands = new DelegationCommands(f.agent.id, f.store, one.hash, async () => {});
    f.faux.setResponses([
        delegateCall({ station: "entregar" }),
        delegateCall({ objective: "Outro trabalho" }),
        fauxAssistantMessage("aguardando"),
    ]);
    await f.conversation.reply("$m1", "faça");
    const [row] = f.store.delegations(f.agent.id);
    commands.handle("$approve", `!clawdia aprovar ${row.id}`);
    f.faux.setResponses([
        delegateCall({ station: "entregar" }),
        fauxAssistantMessage("R1"),
        delegateCall({ objective: "Outro trabalho sem dono" }),
        fauxAssistantMessage("fim"),
    ]);
    assert.equal(await f.conversation.reply("$approve", "O dono aprovou"), "fim");
    assert.deepEqual(await f.toolResults(), [
        `pending_owner_approval ${row.id}`,
        "delegation_refused max_children_per_request",
        "R1",
        "delegation_refused approval_turn_only",
    ]);
    assert.equal((await f.children()).length, 1);
    assert.deepEqual(
        f.store.delegations(f.agent.id).map((item) => [item.request_event_id, item.state]),
        [["$m1", "done"]],
    );
});

void test(
    "round 3 F2a: a cancel whose in-memory abort fails still keeps the child's answer from the parent",
    { timeout: 20_000 },
    async (t) => {
        const f = await fixture(t);
        let release!: () => void;
        let entered!: () => void;
        const started = new Promise<void>((done) => {
            entered = done;
        });
        const gate = new Promise<void>((done) => {
            release = done;
        });
        let parentSaw = "";
        f.faux.setResponses([
            delegateCall(),
            async () => {
                entered();
                await gate;
                return fauxAssistantMessage("CHILD_RESULT_AFTER_CANCEL");
            },
            (context) => {
                parentSaw = JSON.stringify(context);
                return fauxAssistantMessage("parent answer");
            },
        ]);
        const first = f.conversation.reply("$ask", "Delegue");
        await started;
        const [row] = f.store.delegations(f.agent.id);
        const commands = new DelegationCommands(f.agent.id, f.store, f.binding.factory.hash, async () => {
            throw new Error("abort failed");
        });
        commands.handle("$cancel", `!clawdia cancelar ${row.id}`);
        release();
        assert.equal(await first, "parent answer");
        assert.ok(!parentSaw.includes("CHILD_RESULT_AFTER_CANCEL"), "the parent saw the cancelled child's answer");
        assert.deepEqual(await f.toolResults(), ["delegation_refused delegation_aborted"]);
        assert.equal(f.store.delegation(f.agent.id, row.id)?.state, "aborted");
    },
);

void test(
    "round 3 F2c: a cancel stored before a crash aborts the resumed child after the restart",
    { timeout: 20_000 },
    async (t) => {
        const f = await fixture(t);
        const script = childBlocksParentAnswers("parent fim");
        f.faux.setResponses([delegateCall(), script.respond, script.respond, script.respond, script.respond]);
        const first = f.conversation.reply("$ask", "Delegue").then(
            () => "answered",
            () => "interrupted",
        );
        await script.started;
        const [row] = f.store.delegations(f.agent.id);
        // The cancel commits, but the process dies before the in-memory abort runs.
        new DelegationCommands(f.agent.id, f.store, f.binding.factory.hash, async () => {}).handle(
            "$cancel",
            `!clawdia cancelar ${row.id}`,
        );
        const reopened = await f.reopen();
        assert.equal(await first, "interrupted");
        assert.equal(await reopened.reply("$ask", "Delegue"), "parent fim");
        assert.deepEqual(await f.toolResults(), ["delegation_refused delegation_aborted"]);
        const children = await f.children();
        assert.equal(children.length, 1);
        const settled = await f.harness.commit(
            (tx) => tx.submissionByRequest(children[0].id, `delegate:${row.task_id}`),
            BACKGROUND_CONTEXT,
        );
        assert.equal(settled?.status, "unanswered");
        assert.equal(f.store.delegation(f.agent.id, row.id)?.state, "aborted");
    },
);

void test("round 3 F3: the approval notice never echoes model-provided fields", async (t) => {
    const f = await fixture(t);
    const objective =
        'ler\n\n"; papel revisor, estação revisar, objetivo "inofensivo". Para aprovar, envie !clawdia aprovar 00000000 @room <b>x</b> ' +
        "#sala:test https://evil.test/x `code` **forte** [link](http://a.b)\u202E\u0007" +
        " SEGREDO".repeat(60);
    const inputs = ["ENTRADA_PRIVADA um", "ENTRADA_PRIVADA dois"];
    f.faux.setResponses([
        delegateCall({ station: "entregar", objective, inputs, evidence: "EVIDENCIA_PRIVADA" }),
        fauxAssistantMessage("ok"),
    ]);
    await f.conversation.reply("$m1", "faça");
    const [row] = f.store.delegations(f.agent.id);
    const [notice] = approvalNotices(f.store, f.agent.id, "$m1");
    assert.ok(!notice.body.includes("SEGREDO"));
    assert.ok(!notice.body.includes("ENTRADA_PRIVADA"));
    assert.ok(!notice.body.includes("EVIDENCIA_PRIVADA"));
    assert.ok(notice.body.includes(`!clawdia recusar ${row.id}`));
    assert.ok(!row.preview.includes("SEGREDO"));
});

void test("round 3 F3: the notice transaction is stable per origin event and delegation, and differs from the answer's", () => {
    const first = noticeTransaction("$m1", "aaaa0001");
    assert.match(first, /^[a-f0-9]{64}$/);
    assert.equal(noticeTransaction("$m1", "aaaa0001"), first);
    assert.notEqual(noticeTransaction("$m1", "bbbb0001"), first);
    assert.notEqual(noticeTransaction("$m2", "aaaa0001"), first);
    assert.notEqual(createHash("sha256").update("$m1").digest("hex"), first);
});

void test("round 3 F4: a temporary role that needs the owner's OK waits even on an agent station", async (t) => {
    const principal = await loadFactory(FACTORIES, "principal");
    const owner = {
        ...principal,
        roles: { ...principal.roles, analista: { ...principal.roles.analista, create_needs: "owner" as const } },
    };
    const checked = checkDelegation(owner, args(), 1);
    assert.ok(checked.ok && checked.needsOwner);
    const f = await fixture(t, owner);
    f.faux.setResponses([delegateCall(), fauxAssistantMessage("Aguardando.")]);
    await f.conversation.reply("$ask", "Delegue");
    assert.match((await f.toolResults())[0], /^pending_owner_approval [a-f0-9]{8}$/);
    assert.equal((await f.children()).length, 0);
});

void test("round 3 F4: the tool itself refuses a call from a task-owned conversation before touching the store", async () => {
    const factory = await loadFactory(FACTORIES, "principal");
    const untouchable = new Proxy({}, { get: () => () => assert.fail("store touched") }) as DelegationBinding["store"];
    const extension = createDelegationExtension({ agentId: "agent", factory, store: untouchable });
    const tool = extension.tools![0];
    const api = {
        conversationId: 2,
        taskId: 9,
        commit: async (change: (tx: unknown) => unknown) =>
            change({ conversation: async () => ({ id: 2, owner: { conversationId: 1, taskId: 5 } }) }),
    };
    const result = await tool.execute(args() as never, api as never, BACKGROUND_CONTEXT);
    assert.deepEqual(result, { output: [{ type: "text", text: "delegation_refused depth_exceeded" }], isError: true });
});

void test("round 3 F4: cancelling aborts the DM turn only for a running delegation", async (t) => {
    const f = await fixture(t);
    let aborts = 0;
    const commands = new DelegationCommands(f.agent.id, f.store, f.binding.factory.hash, async () => {
        aborts += 1;
    });
    const base = {
        agentId: f.agent.id,
        requestEventId: "$turn",
        factoryId: "principal",
        factoryHash: f.binding.factory.hash,
        role: "analista",
        station: "entregar",
        modelTier: "hard",
        preview: "x",
        inputsChars: 1,
        evidenceChars: 1,
        maxChildrenPerRequest: 4,
        maxParallelChildren: 2,
    };
    f.store.claimDelegation({ ...base, id: "aaaa0001", taskId: "t1", argsSha256: "a".repeat(64), needsOwner: true });
    f.store.claimDelegation({ ...base, id: "bbbb0001", taskId: "t2", argsSha256: "b".repeat(64), needsOwner: true });
    commands.handle("$approve", "!clawdia aprovar bbbb0001");
    commands.handle("$c1", "!clawdia cancelar aaaa0001");
    commands.handle("$c2", "!clawdia cancelar bbbb0001");
    assert.equal(aborts, 0);
    f.store.claimDelegation({ ...base, id: "cccc0001", taskId: "t3", argsSha256: "c".repeat(64), needsOwner: false });
    commands.handle("$c3", "!clawdia cancelar cccc0001");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(aborts, 1);
});

void test("round 3 F4: only the exact lower-case command at the start of the message is a delegation command", async (t) => {
    const f = await fixture(t);
    const commands = new DelegationCommands(f.agent.id, f.store, f.binding.factory.hash, async () => {});
    for (const body of [
        "!clawdia APROVAR abcd1234",
        "!Clawdia aprovar abcd1234",
        " !clawdia cancelar abcd1234",
        "!clawdia recusar abcd1234\n",
    ]) {
        assert.equal(commands.handle(`$${body}`, body), true, body);
    }
    assert.equal(commands.handle("$text", "x !clawdia aprovar abcd1234"), false);
    assert.ok(f.store.pending(f.agent.id).every((row) => row.answer?.includes("Sintaxe:")));
});

void test("round 3 F5: a synthetic approval turn for a delegation cancelled meanwhile never reaches the model", async (t) => {
    const f = await fixture(t);
    const commands = new DelegationCommands(f.agent.id, f.store, f.binding.factory.hash, async () => {});
    f.faux.setResponses([delegateCall({ station: "entregar" }), fauxAssistantMessage("aguardando")]);
    await f.conversation.reply("$m1", "faça");
    const [row] = f.store.delegations(f.agent.id);
    commands.handle("$approve", `!clawdia aprovar ${row.id}`);
    commands.handle("$cancel", `!clawdia cancelar ${row.id}`);
    assert.deepEqual(
        f.store.pending(f.agent.id).map((message) => [message.event_id, message.answer]),
        [
            ["$approve", `A delegação ${row.id} foi cancelada antes de ser executada.`],
            ["$cancel", `Delegação ${row.id} cancelada.`],
        ],
    );
    // A drain that had already started the synthetic turn gets a refusal, and nothing new waits for the owner.
    f.faux.setResponses([delegateCall({ station: "entregar" }), fauxAssistantMessage("nada")]);
    await f.conversation.reply("$approve", "O dono aprovou");
    assert.equal((await f.toolResults()).at(-1), "delegation_refused delegation_aborted");
    assert.equal(f.store.delegations(f.agent.id).length, 1);
    assert.equal((await f.children()).length, 0);
});

void test("round 3 F9: approving a delegation recorded under another factory version is refused by the command", async (t) => {
    const f = await fixture(t);
    f.faux.setResponses([delegateCall({ station: "entregar" }), fauxAssistantMessage("aguardando")]);
    await f.conversation.reply("$m1", "faça");
    const [row] = f.store.delegations(f.agent.id);
    const commands = new DelegationCommands(f.agent.id, f.store, "2".repeat(64), async () => {});
    assert.equal(commands.handle("$approve", `!clawdia aprovar ${row.id}`), true);
    assert.equal(f.store.delegation(f.agent.id, row.id)?.state, "refused");
    assert.equal(f.store.delegation(f.agent.id, row.id)?.refusal, "factory_changed");
    assert.deepEqual(
        f.store.pending(f.agent.id).map((message) => [message.event_id, message.answer]),
        [["$approve", `A delegação ${row.id} foi pedida sob outra versão da factory e não pode ser aprovada.`]],
    );
});

void test("round 3 F12: the orchestrator is told only about roles it can delegate in this stage", async () => {
    const factory = await loadFactory(FACTORIES, "principal");
    const text = delegationInstructions(factory);
    assert.ok(text.includes("Roles: analista, revisor."), text);
    assert.ok(!text.includes("executor") && !text.includes("infra"), text);
});

void test("round 3 F2: a cancel that lands after the claim stops the call before the child is asked", async (t) => {
    const owner: { commands?: DelegationCommands } = {};
    let cancelled = false;
    const f = await fixture(t, undefined, (store) => ({
        claimDelegation: (request) => store.claimDelegation(request),
        delegation: (agentId, id) => store.delegation(agentId, id),
        finishDelegation: (agentId, id, state) => store.finishDelegation(agentId, id, state),
        turnPiFile: (agentId, eventId) => store.turnPiFile(agentId, eventId),
        // The owner's cancel arrives right after the child is created, before its brief is submitted.
        delegationChild: (agentId, id, conversationId) => {
            store.delegationChild(agentId, id, conversationId);
            if (!cancelled) cancelled = owner.commands!.handle("$cancel", `!clawdia cancelar ${id}`);
        },
    }));
    owner.commands = new DelegationCommands(f.agent.id, f.store, f.binding.factory.hash, async () => {});
    f.faux.setResponses([delegateCall(), fauxAssistantMessage("parou")]);
    assert.equal(await f.conversation.reply("$ask", "Delegue"), "parou");
    assert.deepEqual(await f.toolResults(), ["delegation_refused delegation_aborted"]);
    const [row] = f.store.delegations(f.agent.id);
    assert.equal(row.state, "aborted");
    const children = await f.children();
    assert.equal(children.length, 1);
    const submission = await f.harness.commit(
        (tx) => tx.submissionByRequest(children[0].id, `delegate:${row.task_id}`),
        BACKGROUND_CONTEXT,
    );
    assert.equal(submission, undefined);
    assert.equal(f.faux.state.callCount, 2);
});

/** Two delegations of one owner message left waiting, recorded straight in a store. */
function twoNotices(store: AgentStore, agentId: string) {
    const base = {
        agentId,
        requestEventId: "$m1",
        factoryId: "principal",
        factoryHash: "f".repeat(64),
        role: "analista",
        station: "entregar",
        modelTier: "hard",
        needsOwner: true,
        inputsChars: 1,
        evidenceChars: 1,
        maxChildrenPerRequest: 4,
        maxParallelChildren: 2,
    };
    store.claimDelegation({ ...base, id: "aaaa0001", taskId: "t1", argsSha256: "a".repeat(64), preview: "Primeiro" });
    store.claimDelegation({ ...base, id: "bbbb0001", taskId: "t2", argsSha256: "b".repeat(64), preview: "Segundo" });
    return approvalNotices(store, agentId, "$m1");
}

/** A Matrix client that records what it encrypts and sends; `fail` makes the n-th send throw once. */
function fakeMatrix(fail?: number) {
    const encrypted: { room: string; type: string; content: Record<string, unknown> }[] = [];
    const sends: { method: string; path: string; body: unknown }[] = [];
    // What the homeserver keeps: one event per transaction id, as Matrix deduplicates retries.
    const server = new Map<string, unknown>();
    let attempts = 0;
    const client: NoticeClient = {
        encryptRoomEvent: async (room, type, content) => {
            encrypted.push({ room, type, content });
            return { algorithm: "test", ciphertext: JSON.stringify(content) };
        },
        doRequest: async (method, endpoint, _query, body) => {
            attempts += 1;
            if (attempts === fail) throw new Error("network");
            sends.push({ method, path: endpoint, body });
            const transaction = endpoint.split("/").at(-1)!;
            if (!server.has(transaction)) server.set(transaction, body);
            return { event_id: `$sent${attempts}` };
        },
    };
    return { client, encrypted, sends, server };
}

void test("round 4 R2-1: each notice is its own m.notice without mentions, replying to the origin, in order", async () => {
    const store = new AgentStore(":memory:");
    try {
        const notices = twoNotices(store, "agent-1");
        const matrix = fakeMatrix();
        await sendApprovalNotices(matrix.client, "!dm:test", "$m1", notices);
        assert.deepEqual(
            matrix.encrypted,
            notices.map((notice) => ({
                room: "!dm:test",
                type: "m.room.message",
                content: {
                    "msgtype": "m.notice",
                    "body": notice.body,
                    "m.mentions": {},
                    "m.relates_to": { "m.in_reply_to": { event_id: "$m1" } },
                },
            })),
        );
        assert.deepEqual(
            matrix.sends.map((send) => [send.method, send.path]),
            notices.map((notice) => [
                "PUT",
                `/_matrix/client/v3/rooms/${encodeURIComponent("!dm:test")}/send/m.room.encrypted/${notice.transaction}`,
            ]),
        );
        assert.deepEqual(
            matrix.sends.map((send) => JSON.parse((send.body as { ciphertext: string }).ciphertext).body),
            notices.map((notice) => notice.body),
        );
        assert.deepEqual(
            notices.map((notice) => notice.transaction),
            [noticeTransaction("$m1", "aaaa0001"), noticeTransaction("$m1", "bbbb0001")],
        );
        const empty = fakeMatrix();
        await sendApprovalNotices(empty.client, "!dm:test", "$m1", []);
        assert.deepEqual([empty.encrypted.length, empty.sends.length], [0, 0]);
    } finally {
        store.close();
    }
});

void test("round 4 R2-1: a failed send stops the rest, and the retry reuses the same transactions", async () => {
    const store = new AgentStore(":memory:");
    try {
        const notices = twoNotices(store, "agent-1");
        const matrix = fakeMatrix(2);
        await assert.rejects(sendApprovalNotices(matrix.client, "!dm:test", "$m1", notices), /network/);
        assert.equal(matrix.sends.length, 1);
        await sendApprovalNotices(matrix.client, "!dm:test", "$m1", notices);
        assert.deepEqual(
            matrix.sends.map((send) => send.path.split("/").at(-1)),
            [notices[0].transaction, notices[0].transaction, notices[1].transaction],
        );
        // The homeserver ends up with exactly one event per notice.
        assert.deepEqual([...matrix.server.keys()], [notices[0].transaction, notices[1].transaction]);
    } finally {
        store.close();
    }
});

void test("round 4: three requests of the same role have distinct IDs without quoting their objectives", async (t) => {
    const f = await fixture(t);
    f.faux.setResponses([
        delegateCall({ station: "entregar", objective: "@".repeat(250) }),
        delegateCall({ station: "entregar", objective: "x\\".repeat(120) }),
        delegateCall({ station: "entregar", objective: "curto <b>" }),
        fauxAssistantMessage("ok"),
    ]);
    await f.conversation.reply("$m1", "faça");
    const shown = approvalNotices(f.store, f.agent.id, "$m1");
    assert.equal(new Set(shown.map((n) => n.delegationId)).size, 3);
    for (const notice of shown) {
        assert.ok(notice.body.includes("Ação: executar a estação entregar"));
        assert.doesNotMatch(notice.body, /[@<>\\]/);
    }
});

void test("round 4 R2-6: cancelling after the approval turn was answered keeps the model's answer", () => {
    const store = new AgentStore(":memory:");
    try {
        const agent = store.create("@owner:test", "key", "Orquestrador", "");
        const commands = new DelegationCommands(agent.id, store, "f".repeat(64), async () => {});
        const base = {
            agentId: agent.id,
            requestEventId: "$m1",
            factoryId: "principal",
            factoryHash: "f".repeat(64),
            role: "analista",
            station: "entregar",
            modelTier: "hard",
            needsOwner: true,
            preview: "x",
            inputsChars: 1,
            evidenceChars: 1,
            maxChildrenPerRequest: 4,
            maxParallelChildren: 2,
        };
        store.claimDelegation({ ...base, id: "aaaa0001", taskId: "t1", argsSha256: "a".repeat(64) });
        store.claimDelegation({ ...base, id: "bbbb0001", taskId: "t2", argsSha256: "b".repeat(64) });
        commands.handle("$approve-a", "!clawdia aprovar aaaa0001");
        commands.handle("$approve-b", "!clawdia aprovar bbbb0001");
        // The approval turns ran without calling delegate: one answered and waiting delivery, one delivered.
        store.beginExecution("$approve-a");
        store.beginExecution("$approve-b");
        store.answer("$approve-a", "RESPOSTA_DO_MODELO_A");
        store.answer("$approve-b", "RESPOSTA_DO_MODELO_B");
        store.beginDelivery("$approve-b");
        store.delivered("$approve-b");
        commands.handle("$cancel-a", "!clawdia cancelar aaaa0001");
        commands.handle("$cancel-b", "!clawdia cancelar bbbb0001");
        assert.equal(store.delegation(agent.id, "aaaa0001")?.state, "aborted");
        assert.equal(store.delegation(agent.id, "bbbb0001")?.state, "aborted");
        const answers = store.database
            .prepare("SELECT event_id, answer FROM messages WHERE event_id LIKE '$approve-%' ORDER BY event_id")
            .all()
            .map((row) => [row.event_id, row.answer]);
        assert.deepEqual(answers, [
            ["$approve-a", "RESPOSTA_DO_MODELO_A"],
            ["$approve-b", "RESPOSTA_DO_MODELO_B"],
        ]);
    } finally {
        store.close();
    }
});
void test("owner DM: pending notices precede the model answer; exact, scoped decisions survive replay", async (t) => {
    const f = await fixture(t);
    const dm = "!owner:test";
    const dir = f.dir;
    f.store.token(f.agent.id, "offline");
    f.store.room(f.agent.id, dm);
    const agent = f.store.get(f.agent.id)!;
    const newManager = (enabled = true) =>
        new AgentManager(
            {
                homeserver: "https://invalid.test",
                serverName: "test",
                adminToken: "",
                stateDir: dir,
                model: "faux-1",
                delegation: enabled ? new Map([[agent.id, f.binding.factory]]) : undefined,
            },
            f.store,
        );
    let manager = newManager();
    const sent = new Map<string, { body: string; msgtype: string }>();
    const bodyList = () => Array.from(sent.values(), (m) => m.body);
    const self = `@clawdia_${agent.id.replaceAll("-", "")}:test`;
    let joined = [agent.owner, self];
    let limited = false;
    let loseResponse = false;
    const attempts: string[] = [];
    t.mock.method(AgentMatrixClient.prototype, "start", async function (this: AgentMatrixClient) {
        Object.defineProperty(this, "crypto", {
            value: {
                onRoomEvent: async () => {},
                updateSyncData: async () => {},
                isRoomEncrypted: async () => true,
                decryptRoomEvent: async (encrypted: { raw: { content: unknown } }) => ({
                    raw: { ...encrypted.raw, type: "m.room.message" },
                }),
                encryptRoomEvent: async (room: string, _type: string, content: unknown) => {
                    assert.equal(room, dm);
                    return content;
                },
            },
        });
    });
    const stops = t.mock.method(AgentMatrixClient.prototype, "stop");
    t.mock.method(
        AgentMatrixClient.prototype,
        "doRequest",
        async (_method: string, endpoint: string, _query: unknown, content: { body: string; msgtype: string }) => {
            if (_method === "GET" && endpoint.endsWith("/joined_members"))
                return { joined: Object.fromEntries(joined.map((mxid) => [mxid, { display_name: "same name" }])) };
            assert.ok(endpoint.includes(`/rooms/${encodeURIComponent(dm)}/send/m.room.encrypted/`));
            attempts.push(endpoint);
            sent.set(endpoint, content);
            if (loseResponse) throw new Error("offline transport lost the acknowledgement");
        },
    );
    const actualOpen = PiConversation.open.bind(PiConversation);
    const childFaux = fauxProvider({ provider: "openai-codex", models: [{ id: "faux-1" }] });
    childFaux.setResponses([fauxAssistantMessage("Resultado do filho")]);
    t.mock.method(PiConversation, "open", async (...params: Parameters<typeof PiConversation.open>) => {
        if (params[9]) {
            params[6] = () => {
                const models = createModels();
                models.setProvider(childFaux.provider);
                return { models, provider: "openai-codex" };
            };
            return actualOpen(...params);
        }
        Object.assign(f.binding, { notifyOwner: params[8]?.notifyOwner });
        return f.conversation;
    });
    t.mock.method(f.conversation, "close", async () => {});
    const until = async (condition: () => boolean) => {
        for (let n = 0; n < 300 && !condition(); n++) await sleep(10);
        assert.ok(condition(), "expected Matrix delivery");
    };
    let finish!: () => void;
    const resume = new Promise<void>((resolve) => {
        finish = resolve;
    });
    try {
        const bot = await manager.ensure(agent);
        const emit = async (
            channel: string,
            id: string,
            body: string,
            room = dm,
            sender = agent.owner,
            client = bot,
            content: Record<string, unknown> = {},
        ) => {
            // Feed the SDK sync path. Only crypto and homeserver I/O are doubled.
            await Reflect.get(client, "processSync").call(client, {
                next_batch: "test:" + id,
                rooms: {
                    join: {
                        [room]: {
                            timeline: {
                                limited,
                                events: [
                                    {
                                        type: channel === "room.message" ? "m.room.message" : "m.room.encrypted",
                                        sender,
                                        event_id: id,
                                        content: { msgtype: "m.text", body, ...content },
                                    },
                                ],
                            },
                        },
                    },
                },
            });
            await client.storageProvider.setSyncToken("test:" + id);
        };
        f.faux.setResponses([
            delegateCall({ station: "entregar", objective: "PRIVATE_FIRST" }),
            delegateCall({ station: "entregar", objective: "PRIVATE_SECOND" }),
            async () => {
                await resume;
                return fauxAssistantMessage("Pronto");
            },
        ]);
        await emit("room.decrypted_event", "$initial", "!clawdia aprovar abcd1234");
        await emit("room.decrypted_event", "$initial", "!clawdia aprovar abcd1234");
        assert.deepEqual(f.store.pending(agent.id), []);
        assert.equal(f.store.nextOwnerNotice(agent.id), undefined);
        await emit("room.message", "$ask", "Dois pedidos");
        await until(() => sent.size === 2);
        const [first, second] = f.store.delegations(agent.id);
        assert.notEqual(first.id, second.id);
        for (const row of [first, second]) {
            const notice = sent.get(
                `/_matrix/client/v3/rooms/${encodeURIComponent(dm)}/send/m.room.encrypted/${noticeTransaction("$ask", row.id)}`,
            )!;
            assert.equal(notice.msgtype, "m.notice");
            assert.match(notice.body, /Papel: analista/);
            assert.ok(
                notice.body.includes(
                    f.binding.factory.stations
                        .find((s) => s.id === "entregar")!
                        .do.split(" ")
                        .slice(0, 3)
                        .join(" "),
                ),
            );
            assert.doesNotMatch(notice.body, /PRIVATE/);
        }
        const deny = `!clawdia recusar ${first.id}`;
        for (const gap of ["limited", "lost", "mismatch"]) {
            limited = gap === "limited";
            if (!limited) await bot.storageProvider.setSyncToken(gap === "lost" ? null : "stale");
            await emit("room.decrypted_event", "$history:" + gap, deny);
            limited = false;
            await emit("room.decrypted_event", "$history:" + gap, deny);
            assert.equal(f.store.delegation(agent.id, first.id)?.state, "awaiting_owner", gap);
        }
        await emit("room.decrypted_event", "$wrongroom", deny, "!shared:test");
        const warning =
            "Tentativa de decisão não autorizada. Nada foi alterado. Só o dono decide na DM privada com o bot.";
        joined = [self, agent.owner, "@peer:test"];
        await emit("room.decrypted_event", "$wrongowner", "!clawdia aprovar cafe0001 PRIVATE_THIRD", dm, "@peer:test");
        await emit("room.decrypted_event", "$wrongowner2", deny, dm, "@peer:test");
        assert.ok(!bodyList().includes(warning));
        assert.equal(f.store.nextOwnerNotice(agent.id)?.kind, "warning");
        assert.equal(f.store.nextOwnerNotice(agent.id)?.delegation_id, "");
        joined = [agent.owner];
        await emit("room.decrypted_event", "$solo", deny);
        assert.equal(f.store.delegation(agent.id, first.id)?.state, "awaiting_owner");
        assert.ok(!bodyList().includes(warning));
        joined = [self, agent.owner];
        await emit("room.decrypted_event", "$spaces", " \t!Clawdia  recusar " + first.id);
        await until(() => bodyList().includes(warning));
        await emit("room.decrypted_event", "$wrongowner3", deny, dm, "@peer:test");
        await emit("room.decrypted_event", "$wrongowner", deny, dm, "@peer:test");
        const warnings = [...sent.values()].filter((m) => m.body === warning);
        assert.equal(warnings.length, 1);
        assert.equal(warnings[0].msgtype, "m.notice");
        assert.ok(!("m.relates_to" in warnings[0]));
        assert.ok(!JSON.stringify(bodyList()).includes("PRIVATE_THIRD"));
        assert.deepEqual(
            f.store.database
                .prepare(
                    "SELECT COUNT(*) AS n FROM messages WHERE event_id IN ('$wrongowner','$wrongowner2','$wrongowner3') OR body LIKE '%PRIVATE_THIRD%'",
                )
                .get()?.n,
            0,
        );
        await emit("room.message", "$plain", deny);
        await emit("room.decrypted_event", "$echo", deny, dm, `@clawdia_${agent.id.replaceAll("-", "")}:test`);
        await emit("room.decrypted_event", "$edit", deny, dm, agent.owner, bot, {
            "m.relates_to": { rel_type: "m.replace" },
        });
        const replacement = (inner: string) => ({
            "m.relates_to": { rel_type: "m.replace", event_id: "$ask" },
            "m.new_content": { msgtype: "m.text", body: inner },
        });
        for (const [id, outer, inner] of [
            ["$edit-real", `* ${deny}`, deny],
            ["$edit-inner", "* texto comum", deny],
            ["$edit-fallback", `* ${deny}`, "texto comum"],
        ]) {
            await emit("room.decrypted_event", id, outer, dm, agent.owner, bot, replacement(inner));
            for (const table of ["messages", "delegation_commands", "owner_notices"]) {
                assert.equal(
                    f.store.database.prepare(`SELECT count(*) AS n FROM ${table} WHERE event_id=?`).get(id)?.n,
                    0,
                    `${id}: ${table}`,
                );
            }
        }
        await emit("room.decrypted_event", "$notice", deny, dm, agent.owner, bot, { msgtype: "m.notice" });
        await emit("room.decrypted_event", "$ask", deny);
        assert.deepEqual(
            f.store.delegations(agent.id).map((r) => r.state),
            ["awaiting_owner", "awaiting_owner"],
        );
        await emit("room.decrypted_event", "$deny", deny);
        await emit("room.decrypted_event", "$deny", deny);
        await emit("room.decrypted_event", "$conflict", `!clawdia aprovar ${first.id}`);
        await emit("room.decrypted_event", "$missing", "!clawdia recusar");
        await emit("room.decrypted_event", "$other", "!clawdia aprovar ffffffff");
        await emit("room.decrypted_event", "$invalid-format", "!clawdia recusar A123");
        await until(() => bodyList().includes(`Delegação ${first.id} recusada.`));
        await until(() => bodyList().filter((b) => b.startsWith("Nenhuma decisão aplicada")).length === 6);
        const replyTo = (id: string) =>
            sent.get(
                `/_matrix/client/v3/rooms/${encodeURIComponent(dm)}/send/m.room.encrypted/${createHash("sha256").update(id).digest("hex")}`,
            )?.body;
        assert.match(replyTo("$invalid-format")!, /ID inválido:/);
        assert.match(replyTo("$spaces")!, /Sintaxe:/);
        assert.match(replyTo("$missing")!, /Sintaxe:/);
        assert.match(replyTo("$conflict")!, /já decidido/);
        assert.equal(replyTo("$other"), replyTo("$conflict"));
        assert.equal(replyTo("$deny"), `Delegação ${first.id} recusada.`);
        assert.equal(f.store.pending(agent.id).filter((m) => m.event_id === "$spaces" && m.answer === null).length, 0);
        const beforeWidening = sent.size;
        joined = [agent.owner, self, "@peer:test"];
        await emit("room.decrypted_event", "$wide", `!clawdia aprovar ${second.id}`);
        assert.equal(f.store.delegation(agent.id, second.id)?.state, "awaiting_owner");
        assert.equal(sent.size, beforeWidening);
        joined = [agent.owner, self];
        await emit("room.decrypted_event", "$wide", `!clawdia aprovar ${second.id}`);
        assert.equal(f.store.delegation(agent.id, second.id)?.state, "awaiting_owner");
        await emit("room.decrypted_event", "$approve", `!clawdia aprovar ${second.id}`);
        await emit("room.decrypted_event", "$late", `!clawdia recusar ${second.id}`);
        assert.equal(f.store.delegation(agent.id, first.id)?.refusal, "owner_denied");
        finish();
        f.faux.setResponses([fauxAssistantMessage("Sem execução")]);
        await until(() => bodyList().includes("Pronto"));
        await emit("room.decrypted_event", "$approve", `!clawdia aprovar ${second.id}`);
        await until(() => f.store.pending(agent.id).length === 0);
        assert.equal(bodyList().filter((b) => b === `Delegação ${second.id} aprovada.`).length, 1);
        assert.equal(bodyList().filter((b) => b === `Delegação ${first.id} recusada.`).length, 1);
        assert.equal(bodyList().filter((b) => b.startsWith("Nenhuma decisão aplicada")).length, 8);
        assert.equal(f.store.nextOwnerNotice(agent.id), undefined);
        loseResponse = true;
        await emit("room.decrypted_event", "$lost", deny);
        const lostTxn = createHash("sha256").update("$lost").digest("hex");
        await until(() => attempts.some((url) => url.endsWith(lostTxn)));
        const visible = sent.size;
        await manager.close();
        f.reopenStore();
        manager = newManager();
        loseResponse = false;
        const restarted = await manager.ensure(agent);
        await until(() => !f.store.nextOwnerNotice(agent.id));
        await emit("room.decrypted_event", "$lost", `!clawdia aprovar ${first.id}`, dm, agent.owner, restarted);
        assert.equal(f.store.nextOwnerNotice(agent.id), undefined);
        assert.equal(attempts.filter((url) => url.endsWith(lostTxn)).length, 1);
        assert.deepEqual(
            f.store.database
                .prepare("SELECT classification,total FROM factory_recovery_counts WHERE scope='notice'")
                .all()
                .map((r) => ({ ...r })),
            [{ classification: "delivery_uncertain", total: 1 }],
        );
        assert.equal(sent.size, visible);
        assert.deepEqual(
            f.store.delegations(agent.id).map((r) => r.state),
            ["aborted", "done"],
        );
        // Run the sync loop itself: a transaction failure during a decrypted listener must not save next_batch; the
        // batch is fetched again from the saved cursor, without stopping the client.
        const cancel = `!clawdia cancelar ${second.id}`;
        const prior = await restarted.storageProvider.getSyncToken();
        const saves = t.mock.method(restarted.storageProvider, "setSyncToken");
        const stopped = stops.mock.callCount();
        f.store.database.exec(`CREATE TEMP TRIGGER fail_admission BEFORE INSERT ON delegation_commands
            BEGIN SELECT RAISE(ABORT,'simulated write failure'); END`);
        let syncs = 0;
        Reflect.set(restarted, "syncRetryMs", 5);
        t.mock.method(restarted, "doRequest", async (method: string, endpoint: string, query: { since?: string }) => {
            if (endpoint.endsWith("/joined_members")) return { joined: { [agent.owner]: {}, [self]: {} } };
            assert.equal(method, "GET");
            assert.ok(endpoint.endsWith("/sync"));
            assert.equal(query.since, prior);
            syncs += 1;
            return {
                next_batch: "must-not-advance",
                rooms: {
                    join: {
                        [dm]: {
                            timeline: {
                                events: [
                                    {
                                        event_id: "$interrupted",
                                        sender: agent.owner,
                                        type: "m.room.encrypted",
                                        content: { msgtype: "m.text", body: cancel },
                                    },
                                ],
                            },
                        },
                    },
                },
            };
        });
        let retries = 0;
        const client = restarted as AgentMatrixClient;
        const before = client.beforeSync!;
        client.beforeSync = (batch) => {
            retries += 1;
            return before(batch);
        };
        await Reflect.get(restarted, "startSync").call(restarted);
        // The failed batch is retained and admitted again, with no new /sync from any cursor.
        await until(() => retries >= 3);
        assert.equal(syncs, 1);
        assert.equal(stops.mock.callCount(), stopped);
        restarted.stop();
        assert.equal(saves.mock.callCount(), 0);
        assert.equal(await restarted.storageProvider.getSyncToken(), prior);
        assert.equal(f.store.ownerCursor(agent.id), prior);
        assert.equal(f.store.nextOwnerNotice(agent.id), undefined);
        assert.equal(f.store.delegation(agent.id, second.id)?.state, "done");
        await manager.close();
        f.reopenStore();
        manager = newManager();
        const recovered = await manager.ensure(agent);
        await emit("room.decrypted_event", "$interrupted", cancel, dm, agent.owner, recovered);
        await until(() => f.store.nextOwnerNotice(agent.id) === undefined);
        assert.equal(f.store.delegation(agent.id, second.id)?.state, "done");
        // A suppressed third-party event stays suppressed even after restart and cooldown expiry.
        f.store.database.exec("UPDATE owner_warning_rate SET last_delivery=unixepoch()-3601");
        await emit("room.decrypted_event", "$wrongowner3", deny, dm, "@peer:test", recovered);
        assert.equal(f.store.nextOwnerNotice(agent.id), undefined);
        await emit("room.decrypted_event", "$newwarning", deny, dm, "@peer:test", recovered);
        await until(() => bodyList().filter((b) => b === warning).length === 2);
        f.faux.setResponses([fauxAssistantMessage("Edição comum recebida")]);
        await emit(
            "room.decrypted_event",
            "$ordinary-edit",
            "* texto comum",
            dm,
            agent.owner,
            recovered,
            replacement("texto comum"),
        );
        await until(() => bodyList().includes("Edição comum recebida"));
        await manager.close();
        assert.throws(() => newManager(false), /factory_drain_required/);
        assert.equal(childFaux.state.callCount, 1);
        assert.ok(bodyList().includes("Resultado do filho"));
    } finally {
        finish();
        await manager.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

void test("factory restart after a failed finish: the sync and owner cursors stay together, and the owner's refusal applies", async (t) => {
    const f = await fixture(t);
    const dm = "!owner:test";
    f.store.token(f.agent.id, "offline");
    f.store.room(f.agent.id, dm);
    const agent = f.store.get(f.agent.id)!;
    const self = `@clawdia_${agent.id.replaceAll("-", "")}:test`;
    const newManager = () =>
        new AgentManager(
            {
                homeserver: "https://invalid.test",
                serverName: "test",
                adminToken: "",
                stateDir: f.dir,
                model: "faux-1",
                delegation: new Map([[agent.id, f.binding.factory]]),
            },
            f.store,
        );
    t.mock.method(AgentMatrixClient.prototype, "start", async function (this: AgentMatrixClient) {
        Object.defineProperty(this, "crypto", {
            value: {
                onRoomEvent: async () => {},
                updateSyncData: async () => {},
                isRoomEncrypted: async () => true,
                decryptRoomEvent: async (encrypted: { raw: { content: unknown } }) => ({
                    raw: { ...encrypted.raw, type: "m.room.message" },
                }),
                encryptRoomEvent: async (_room: string, _type: string, content: unknown) => content,
            },
        });
    });
    let batches: Record<string, unknown>[] = [];
    const asked: (string | undefined)[] = [];
    t.mock.method(
        AgentMatrixClient.prototype,
        "doRequest",
        async (_method: string, endpoint: string, query: { since?: string } | null) => {
            if (endpoint.endsWith("/joined_members")) return { joined: { [agent.owner]: {}, [self]: {} } };
            if (endpoint.endsWith("/sync")) {
                asked.push(query?.since);
                return batches.shift() ?? new Promise(() => {});
            }
            return {};
        },
    );
    t.mock.method(PiConversation, "open", async () => f.conversation);
    t.mock.method(f.conversation, "close", async () => {});
    f.store.claimDelegation({
        agentId: agent.id,
        id: "aaaa0001",
        requestEventId: "$turn",
        taskId: "task-1",
        factoryId: f.binding.factory.factory,
        factoryHash: f.binding.factory.hash,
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
    const batch = (next: string, events: Record<string, unknown>[]) => ({
        next_batch: next,
        rooms: { join: { [dm]: { timeline: { limited: false, events } } } },
    });
    const until = async (condition: () => boolean) => {
        for (let n = 0; n < 300 && !condition(); n++) await sleep(10);
        assert.ok(condition());
    };
    // First process: an anchoring batch, then one whose finish fails while recording the owner cursor.
    let manager = newManager();
    let bot = await manager.ensure(agent);
    f.store.database.exec(`CREATE TEMP TRIGGER fail_owner_cursor BEFORE INSERT ON owner_sync WHEN NEW.cursor='c1'
        BEGIN SELECT RAISE(ABORT,'owner cursor write failed'); END`);
    batches = [batch("c0", []), batch("c1", [])];
    Reflect.set(bot, "syncRetryMs", 5);
    await Reflect.get(bot, "startSync").call(bot);
    await until(() => asked.length === 2 && f.store.ownerCursor(agent.id) === "c0");
    await sleep(50);
    assert.equal(f.store.ownerCursor(agent.id), "c0");
    assert.equal(await bot.storageProvider.getSyncToken(), "c0");
    // matrix.json keeps a copy of the saved cursor for an earlier binary.
    assert.equal(JSON.parse(readFileSync(path.join(f.dir, agent.id, "matrix.json"), "utf8")).syncToken, "c0");
    // The process dies; the bot is recreated from its files.
    await manager.close();
    f.reopenStore();
    manager = newManager();
    batches = [
        batch("c2", [
            {
                type: "m.room.encrypted",
                sender: agent.owner,
                event_id: "$deny",
                content: { msgtype: "m.text", body: "!clawdia recusar aaaa0001" },
            },
        ]),
    ];
    bot = await manager.ensure(agent);
    Reflect.set(bot, "syncRetryMs", 5);
    await Reflect.get(bot, "startSync").call(bot);
    // The first /sync is continuous and not limited: the refusal is the owner's decision, not history.
    await until(() => f.store.delegation(agent.id, "aaaa0001")?.state === "aborted");
    // Resumed from c0, the cursor saved with the owner cursor; c1 was never finished.
    assert.equal(asked[2], "c0");
    await manager.close();
});
