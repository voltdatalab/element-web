/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { MachineArtifact } from "./MachineArtifact.ts";
import type { RoomGrant, RoomTurn, RoomControl } from "./roomSharingTypes.ts";
import type {
    Delegation,
    DelegationClaim,
    DelegationCommandKind,
    DelegationCommandResult,
    DelegationReply,
    DelegationRequest,
} from "./delegationTypes.ts";

/** Persisted provisioning operation. Secrets are confined to the private service state directory. */
export interface Agent {
    id: string;
    owner: string;
    request_key: string;
    name: string;
    description: string;
    status: "preparing" | "ready" | "failed";
    password: string;
    bot_token: string | null;
    room_id: string | null;
}

/** Durable agent registration and admission queue, owned by one service process. */
export class AgentStore {
    public readonly database: DatabaseSync;

    public constructor(path: string) {
        this.database = new DatabaseSync(path);
        this.database.exec(`
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS agents (
                id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_key TEXT NOT NULL,
                name TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL,
                password TEXT NOT NULL, bot_token TEXT, room_id TEXT,
                UNIQUE(owner, request_key)
            );
            CREATE TABLE IF NOT EXISTS artifacts (
                id TEXT NOT NULL, agent_id TEXT NOT NULL, path TEXT NOT NULL,
                content TEXT NOT NULL, sha256 TEXT NOT NULL, media_json TEXT,
                delivered INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(agent_id,id)
            );
            CREATE TABLE IF NOT EXISTS messages (
                event_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, body TEXT NOT NULL,
                answer TEXT, delivered INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS room_grants (
                agent_id TEXT NOT NULL, room_id TEXT NOT NULL, revision INTEGER NOT NULL,
                state TEXT NOT NULL, audience_json TEXT NOT NULL, sync_token TEXT, await_room INTEGER NOT NULL DEFAULT 1,
                PRIMARY KEY(agent_id, room_id)
            );
            CREATE TABLE IF NOT EXISTS room_controls (
                agent_id TEXT NOT NULL, event_id TEXT NOT NULL, room_id TEXT NOT NULL,
                revision INTEGER NOT NULL, kind TEXT NOT NULL, reply TEXT, delivered INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(agent_id, event_id)
            );
            CREATE TABLE IF NOT EXISTS room_ignored_events (
                agent_id TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY(agent_id,event_id)
            );
            CREATE TABLE IF NOT EXISTS room_turns (
                agent_id TEXT NOT NULL, event_id TEXT NOT NULL, room_id TEXT NOT NULL,
                revision INTEGER NOT NULL, sender TEXT NOT NULL, body TEXT NOT NULL, answer TEXT,
                state TEXT NOT NULL DEFAULT 'pending', encrypted_json TEXT, PRIMARY KEY(agent_id, event_id)
            );
            CREATE TABLE IF NOT EXISTS delegations (
                agent_id TEXT NOT NULL, id TEXT NOT NULL, request_event_id TEXT NOT NULL,
                first_task_id TEXT NOT NULL, task_id TEXT, factory_id TEXT NOT NULL, factory_hash TEXT NOT NULL,
                role TEXT NOT NULL, station TEXT NOT NULL, model_tier TEXT NOT NULL, args_sha256 TEXT NOT NULL,
                needs_owner INTEGER NOT NULL, state TEXT NOT NULL, child_conversation_id TEXT,
                approval_event_id TEXT, preview TEXT NOT NULL, inputs_chars INTEGER NOT NULL,
                evidence_chars INTEGER NOT NULL, refusal TEXT, PRIMARY KEY(agent_id, id)
            );
            CREATE TABLE IF NOT EXISTS delegation_commands (
                agent_id TEXT NOT NULL, event_id TEXT NOT NULL, delegation_id TEXT NOT NULL, kind TEXT NOT NULL,
                PRIMARY KEY(agent_id, event_id)
            );
            CREATE TABLE IF NOT EXISTS owner_sync (
                agent_id TEXT PRIMARY KEY, cursor TEXT
            );
            CREATE TABLE IF NOT EXISTS owner_warning_rate (
                agent_id TEXT PRIMARY KEY, last_delivery INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS owner_notices (
                agent_id TEXT NOT NULL, event_id TEXT NOT NULL, delegation_id TEXT NOT NULL, kind TEXT NOT NULL,
                delivered INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(agent_id,event_id,delegation_id,kind)
            );
            CREATE INDEX IF NOT EXISTS owner_notice_pending ON owner_notices(agent_id) WHERE delivered=0;
            INSERT OR IGNORE INTO owner_notices (agent_id,event_id,delegation_id,kind)
                SELECT d.agent_id,d.request_event_id,d.id,'request' FROM delegations d JOIN messages m
                ON m.agent_id=d.agent_id AND m.event_id=d.request_event_id
                WHERE d.state='awaiting_owner' AND m.delivered=0;
        `);
    }

