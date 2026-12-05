/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { ConversationUsage } from "./conversationUsage.ts";
import { brief, canonical, checkDelegation, childInstructions, delegationId } from "./delegation.ts";
import type { ResolvedFactory } from "./factoryTypes.ts";
import {
    PiConversation,
    childConversationFileName,
    conversationFileName,
    createInstallationModels,
    finalPiAnswer,
    recordedConversationFile,
} from "./pi.ts";
import type { Delegation } from "./delegationTypes.ts";
import type { AgentStore } from "./store.ts";

/**
 * One private, tool-free Pi file per durable reservation, never the parent registry or transcript. A child runs in the
 * provider family of the parent turn that reserved it and is never opened under another one.
 */
export class FactoryChildren {
    public constructor(
        privateStore: AgentStore,
        agent: string,
        folder: string,
        factory: ResolvedFactory,
        /** The service model, or the model for a child's recorded tier. */
        model: string | ((tier: string) => string),
        audience: () => Promise<boolean>,
        installation = createInstallationModels,
    ) {
        this.store = privateStore;
        this.agent = agent;
        this.folder = folder;
        this.factory = factory;
        this.model = model;
        this.audience = audience;
        this.installation = installation;
    }
    private readonly store: AgentStore;
    private readonly agent: string;
    private readonly folder: string;
    private readonly factory: ResolvedFactory;
    private readonly model: string | ((tier: string) => string);
    private readonly audience: () => Promise<boolean>;
    private readonly installation: typeof createInstallationModels;

    private readonly opening = new Set<string>();
    private readonly active = new Map<string, PiConversation>();
    public async abort(id: string): Promise<void> {
        await this.active.get(id)?.abort();
    }

    /** The parent turn's Pi file, as recorded when the turn was reserved. */
    private parentFile(row: Delegation): string {
        return this.store.delegationParentFile(this.agent, row.id);
    }

    private childFile(row: Delegation): string {
        return path.join(this.folder, childConversationFileName(row.id, this.parentFile(row)));
    }

    /** A child reserved under another provider family is left untouched until that provider is back. */
    private foreign(row: Delegation): boolean {
        return this.parentFile(row) !== conversationFileName();
    }

    /** Resume only service reservations with an undelivered original execution; never wake its parent Pi scheduler. */
    public async recover(): Promise<void> {
        const db = this.store.database;
        for (const row of this.store.delegations(this.agent).filter((d) => d.state === "running")) {
            if (this.foreign(row)) continue;
            const work = db.prepare("SELECT args,phase FROM child_work WHERE agent=? AND id=?").get(this.agent, row.id);
            if (work?.phase === "dispatch" && this.provenParent(row) && this.restoreTerminal(row, work.args)) continue;
            if (work?.phase !== "reserved" || !this.provenParent(row)) {
                db.exec("BEGIN IMMEDIATE");
                try {
                    db.prepare(
                        "UPDATE delegations SET state='failed',refusal='execution_lost',finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE agent_id=? AND id=? AND state='running'",
                    ).run(this.agent, row.id);
                    if (row.approval_event_id) this.store.beginExecution(row.approval_event_id);
                    db.exec("COMMIT");
                } catch (error) {
                    db.exec("ROLLBACK");
                    throw error;
                }
                continue;
            }
            if (row.needs_owner) continue; // The event's own DM outbox drains an approved reservation.
            try {
                // Recovery may finish the reserved child, but only finalPiAnswer can recover its parent.
                await this.run(row.id);
            } catch (error) {
                if (this.store.delegation(this.agent, row.id)?.refusal !== "execution_lost") throw error;
            }
        }
    }

    /** The request key binds this specific child, brief and authority, not merely a short notice ID. */
    private childInput(row: Delegation): string {
        return (
            "delegate:" +
            createHash("sha256")
                .update(
                    JSON.stringify([
                        this.agent,
                        row.id,
                        row.first_task_id,
                        row.request_event_id,
                        row.approval_event_id,
                        row.args_sha256,
                        row.factory_hash,
                    ]),
                )
                .digest("hex")
        );
    }