    public create(owner: string, key: string, name: string, description: string): Agent {
        const existing = this.database
            .prepare("SELECT * FROM agents WHERE owner = ? AND request_key = ?")
            .get(owner, key) as unknown as Agent | undefined;
        if (existing) {
            if (existing.name !== name || existing.description !== description) {
                throw new Error("request_conflict");
            }
            return existing;
        }
        const id = randomUUID();
        this.database
            .prepare("INSERT INTO agents VALUES (?, ?, ?, ?, ?, 'preparing', ?, NULL, NULL)")
            .run(id, owner, key, name, description, randomUUID());
        return this.get(id)!;
    }

    public get(id: string): Agent | undefined {
        return this.database.prepare("SELECT * FROM agents WHERE id = ?").get(id) as unknown as Agent | undefined;
    }

    public all(): Agent[] {
        return this.database.prepare("SELECT * FROM agents").all() as unknown as Agent[];
    }

    public token(id: string, token: string): void {
        this.database.prepare("UPDATE agents SET bot_token = ?, password = '' WHERE id = ?").run(token, id);
    }

    public room(id: string, roomId: string): void {
        this.database.prepare("UPDATE agents SET room_id = ? WHERE id = ?").run(roomId, id);
    }

    public status(id: string, status: Agent["status"]): void {
        this.database.prepare("UPDATE agents SET status = ? WHERE id = ?").run(status, id);
    }

    public admit(agent: Agent, eventId: string, body: string): void {
        this.database
            .prepare("INSERT OR IGNORE INTO messages (event_id, agent_id, body) VALUES (?, ?, ?)")
            .run(eventId, agent.id, body);
    }

    public pending(
        agentId: string,
        separateNotices = false,
    ): { event_id: string; body: string; answer: string | null }[] {
        return this.database
            .prepare(`SELECT event_id, body, answer FROM messages m WHERE agent_id=? AND delivered=0
                AND (?=0 OR NOT EXISTS (SELECT 1 FROM owner_notices n WHERE n.agent_id=m.agent_id
                    AND n.event_id=m.event_id AND n.kind='fixed')) ORDER BY rowid`)
            .all(agentId, Number(separateNotices)) as unknown as {
            event_id: string;
            body: string;
            answer: string | null;
        }[];
    }

    public answer(eventId: string, answer: string): void {
        this.database.prepare("UPDATE messages SET answer = ? WHERE event_id = ?").run(answer, eventId);
    }

    public artifact(agentId: string, id: string, file: MachineArtifact): void {
        const old = this.database
            .prepare("SELECT sha256,path FROM artifacts WHERE agent_id=? AND id=?")
            .get(agentId, id);
        if (old && (old.sha256 !== file.sha256 || old.path !== file.path)) throw new Error("artifact_conflict");
        this.database
            .prepare("INSERT OR IGNORE INTO artifacts (id,agent_id,path,content,sha256) VALUES (?,?,?,?,?)")
            .run(id, agentId, file.path, file.content, file.sha256);
    }

    public pendingArtifacts(agentId: string): (MachineArtifact & { id: string; media_json: string | null })[] {
        return this.database
            .prepare(
                "SELECT id,path,content,sha256,media_json FROM artifacts WHERE agent_id=? AND delivered=0 ORDER BY rowid",
            )
            .all(agentId) as unknown as (MachineArtifact & { id: string; media_json: string | null })[];
    }

    public artifactMedia(agentId: string, id: string, media: string): void {
        this.database.prepare("UPDATE artifacts SET media_json=? WHERE agent_id=? AND id=?").run(media, agentId, id);
    }