    private restoreTerminal(row: Delegation, raw: unknown): boolean {
        if (row.child_conversation_id !== row.id || row.factory_hash !== this.factory.hash || typeof raw !== "string")
            return false;
        let args;
        try {
            args = checkDelegation(this.factory, JSON.parse(raw), 1);
        } catch {
            return false;
        }
        if (
            !args.ok ||
            args.needsOwner !== !!row.needs_owner ||
            createHash("sha256").update(canonical(args.args)).digest("hex") !== row.args_sha256
        )
            return false;
        if (
            row.needs_owner &&
            (!row.approval_event_id || row.task_id !== row.approval_event_id || !this.ownerReceipt(row))
        )
            return false;
        const answer = finalPiAnswer(this.childFile(row), this.childInput(row), brief(args.args));
        if (answer === undefined) return false;
        this.complete(row, answer);
        return true;
    }

    private ownerReceipt(row: Delegation): boolean {
        return !!this.store.database
            .prepare(
                `SELECT 1 FROM delegation_commands c JOIN messages m ON m.agent_id=c.agent_id AND m.event_id=c.event_id WHERE c.agent_id=? AND c.event_id=? AND c.delegation_id=? AND c.kind='approve' AND m.delivered=0 AND m.answer IS NULL`,
            )
            .get(this.agent, row.approval_event_id, row.id);
    }