    public artifactDelivered(agentId: string, id: string): void {
        this.database.prepare("UPDATE artifacts SET delivered=1,content='' WHERE agent_id=? AND id=?").run(agentId, id);
    }

    public delivered(eventId: string): void {
        this.database.prepare("UPDATE messages SET delivered = 1 WHERE event_id = ?").run(eventId);
    }

    /** Owner control admission atomically fences old turns before any asynchronous work. */
    public roomControl(agentId: string, eventId: string, roomId: string, kind: RoomControl["kind"]): void {
        this.database.exec("BEGIN IMMEDIATE");
        try {
            const existing = this.database
                .prepare("SELECT 1 FROM room_controls WHERE agent_id=? AND event_id=?")
                .get(agentId, eventId);
            if (!existing) {
                let revision = 0;
                if (kind !== "help") {
                    revision = (this.grant(agentId, roomId)?.revision ?? 0) + 1;
                    this.blockRoom(agentId, roomId);
                    this.database
                        .prepare("UPDATE room_controls SET delivered=-1 WHERE agent_id=? AND room_id=? AND delivered=0")
                        .run(agentId, roomId);
                    this.database
                        .prepare(`INSERT INTO room_grants VALUES (?,?,?,?,?,NULL,1)
                        ON CONFLICT(agent_id,room_id) DO UPDATE SET revision=excluded.revision,state=excluded.state,
                        audience_json='[]',sync_token=NULL,await_room=1`)
                        .run(agentId, roomId, revision, kind === "share" ? "checking" : "revoked", "[]");
                }
                this.database
                    .prepare("INSERT INTO room_controls (agent_id,event_id,room_id,revision,kind) VALUES (?,?,?,?,?)")
                    .run(agentId, eventId, roomId, revision, kind);
            }
            this.database.exec("COMMIT");
        } catch (error) {
            this.database.exec("ROLLBACK");
            throw error;
        }
    }

    public grant(agentId: string, roomId: string): RoomGrant | undefined {
        return this.database
            .prepare("SELECT * FROM room_grants WHERE agent_id=? AND room_id=?")
            .get(agentId, roomId) as unknown as RoomGrant | undefined;
    }

    public grants(agentId: string): RoomGrant[] {
        return this.database
            .prepare("SELECT * FROM room_grants WHERE agent_id=?")
            .all(agentId) as unknown as RoomGrant[];
    }

    public controls(agentId: string): RoomControl[] {
        return this.database
            .prepare("SELECT * FROM room_controls WHERE agent_id=? AND delivered=0 ORDER BY rowid")
            .all(agentId) as unknown as RoomControl[];
    }

    public controlReply(agentId: string, eventId: string, reply: string): void {
        this.database
            .prepare("UPDATE room_controls SET reply=? WHERE agent_id=? AND event_id=? AND reply IS NULL")
            .run(reply, agentId, eventId);
    }

    public controlPending(agentId: string, eventId: string): boolean {
        return !!this.database
            .prepare("SELECT 1 FROM room_controls WHERE agent_id=? AND event_id=? AND delivered=0")
            .get(agentId, eventId);
    }

    public controlDelivered(agentId: string, eventId: string): void {
        this.database
            .prepare("UPDATE room_controls SET delivered=1 WHERE agent_id=? AND event_id=?")
            .run(agentId, eventId);
    }

    public roomAlreadyJoined(grant: RoomGrant): void {
        this.database
            .prepare(
                "UPDATE room_grants SET await_room=0 WHERE agent_id=? AND room_id=? AND revision=? AND state='checking'",
            )
            .run(grant.agent_id, grant.room_id, grant.revision);
    }

    public roomSync(grant: RoomGrant, token: string): void {
        this.database
            .prepare(
                "UPDATE room_grants SET sync_token=? WHERE agent_id=? AND room_id=? AND revision=? AND state='checking' AND sync_token IS NULL",
            )
            .run(token, grant.agent_id, grant.room_id, grant.revision);
    }

    public activateRoom(grant: RoomGrant, audience: string[]): boolean {
        return (
            this.database
                .prepare(
                    "UPDATE room_grants SET state='active',audience_json=? WHERE agent_id=? AND room_id=? AND revision=? AND state='checking' AND sync_token IS NOT NULL",
                )
                .run(JSON.stringify(audience), grant.agent_id, grant.room_id, grant.revision).changes === 1
        );
    }