    private complete(row: Delegation, answer: string): void {
        const db = this.store.database;
        db.exec("BEGIN IMMEDIATE");
        try {
            if (!this.store.finishDelegation(this.agent, row.id, "done")) throw new Error("child_not_authorized");
            if (
                row.approval_event_id &&
                db
                    .prepare(
                        "UPDATE messages SET answer=? WHERE event_id=? AND agent_id=? AND delivered=0 AND answer IS NULL",
                    )
                    .run(answer, row.approval_event_id, this.agent).changes !== 1
            )
                throw new Error("approval_outbox_conflict");
            db.exec("COMMIT");
        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }

    /** Correlate the parent Pi tool, generation, owner input and exact brief without starting its scheduler. */
    private provenParent(row: Delegation): boolean {
        let pi: DatabaseSync | undefined;
        try {
            if (delegationId(this.agent, row.first_task_id, this.parentFile(row)) !== row.id) return false;
            const file = recordedConversationFile(this.folder, this.parentFile(row));
            if (!lstatSync(file).isFile()) return false;
            pi = new DatabaseSync(file, { readOnly: true });
            const original = this.store.database
                .prepare("SELECT body FROM messages WHERE agent_id=? AND event_id=?")
                .get(this.agent, row.request_event_id);
            if (typeof original?.body !== "string") return false;
            const found = pi
                .prepare(`SELECT json_extract(c.value,'$.arguments') AS args FROM tasks t
                JOIN entries a ON a.id=json_extract(t.record,'$.input.assistant') AND a.conversation_id=1
                JOIN tasks g ON g.id=json_extract(t.record,'$.owner') AND g.id=json_extract(a.record,'$.byTaskId') AND g.conversation_id=1
                JOIN submissions s ON s.conversation_id=1 AND s.request_id=? AND s.id<g.id
                JOIN entries u ON u.id=json_extract(s.record,'$.entry') AND u.conversation_id=1 AND u.id+1=s.id,
                json_each(a.record,'$.model[0].content') c
                WHERE t.id=? AND t.conversation_id=1 AND t.kind='"pi.tool"' AND t.abort_requested=0
                AND json_extract(t.record,'$.kind')='pi.tool' AND json_extract(t.record,'$.id')=t.id
                AND json_extract(t.record,'$.conversationId')=1 AND json_extract(t.record,'$.version')=3
                AND json_extract(g.record,'$.kind')='pi.generation' AND json_extract(g.record,'$.id')=g.id
                AND json_extract(g.record,'$.conversationId')=1 AND json_extract(g.record,'$.version')=2
                AND json_extract(a.record,'$.id')=a.id AND json_extract(a.record,'$.conversationId')=1
                AND json_extract(u.record,'$.id')=u.id AND json_extract(u.record,'$.conversationId')=1
                AND json_extract(s.record,'$.id')=s.id AND u.commit_seq<a.commit_seq
                AND NOT EXISTS(SELECT 1 FROM entries e WHERE e.conversation_id=1 AND e.id<>u.id AND e.commit_seq BETWEEN u.commit_seq AND a.commit_seq AND json_extract(e.record,'$.kind')='pi.user')
                AND json_extract(t.record,'$.input.kind')='model' AND g.kind='"pi.generation"' AND g.abort_requested=0
                AND json_extract(c.value,'$.type')='toolCall' AND json_extract(c.value,'$.name')='delegate'
                AND json_extract(c.value,'$.id')=json_extract(t.record,'$.input.callId')
                AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.conversationId')=1
                AND json_extract(u.record,'$.kind')='pi.user' AND json_extract(u.record,'$.model[0].role')='user'
                AND json_extract(a.record,'$.kind')='pi.assistant' AND json_extract(a.record,'$.model[0].role')='assistant'
                AND a.id>g.id AND t.id>a.id AND json_extract(u.record,'$.model[0].content')=? AND json_extract(s.record,'$.requestId')=?
                AND NOT EXISTS(SELECT 1 FROM submissions x WHERE x.conversation_id=1 AND x.id!=s.id AND (x.request_id=s.request_id OR x.id BETWEEN s.id AND t.id))
                AND NOT EXISTS(SELECT 1 FROM conversations WHERE owner_task_id=t.id)`)
                .all(JSON.stringify(row.request_event_id), row.first_task_id, original.body, row.request_event_id);
            if (found.length !== 1 || typeof found[0].args !== "string") return false;
            const checked = checkDelegation(this.factory, JSON.parse(found[0].args), 1);
            return checked.ok && createHash("sha256").update(canonical(checked.args)).digest("hex") === row.args_sha256;
        } catch {
            return false;
        } finally {
            pi?.close();
        }
    }

    /** The approval event itself selects one row; no model reconstructs or chooses the arguments. */
    public approval(event: string): string | undefined {
        return this.store.database
            .prepare(
                `SELECT delegation_id AS id FROM delegation_commands WHERE agent_id=? AND event_id=? AND kind='approve' UNION ALL SELECT id FROM delegations WHERE agent_id=? AND approval_event_id=? LIMIT 1`,
            )
            .get(this.agent, event, this.agent, event)?.id as string | undefined;
    }

    public async run(id: string, approval?: string): Promise<string> {
        if (this.opening.has(id)) throw new Error("child_unavailable");
        this.opening.add(id);
        try {
            return await this.execute(id, approval);
        } catch (error) {
            // A foreign provider is not a lost execution: switching back resumes the child where it was.
            if (
                error instanceof Error &&
                ["owner_dm_unavailable", "child_unavailable", "model_mismatch_existing_conversation"].includes(
                    error.message,
                )
            )
                throw error;
            const db = this.store.database;
            db.exec("BEGIN IMMEDIATE");
            try {
                db.prepare(
                    "UPDATE delegations SET state='failed',refusal='execution_lost',finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE agent_id=? AND id=? AND state IN ('approved','running') AND approval_event_id IS ?",
                ).run(this.agent, id, approval ?? null);
                if (approval) this.store.beginExecution(approval);
                db.exec("COMMIT");
            } catch (e) {
                db.exec("ROLLBACK");
                throw e;
            }
            throw error;
        } finally {
            this.opening.delete(id);
        }
    }

    private async execute(id: string, approval?: string): Promise<string> {
        if (!/^[a-f0-9]{8}$/.test(id)) throw new Error("invalid_child_id");
        const { store, agent, factory } = this;
        const db = store.database;
        const row = store.delegation(agent, id);
        const work = db.prepare("SELECT args,phase FROM child_work WHERE agent=? AND id=?").get(agent, id);
        if (
            !row ||
            row.factory_hash !== factory.hash ||
            (row.approval_event_id ?? undefined) !== approval ||
            !!row.needs_owner !== !!approval ||
            !work ||
            typeof work.args !== "string"
        )
            throw new Error("child_not_authorized");
        if (this.foreign(row)) throw new Error("model_mismatch_existing_conversation");
        const check = checkDelegation(factory, JSON.parse(work.args), 1);
        if (
            !check.ok ||
            check.needsOwner !== !!approval ||
            createHash("sha256").update(canonical(check.args)).digest("hex") !== row.args_sha256
        )
            throw new Error("child_not_authorized");
        if (row.child_conversation_id !== null) throw new Error("child_execution_lost");
        if (work.phase !== "reserved") throw new Error("child_execution_lost");
        if (
            approval &&
            !db
                .prepare(
                    "SELECT 1 FROM delegation_commands WHERE agent_id=? AND event_id=? AND delegation_id=? AND kind='approve'",
                )
                .get(agent, approval, id)
        )
            throw new Error("child_not_authorized");
        if (approval && (!this.provenParent(row) || !this.ownerReceipt(row))) throw new Error("child_origin_unproved");
        if (approval && row.state === "approved") {
            if (
                !db
                    .prepare(
                        `UPDATE delegations SET state='running',task_id=? WHERE agent_id=? AND id=? AND state='approved' AND (SELECT count(*) FROM delegations WHERE agent_id=? AND state='running')<?`,
                    )
                    .run(approval, agent, id, agent, factory.limits.max_parallel_children).changes
            )
                throw new Error("child_unavailable");
        }
        const authorize = async (): Promise<void> => {
            if (!(await this.audience())) throw new Error("owner_dm_unavailable");
            if (approval && (!this.ownerReceipt(row) || !this.provenParent(row)))
                throw new Error("child_not_authorized");
            if (db.prepare("SELECT args FROM child_work WHERE agent=? AND id=?").get(agent, id)?.args !== work.args)
                throw new Error("child_not_authorized");
            const current = store.delegation(agent, id);
            if (
                current?.args_sha256 !== row.args_sha256 ||
                current.state !== "running" ||
                current.factory_hash !== factory.hash ||
                current.approval_event_id !== (approval ?? null)
            )
                throw new Error("child_not_authorized");
        };
        await authorize();
        const file = this.childFile(row);
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (!stat && ["-wal", "-shm", "-journal"].some((suffix) => lstatSync(file + suffix, { throwIfNoEntry: false })))
            throw new Error("child_execution_lost");
        if (stat) {
            if (!stat.isFile()) throw new Error("invalid_child_path");
            const pi = new DatabaseSync(file, { readOnly: true });
            try {
                if (
                    pi
                        .prepare(
                            "SELECT 1 FROM submissions UNION ALL SELECT 1 FROM tasks UNION ALL SELECT 1 FROM entries UNION ALL SELECT 1 FROM conversations WHERE id!=1 LIMIT 1",
                        )
                        .get()
                )
                    throw new Error("child_execution_lost");
            } finally {
                pi.close();
            }
        }
        const pi = await PiConversation.open(
            file,
            check.args.role,
            childInstructions(check.args.role, check.role),
            typeof this.model === "string" ? this.model : this.model(row.model_tier),
            undefined,
            authorize,
            this.installation,
            new ConversationUsage(db, agent, { child: id }),
            undefined,
            factory.limits.max_child_turns,
        );
        try {
            this.active.set(id, pi);
            await authorize();
            if (
                !db
                    .prepare("UPDATE child_work SET phase='dispatch' WHERE agent=? AND id=? AND phase='reserved'")
                    .run(agent, id).changes
            )
                throw new Error("child_execution_lost");
            store.delegationChild(agent, id, id);
            const answer = await pi.reply(this.childInput(row), brief(check.args));
            await authorize();
            this.complete(row, answer);
            return answer;
        } finally {
            this.active.delete(id);
            await pi.close();
        }
    }
}