    private blockRoom(agentId: string, roomId: string): void {
        this.database
            .prepare(
                "UPDATE room_turns SET state=CASE WHEN state='sending' THEN 'uncertain' ELSE 'blocked' END WHERE agent_id=? AND room_id=? AND state IN ('pending','sending')",
            )
            .run(agentId, roomId);
    }

    /** Suspending a revision also quarantines its queued and uncertain publications. */
    public suspendRoom(grant: RoomGrant): void {
        this.database.exec("BEGIN IMMEDIATE");
        try {
            const changed = this.database
                .prepare(
                    "UPDATE room_grants SET state='suspended' WHERE agent_id=? AND room_id=? AND revision=? AND state IN ('active','checking')",
                )
                .run(grant.agent_id, grant.room_id, grant.revision).changes;
            if (changed) this.blockRoom(grant.agent_id, grant.room_id);
            this.database.exec("COMMIT");
        } catch (error) {
            this.database.exec("ROLLBACK");
            throw error;
        }
    }

    /** Retain only IDs from discarded initial timelines, including a replay after a cursor-save interruption. */
    public ignoreRoomEvents(agentId: string, eventIds: string[]): void {
        const insert = this.database.prepare("INSERT OR IGNORE INTO room_ignored_events VALUES (?,?)");
        for (const eventId of eventIds) insert.run(agentId, eventId);
    }

    public roomEventIgnored(agentId: string, eventId: string): boolean {
        return !!this.database
            .prepare("SELECT 1 FROM room_ignored_events WHERE agent_id=? AND event_id=?")
            .get(agentId, eventId);
    }

    public admitRoom(grant: RoomGrant, eventId: string, sender: string, body: string): void {
        this.database
            .prepare(`INSERT OR IGNORE INTO room_turns (agent_id,event_id,room_id,revision,sender,body)
            SELECT agent_id,?,room_id,revision,?,? FROM room_grants
            WHERE agent_id=? AND room_id=? AND revision=? AND state='active'`)
            .run(eventId, sender, body, grant.agent_id, grant.room_id, grant.revision);
    }

    public roomTurns(grant: RoomGrant): RoomTurn[] {
        return this.database
            .prepare(
                "SELECT * FROM room_turns WHERE agent_id=? AND room_id=? AND revision=? AND state IN ('pending','sending') ORDER BY rowid",
            )
            .all(grant.agent_id, grant.room_id, grant.revision) as unknown as RoomTurn[];
    }

    public roomAnswer(turn: RoomTurn, answer: string): void {
        this.database
            .prepare("UPDATE room_turns SET answer=? WHERE agent_id=? AND event_id=? AND state='pending'")
            .run(answer, turn.agent_id, turn.event_id);
    }

    public roomSending(turn: RoomTurn, encrypted: string): boolean {
        return (
            this.database
                .prepare(`UPDATE room_turns SET state='sending',encrypted_json=? WHERE agent_id=? AND event_id=? AND state IN ('pending','sending')
            AND EXISTS (SELECT 1 FROM room_grants WHERE agent_id=? AND room_id=? AND revision=? AND state='active')`)
                .run(encrypted, turn.agent_id, turn.event_id, turn.agent_id, turn.room_id, turn.revision).changes === 1
        );
    }

    public roomDelivered(turn: RoomTurn): void {
        this.database
            .prepare(
                "UPDATE room_turns SET state='delivered' WHERE agent_id=? AND event_id=? AND state IN ('sending','uncertain')",
            )
            .run(turn.agent_id, turn.event_id);
    }

    /**
     * Record a `delegate` call or find the one it repeats, inside one write transaction. A replayed call gets its own
     * row back; a call needing the owner's OK claims an approved row with the same arguments, or waits; any new row
     * must fit the per-request and parallel limits.
     */
    public claimDelegation(request: DelegationRequest): DelegationClaim {
        return this.transaction(() => {
            const select = "SELECT * FROM delegations WHERE agent_id=? AND ";
            let own = this.database
                .prepare(select + "(task_id=? OR (first_task_id=? AND task_id IS NULL)) ORDER BY rowid LIMIT 1")
                .get(request.agentId, request.taskId, request.taskId) as unknown as Delegation | undefined;
            // A turn started by an approval may only resume the delegation it approves; it opens no new quota.
            const approved = own
                ? undefined
                : (this.database
                      .prepare(select + "approval_event_id=?")
                      .get(request.agentId, request.requestEventId) as unknown as Delegation | undefined);
            if (approved) {
                if (approved.state === "aborted") return { kind: "refused", code: "delegation_aborted" };
                if (approved.state === "refused") return { kind: "refused", code: "factory_changed" };
                if (
                    approved.state !== "approved" ||
                    approved.task_id !== null ||
                    approved.args_sha256 !== request.argsSha256
                )
                    return { kind: "refused", code: "approval_turn_only" };
                own = approved;
            }
            if (own) {
                if (own.args_sha256 !== request.argsSha256) return { kind: "refused", code: "delegation_conflict" };
                if (own.state === "aborted") return { kind: "refused", code: "delegation_aborted" };
                if (own.state === "refused") return { kind: "refused", code: "factory_changed" };
                // A child accepted under one factory version is never started or continued under another.
                if ((own.state === "approved" || own.state === "running") && own.factory_hash !== request.factoryHash) {
                    this.database
                        .prepare(
                            "UPDATE delegations SET state='refused',refusal='factory_changed',task_id=? WHERE agent_id=? AND id=?",
                        )
                        .run(request.taskId, request.agentId, own.id);
                    return { kind: "refused", code: "factory_changed" };
                }
                if (own.state === "awaiting_owner") return { kind: "awaiting_owner", delegation: own };
                if (own.state !== "approved") return { kind: "run", delegation: own };
                // A replay of the original tool task cannot consume the approval turn's authority.
                if (request.requestEventId !== own.approval_event_id)
                    return { kind: "refused", code: "approval_turn_only" };
                if (this.runningDelegations(request.agentId) >= request.maxParallelChildren)
                    return { kind: "refused", code: "max_parallel_children" };
                this.database
                    .prepare("UPDATE delegations SET state='running',task_id=? WHERE agent_id=? AND id=?")
                    .run(request.taskId, request.agentId, own.id);
                return { kind: "run", delegation: this.delegation(request.agentId, own.id)! };
            }
            const count = this.database
                .prepare("SELECT COUNT(*) AS count FROM delegations WHERE agent_id=? AND request_event_id=?")
                .get(request.agentId, request.requestEventId)!.count as number;
            if (count >= request.maxChildrenPerRequest) return { kind: "refused", code: "max_children_per_request" };
            // A row that waits for the owner runs nothing yet; the parallel limit applies when it is claimed.
            if (!request.needsOwner && this.runningDelegations(request.agentId) >= request.maxParallelChildren)
                return { kind: "refused", code: "max_parallel_children" };
            if (this.delegation(request.agentId, request.id)) return { kind: "refused", code: "delegation_conflict" };
            this.database
                .prepare(
                    `INSERT INTO delegations (agent_id,id,request_event_id,first_task_id,task_id,factory_id,factory_hash,
                        role,station,model_tier,args_sha256,needs_owner,state,preview,inputs_chars,evidence_chars)
                        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                )
                .run(
                    request.agentId,
                    request.id,
                    request.requestEventId,
                    request.taskId,
                    request.needsOwner ? null : request.taskId,
                    request.factoryId,
                    request.factoryHash,
                    request.role,
                    request.station,
                    request.modelTier,
                    request.argsSha256,
                    request.needsOwner ? 1 : 0,
                    request.needsOwner ? "awaiting_owner" : "running",
                    request.preview,
                    request.inputsChars,
                    request.evidenceChars,
                );
            if (request.needsOwner)
                this.queueOwnerNotice(request.agentId, request.requestEventId, request.id, "request");
            const delegation = this.delegation(request.agentId, request.id)!;
            return request.needsOwner ? { kind: "awaiting_owner", delegation } : { kind: "run", delegation };
        });
    }

    /** Last contiguous sync processed for this DM. No cursor means its next timeline is history. */
    public ownerCursor(agent: string): string | undefined {
        return this.database.prepare("SELECT cursor FROM owner_sync WHERE agent_id=?").get(agent)?.cursor as
            | string
            | undefined;
    }

    public ownerSync(agent: string, cursor: string | null): void {
        this.database.prepare("INSERT OR REPLACE INTO owner_sync VALUES (?,?)").run(agent, cursor);
    }

    /** Never retain the sender, supplied command or its target. Even suppressed events cannot alert on replay. */
    public unauthorizedAttempt(agent: string, event: string): boolean {
        return this.transaction(() => {
            if (this.roomEventIgnored(agent, event)) return false;
            this.ignoreRoomEvents(agent, [event]);
            if (
                this.database
                    .prepare(`SELECT 1 FROM owner_notices WHERE agent_id=? AND kind='warning' AND delivered=0
                UNION ALL SELECT 1 FROM owner_warning_rate WHERE agent_id=? AND last_delivery > unixepoch()-3600 LIMIT 1`)
                    .get(agent, agent)
            )
                return false;
            this.queueOwnerNotice(agent, event, "", "warning");
            return true;
        });
    }

    private queueOwnerNotice(
        agent: string,
        event: string,
        id: string,
        kind: "request" | "approved" | "fixed" | "warning",
    ): void {
        this.database
            .prepare("INSERT INTO owner_notices (agent_id,event_id,delegation_id,kind) VALUES (?,?,?,?)")
            .run(agent, event, id, kind);
    }

    /** Oldest undelivered notice, independent of the model turn and ordinary DM queue. */
    public nextOwnerNotice(
        agent: string,
    ): { event_id: string; delegation_id: string; kind: string; answer: string | null } | undefined {
        return this.database
            .prepare(`SELECT n.event_id,n.delegation_id,n.kind,m.answer FROM owner_notices n
            LEFT JOIN messages m ON n.kind='fixed' AND m.event_id=n.event_id AND m.agent_id=n.agent_id
            WHERE n.agent_id=? AND n.delivered=0 AND (n.kind!='fixed' OR m.delivered=0) ORDER BY n.rowid LIMIT 1`)
            .get(agent) as { event_id: string; delegation_id: string; kind: string; answer: string | null } | undefined;
    }

    /** Mark both parts of a fixed command reply delivered together. */
    public ownerNoticeDelivered(agent: string, event: string, id: string, kind: string): void {
        this.transaction(() => {
            this.database
                .prepare(`UPDATE owner_notices SET delivered=1
                WHERE agent_id=? AND event_id=? AND delegation_id=? AND kind=?`)
                .run(agent, event, id, kind);
            if (kind === "warning")
                this.database.prepare("INSERT OR REPLACE INTO owner_warning_rate VALUES (?,unixepoch())").run(agent);
            if (kind === "fixed") this.delivered(event);
        });
    }

    private runningDelegations(agentId: string): number {
        return this.database
            .prepare("SELECT COUNT(*) AS count FROM delegations WHERE agent_id=? AND state='running'")
            .get(agentId)!.count as number;
    }

    public delegation(agentId: string, id: string): Delegation | undefined {
        return this.database
            .prepare("SELECT * FROM delegations WHERE agent_id=? AND id=?")
            .get(agentId, id) as unknown as Delegation | undefined;
    }

    public delegations(agentId: string): Delegation[] {
        return this.database
            .prepare("SELECT * FROM delegations WHERE agent_id=? ORDER BY rowid")
            .all(agentId) as unknown as Delegation[];
    }

    /** Delegations a turn left waiting for the owner, for the fixed notice sent with that turn's answer. */
    public awaitingDelegations(agentId: string, requestEventId: string): Delegation[] {
        return this.database
            .prepare(
                "SELECT * FROM delegations WHERE agent_id=? AND request_event_id=? AND state='awaiting_owner' ORDER BY rowid",
            )
            .all(agentId, requestEventId) as unknown as Delegation[];
    }

    /** Bind the child conversation once; a different child for the same delegation is a conflict. */
    public delegationChild(agentId: string, id: string, conversationId: string): void {
        const changed = this.database
            .prepare(
                "UPDATE delegations SET child_conversation_id=? WHERE agent_id=? AND id=? AND (child_conversation_id IS NULL OR child_conversation_id=?)",
            )
            .run(conversationId, agentId, id, conversationId).changes;
        if (changed !== 1) throw new Error("delegation_conflict");
    }

    /** End a running delegation; false when it was not running, for example after the owner cancelled it. */
    public finishDelegation(agentId: string, id: string, state: "done" | "failed"): boolean {
        return (
            this.database
                .prepare("UPDATE delegations SET state=? WHERE agent_id=? AND id=? AND state='running'")
                .run(state, agentId, id).changes === 1
        );
    }

    /**
     * Apply an owner command once per Matrix event, together with the DM message that answers it. Approval moves only
     * an awaiting delegation recorded under `factoryHash`, the factory loaded now; one recorded under another version
     * is refused for good. Cancelling aborts any delegation that can still change, for good, and closes its approval
     * turn when that turn has not run yet.
     */
    public delegationCommand(
        agentId: string,
        eventId: string,
        kind: DelegationCommandKind,
        id: string,
        factoryHash: string,
        message: (reply: DelegationReply) => { body: string; answer: string | null },
    ): DelegationCommandResult {
        return this.transaction(() => {
            if (
                this.database
                    .prepare(`SELECT 1 FROM delegation_commands WHERE agent_id=? AND event_id=?
                        UNION ALL SELECT 1 FROM messages WHERE event_id=? LIMIT 1`)
                    .get(agentId, eventId, eventId)
            )
                return { outcome: "duplicate" };
            const row = this.delegation(agentId, id);
            const previous = row?.state;
            let outcome: "applied" | "rejected" | "factory_changed";
            if (kind === "approve" && row?.state === "awaiting_owner" && row.factory_hash !== factoryHash) {
                this.database
                    .prepare(
                        "UPDATE delegations SET state='refused',refusal='factory_changed' WHERE agent_id=? AND id=?",
                    )
                    .run(agentId, id);
                outcome = "factory_changed";
            } else if (kind === "invalid") {
                outcome = "rejected";
            } else if (kind === "deny") {
                const changed = this.database
                    .prepare(`UPDATE delegations SET state='aborted',refusal='owner_denied'
                    WHERE agent_id=? AND id=? AND state='awaiting_owner'`)
                    .run(agentId, id).changes;
                outcome = changed === 1 ? "applied" : "rejected";
            } else {
                const changed =
                    kind === "approve"
                        ? this.database
                              .prepare(
                                  "UPDATE delegations SET state='approved',approval_event_id=? WHERE agent_id=? AND id=? AND state='awaiting_owner'",
                              )
                              .run(eventId, agentId, id).changes
                        : this.database
                              .prepare(
                                  "UPDATE delegations SET state='aborted' WHERE agent_id=? AND id=? AND state IN ('awaiting_owner','approved','running')",
                              )
                              .run(agentId, id).changes;
                outcome = changed === 1 ? "applied" : "rejected";
            }
            // The approval turn of a delegation cancelled before it ran is answered without asking the model.
            if (kind === "cancel" && outcome === "applied" && previous === "approved" && row?.approval_event_id) {
                this.database
                    .prepare(
                        "UPDATE messages SET answer=? WHERE event_id=? AND agent_id=? AND answer IS NULL AND delivered=0",
                    )
                    .run(message("approval_closed").answer, row.approval_event_id, agentId);
            }
            this.database.prepare("INSERT INTO delegation_commands VALUES (?,?,?,?)").run(agentId, eventId, id, kind);
            if (kind === "approve" && outcome === "applied") this.queueOwnerNotice(agentId, eventId, id, "approved");
            const reply = message(outcome);
            if (reply.answer !== null) this.queueOwnerNotice(agentId, eventId, id, "fixed");
            this.database
                .prepare("INSERT OR IGNORE INTO messages (event_id, agent_id, body, answer) VALUES (?,?,?,?)")
                .run(eventId, agentId, reply.body, reply.answer);
            return previous === undefined ? { outcome } : { outcome, previous };
        });
    }

    private transaction<T>(work: () => T): T {
        this.database.exec("BEGIN IMMEDIATE");
        try {
            const result = work();
            this.database.exec("COMMIT");
            return result;
        } catch (error) {
            this.database.exec("ROLLBACK");
            throw error;
        }
    }

    public close(): void {
        this.database.close();
    }
}
