/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { MachineArtifact } from "./MachineArtifact.ts";
import { blockedBody, commandWarning, dmWarning, roomWarning, secretKinds, type SecretKind } from "./secretBarrier.ts";
import type { StatusReceipt } from "./TurnStatus.ts";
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

/** Columns added to `turn_status` after its first version. */
const turnStatusColumns = [
    ["sent_text", "TEXT"],
    ["pending_seq", "INTEGER"],
    ["pending_text", "TEXT"],
    ["edited_at", "INTEGER"],
    ["attempted_at", "INTEGER"],
] as const;

/** A DM status message: its turn, event, state, the last text accepted and when. */
export interface TurnStatusRow {
    kind: "turn" | "approval";
    status_event_id: string;
    state: string;
    sent_text: string | null;
    edited_at: number | null;
    /** The edit reserved but not confirmed, and when its PUT was last attempted. */
    pending_seq: number | null;
    pending_text: string | null;
    attempted_at: number | null;
}

/** One `run_command` as the service recorded it; `result_json` holds metadata, never output. */
export interface MachineCommand {
    call_id: string;
    agent_id: string;
    event_id: string;
    pi_call_id: string;
    state: "reserved" | "completed" | "timed_out" | "not_started" | "uncertain";
    release_state: "pending" | "done" | null;
    ack_state: "pending" | "done" | null;
    deadline: number;
    result_json: string | null;
    created: number;
}

/** Durable agent registration and admission queue, owned by one service process. */
export class AgentStore {
    public readonly database: DatabaseSync;

    public constructor(path: string) {
        this.database = new DatabaseSync(path);
        this.database.function("factory_writer", () => 1);
        this.database.function("turn_recovery_writer", () => 1);
        this.database.exec(`
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS agents (
                id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_key TEXT NOT NULL,
                name TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL,
                password TEXT NOT NULL, bot_token TEXT, room_id TEXT,
                UNIQUE(owner, request_key)
            );
            CREATE TABLE IF NOT EXISTS usage_calls (
                receipt TEXT PRIMARY KEY, conversation TEXT NOT NULL, scope TEXT NOT NULL, day TEXT NOT NULL,
                provider TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL,
                outcome TEXT, input_tokens INTEGER, output_tokens INTEGER
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS provisioned_machines (agent_id TEXT PRIMARY KEY);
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
            CREATE TABLE IF NOT EXISTS turn_pi_files (
                agent_id TEXT NOT NULL, event_id TEXT NOT NULL,
                file TEXT NOT NULL CHECK(file IN ('pi.sqlite','pi-anthropic.sqlite')), PRIMARY KEY(agent_id,event_id)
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
            CREATE TABLE IF NOT EXISTS factory_ignored_dm (agent_id TEXT NOT NULL,event_id TEXT NOT NULL, PRIMARY KEY(agent_id,event_id));
            CREATE TABLE IF NOT EXISTS factory_dm_class(agent_id TEXT NOT NULL,event_id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('command','other')),PRIMARY KEY(agent_id,event_id));
            CREATE TABLE IF NOT EXISTS factory_released (agent TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS factory_parents (agent TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS factory_provider (
                id INTEGER PRIMARY KEY CHECK(id=1),
                file TEXT NOT NULL CHECK(file IN ('pi.sqlite','pi-anthropic.sqlite'))
            );
            CREATE TABLE IF NOT EXISTS child_work (
                agent TEXT NOT NULL, id TEXT NOT NULL, args TEXT NOT NULL, phase TEXT NOT NULL, PRIMARY KEY(agent,id)
            );
            CREATE TABLE IF NOT EXISTS owner_sync (
                agent_id TEXT PRIMARY KEY, cursor TEXT
            );
            CREATE TABLE IF NOT EXISTS owner_warning_rate (
                agent_id TEXT PRIMARY KEY, last_delivery INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS secret_blocks (
                agent_id TEXT NOT NULL, event_id TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('dm','room','command')),
                room_id TEXT NOT NULL, kinds_json TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(agent_id,event_id)
            );
            CREATE TABLE IF NOT EXISTS turn_status (
                agent_id TEXT NOT NULL, event_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('turn','approval')),
                status_event_id TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
                state TEXT NOT NULL DEFAULT 'working' CHECK(state IN ('working','final')), PRIMARY KEY(agent_id,event_id)
            );
            CREATE TABLE IF NOT EXISTS machine_commands (
                call_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, event_id TEXT NOT NULL, pi_call_id TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('reserved','completed','timed_out','not_started','uncertain')),
                release_state TEXT CHECK(release_state IN ('pending','done')), deadline INTEGER NOT NULL,
                result_json TEXT, created INTEGER NOT NULL, ack_state TEXT CHECK(ack_state IN ('pending','done'))
            );
            CREATE TABLE IF NOT EXISTS turn_blocks (
                agent_id TEXT NOT NULL, event_id TEXT NOT NULL, call_id TEXT NOT NULL, at INTEGER NOT NULL,
                PRIMARY KEY(agent_id,event_id)
            );
            CREATE TABLE IF NOT EXISTS owner_notices (
                agent_id TEXT NOT NULL, event_id TEXT NOT NULL, delegation_id TEXT NOT NULL, kind TEXT NOT NULL,
                delivered INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(agent_id,event_id,delegation_id,kind)
            );
            CREATE VIEW IF NOT EXISTS factory_recovery_counts AS
                SELECT scope,classification,count(*) AS total FROM (
                    SELECT 'child' AS scope, CASE WHEN d.state='failed' OR (d.state='running' AND coalesce(w.phase,'unknown')!='reserved') THEN 'execution_lost'
                    WHEN d.state='awaiting_owner' THEN 'awaiting_owner' ELSE 'resumable' END AS classification
                    FROM delegations d LEFT JOIN child_work w ON w.agent=d.agent_id AND w.id=d.id
                    WHERE d.state IN ('awaiting_owner','approved','running') OR d.refusal='execution_lost'
                    UNION ALL SELECT 'notice', CASE WHEN delivered=-3 THEN 'delivery_uncertain' ELSE 'resumable' END FROM owner_notices WHERE delivered!=1
                ) GROUP BY scope,classification;
            CREATE INDEX IF NOT EXISTS owner_notice_pending ON owner_notices(agent_id) WHERE delivered=0;
            INSERT OR IGNORE INTO owner_notices (agent_id,event_id,delegation_id,kind)
                SELECT d.agent_id,d.request_event_id,d.id,'request' FROM delegations d JOIN messages m
                ON m.agent_id=d.agent_id AND m.event_id=d.request_event_id
                WHERE d.state='awaiting_owner' AND m.delivered=0;
        `);
        // Text the homeserver accepted, the edit reserved but not confirmed, and when the last one was accepted.
        // Every missing column is added in one transaction, and each is checked, so an upgrade interrupted by an
        // earlier binary that committed them one by one is completed here.
        this.transaction(() => {
            const present = new Set(
                this.database
                    .prepare("SELECT name FROM pragma_table_info('turn_status')")
                    .all()
                    .map((row) => row.name),
            );
            for (const [name, type] of turnStatusColumns)
                if (!present.has(name)) this.database.exec(`ALTER TABLE turn_status ADD COLUMN ${name} ${type}`);
        });
        // Legacy delivered=0 means eligible. Negative receipts are deliberately invisible to old queues:
        // -1 superseded control, -2 execution started without an API result, -3 external delivery reserved, -4 legacy execution without a fence.
        // The old service calls status(preparing) before opening Pi, including on recovery.
        // A connection-local function makes that entrypoint fail closed for an old binary.
        // Stores written by the first run_command round have no ack_state: their ran commands still need one.
        this.database.exec("BEGIN IMMEDIATE");
        try {
            if (
                !this.database
                    .prepare("SELECT 1 FROM pragma_table_info('machine_commands') WHERE name='ack_state'")
                    .get()
            )
                this.database
                    .exec(`ALTER TABLE machine_commands ADD COLUMN ack_state TEXT CHECK(ack_state IN ('pending','done'));
                    UPDATE machine_commands SET ack_state='pending' WHERE state IN ('completed','timed_out');`);
            this.database.exec("COMMIT");
        } catch (error) {
            this.database.exec("ROLLBACK");
            this.close();
            throw error;
        }
        this.database.exec("BEGIN IMMEDIATE");
        try {
            const migrated = this.database
                .prepare("SELECT 1 FROM pragma_table_info('artifacts') WHERE name='event_id'")
                .get();
            if (!migrated)
                this.database.exec(`
                ALTER TABLE artifacts ADD COLUMN event_id TEXT;
                UPDATE messages SET delivered=CASE WHEN answer IS NULL THEN -4 ELSE -3 END WHERE delivered=0;
                UPDATE artifacts SET delivered=-3 WHERE delivered=0;
                UPDATE room_controls SET delivered=-3 WHERE delivered=0 AND reply IS NOT NULL;
                UPDATE room_turns SET state='legacy_lost' WHERE state='pending' AND answer IS NULL;
                UPDATE room_turns SET state='delivery_uncertain' WHERE state IN ('sending','uncertain');
            `);
            this.database
                .exec(`UPDATE delegations SET state='failed', refusal='execution_lost' WHERE state='running' AND NOT EXISTS
                (SELECT 1 FROM child_work w WHERE w.agent=delegations.agent_id AND w.id=delegations.id AND w.phase IN ('reserved','dispatch') AND EXISTS (SELECT 1 FROM messages m WHERE m.agent_id=delegations.agent_id AND m.event_id=coalesce(delegations.approval_event_id,delegations.request_event_id) AND m.delivered=CASE WHEN delegations.needs_owner=1 THEN 0 ELSE -2 END AND m.answer IS NULL));
                UPDATE messages SET delivered=-2 WHERE delivered=0 AND answer IS NULL AND EXISTS (SELECT 1 FROM delegations d WHERE d.agent_id=messages.agent_id AND d.approval_event_id=messages.event_id AND d.refusal='execution_lost');`);
            this.database.exec(`UPDATE room_turns SET state='execution_lost' WHERE state='executing';
                CREATE VIEW IF NOT EXISTS turn_recovery_counts AS
                SELECT scope,classification,count(*) AS total FROM (
                    SELECT 'dm' AS scope, CASE delivered WHEN -4 THEN 'execution_lost' WHEN -2 THEN 'execution_lost' WHEN -3 THEN 'delivery_uncertain' ELSE 'resumable' END AS classification FROM messages WHERE delivered IN (0,-2,-3,-4)
                    UNION ALL SELECT 'room', CASE state WHEN 'legacy_lost' THEN 'execution_lost' WHEN 'pending' THEN 'resumable' WHEN 'executing' THEN 'execution_lost' ELSE state END FROM room_turns WHERE state IN ('pending','executing','execution_lost','legacy_lost','delivery_uncertain')
                    UNION ALL SELECT 'control', CASE delivered WHEN -3 THEN 'delivery_uncertain' ELSE 'resumable' END FROM room_controls WHERE delivered IN (0,-3)
                    UNION ALL SELECT 'artifact', CASE WHEN f.delivered=-3 OR m.delivered=-3 THEN 'delivery_uncertain' WHEN m.delivered=0 THEN 'resumable' ELSE 'execution_lost' END FROM artifacts f LEFT JOIN messages m ON m.event_id=f.event_id AND f.agent_id=m.agent_id WHERE f.delivered IN (0,-3)
                ) GROUP BY scope,classification;
                CREATE TRIGGER IF NOT EXISTS require_turn_recovery_writer BEFORE UPDATE OF status ON agents
                BEGIN SELECT turn_recovery_writer(); END; COMMIT`);
        } catch (error) {
            this.database.exec("ROLLBACK");
            this.close();
            throw error;
        }
    }

    /** Fence older writers before opening any parent with the delegate tool. */
    public assertFactoryBindings(bindings?: ReadonlyMap<string, unknown>): void {
        for (const row of this.database
            .prepare(
                `SELECT agent FROM factory_parents WHERE agent NOT IN (SELECT agent FROM factory_released) UNION SELECT agent_id FROM delegations WHERE state IN ('awaiting_owner','approved','running') OR refusal='execution_lost' UNION SELECT agent_id FROM owner_notices WHERE delivered!=1`,
            )
            .all()) {
            if (typeof row.agent !== "string" || !bindings?.has(row.agent)) throw new Error("factory_drain_required");
        }
    }

    /**
     * The Pi file of the parent turn that reserved a delegation (its provider family). Rows from before that record,
     * or from Codex, use `pi.sqlite`.
     */
    public delegationParentFile(agentId: string, id: string): string {
        const row = this.database
            .prepare(
                `SELECT coalesce(p.file,'pi.sqlite') AS file FROM delegations d LEFT JOIN turn_pi_files p
                ON p.agent_id=d.agent_id AND p.event_id=d.request_event_id WHERE d.agent_id=? AND d.id=?`,
            )
            .get(agentId, id);
        if (typeof row?.file !== "string") throw new Error("child_not_authorized");
        return row.file;
    }

    /** The Pi file that ran a reserved DM turn; turns from before that record ran in `pi.sqlite`. */
    public turnPiFile(agentId: string, eventId: string): string {
        const row = this.database
            .prepare("SELECT file FROM turn_pi_files WHERE agent_id=? AND event_id=?")
            .get(agentId, eventId);
        return typeof row?.file === "string" ? row.file : "pi.sqlite";
    }

    /**
     * Start delegation under the provider of `file` only if no factory work of another provider is left: no child
     * awaiting the owner, approved or running, no owner notice not delivered (including `-3`, delivery uncertain) and
     * no approval answer not delivered whose origin is another provider. Each item's origin is the Pi file of its
     * delegation's parent turn; a delegation without that record comes from a binary that only knew Codex. A notice
     * with no delegation (an unauthorized-decision warning) has no origin of its own: it takes the provider the
     * factory last started under, or Codex before any record. Pending work of the starting provider never blocks.
     * Then this provider is recorded.
     */
    public assertDelegationProvider(file: string): void {
        this.transaction(() => {
            const recorded = this.database.prepare("SELECT file FROM factory_provider WHERE id=1").get()?.file;
            const unknown = typeof recorded === "string" ? recorded : "pi.sqlite";
            const origin = `coalesce((SELECT file FROM turn_pi_files p WHERE p.agent_id=d.agent_id AND p.event_id=d.request_event_id),'pi.sqlite')`;
            const foreign = this.database
                .prepare(
                    `SELECT 1 FROM (
                        SELECT ${origin} AS file FROM delegations d WHERE d.state IN ('awaiting_owner','approved','running')
                        UNION ALL SELECT CASE WHEN d.id IS NULL THEN ? ELSE ${origin} END FROM owner_notices n
                            LEFT JOIN delegations d ON d.agent_id=n.agent_id AND d.id=n.delegation_id WHERE n.delivered!=1
                        UNION ALL SELECT ${origin} FROM messages m JOIN delegations d
                            ON d.agent_id=m.agent_id AND d.approval_event_id=m.event_id WHERE m.delivered!=1
                    ) WHERE file!=? LIMIT 1`,
                )
                .get(unknown, file);
            if (foreign) throw new Error("delegation_provider_drain_required");
            this.database
                .prepare("INSERT INTO factory_provider VALUES (1,?) ON CONFLICT(id) DO UPDATE SET file=excluded.file")
                .run(file);
        });
    }

    public bindFactory(agent: string): void {
        this.transaction(() => {
            this.database
                .exec(`CREATE TRIGGER IF NOT EXISTS require_factory_writer BEFORE UPDATE OF status ON agents BEGIN SELECT factory_writer(); END;
                CREATE TRIGGER IF NOT EXISTS require_factory_creator BEFORE INSERT ON agents BEGIN SELECT factory_writer(); END`);
            this.database.prepare("DELETE FROM factory_released WHERE agent=?").run(agent);
            this.database.prepare("INSERT OR IGNORE INTO factory_parents VALUES (?)").run(agent);
        });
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

    /** A device with admitted work can serve its outbox independently of machine provisioning. */
    public hasDeviceWork(id: string): boolean {
        return !!this.database
            .prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM messages WHERE agent_id=?)
            OR EXISTS (SELECT 1 FROM room_controls WHERE agent_id=?) OR EXISTS (SELECT 1 FROM room_grants WHERE agent_id=?)`)
            .get(id, id, id);
    }

    public machineProvisioned(id: string): boolean {
        return !!this.database.prepare("SELECT 1 FROM provisioned_machines WHERE agent_id=?").get(id);
    }

    public confirmMachine(id: string): void {
        this.database.prepare("INSERT OR IGNORE INTO provisioned_machines VALUES (?)").run(id);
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

    /**
     * Admit a DM message the secret barrier blocked: the fixed marker instead of the text and the warning as a ready
     * answer, so it is delivered without ever reserving a model turn. Once per event.
     */
    public admitBlocked(agent: Agent, eventId: string, answer: string, kinds: readonly SecretKind[]): void {
        this.transaction(() => {
            if (
                this.database
                    .prepare("INSERT OR IGNORE INTO messages (event_id, agent_id, body, answer) VALUES (?, ?, ?, ?)")
                    .run(eventId, agent.id, blockedBody, answer).changes === 1
            )
                this.secretBlocked(agent.id, eventId, "dm", agent.room_id ?? "", kinds);
        });
    }

    /** Record that the barrier blocked an event: scope, room, kinds and time, never the value. */
    private secretBlocked(
        agentId: string,
        eventId: string,
        scope: "dm" | "room" | "command",
        roomId: string,
        kinds: readonly SecretKind[],
    ): void {
        this.database
            .prepare("INSERT OR IGNORE INTO secret_blocks VALUES (?,?,?,?,?,unixepoch())")
            .run(agentId, eventId, scope, roomId, JSON.stringify(kinds));
    }

    /**
     * Run the barrier over rows admitted before it that nothing has reserved yet: DM and room turns without an answer
     * and still eligible (`delivered=0`, `pending`), and owner controls without a reply. Each update repeats its guard,
     * so a reserved (`-2`, `-3`, `executing`, `delivery_uncertain`) or answered row is never touched. A control whose
     * stored room ID matches gets the fixed reply, and only its own grant revision is suspended if still active or
     * checking; the ID itself stays in `room_controls` and `room_grants` as legacy data. Call before the device syncs.
     */
    public reinspectPending(agentId: string): void {
        this.transaction(() => {
            for (const row of this.database
                .prepare(
                    "SELECT event_id,body,agent_id FROM messages WHERE agent_id=? AND delivered=0 AND answer IS NULL",
                )
                .all(agentId)) {
                const kinds = secretKinds(String(row.body));
                if (
                    kinds.length &&
                    this.database
                        .prepare(
                            "UPDATE messages SET body=?,answer=? WHERE agent_id=? AND event_id=? AND delivered=0 AND answer IS NULL",
                        )
                        .run(blockedBody, dmWarning(kinds), agentId, row.event_id).changes === 1
                )
                    this.secretBlocked(agentId, String(row.event_id), "dm", this.get(agentId)?.room_id ?? "", kinds);
            }
            for (const row of this.database
                .prepare(
                    "SELECT event_id,room_id,body FROM room_turns WHERE agent_id=? AND state='pending' AND answer IS NULL",
                )
                .all(agentId)) {
                const kinds = secretKinds(String(row.body));
                if (
                    kinds.length &&
                    this.database
                        .prepare(
                            "UPDATE room_turns SET body=?,answer=? WHERE agent_id=? AND event_id=? AND state='pending' AND answer IS NULL",
                        )
                        .run(blockedBody, roomWarning(kinds), agentId, row.event_id).changes === 1
                )
                    this.secretBlocked(agentId, String(row.event_id), "room", String(row.room_id), kinds);
            }
            for (const row of this.database
                .prepare(
                    "SELECT event_id,room_id,revision FROM room_controls WHERE agent_id=? AND reply IS NULL AND delivered=0",
                )
                .all(agentId)) {
                const kinds = secretKinds(String(row.room_id));
                if (
                    !kinds.length ||
                    this.database
                        .prepare(
                            "UPDATE room_controls SET reply=? WHERE agent_id=? AND event_id=? AND reply IS NULL AND delivered=0",
                        )
                        .run(commandWarning(kinds), agentId, row.event_id).changes !== 1
                )
                    continue;
                if (
                    this.database
                        .prepare(
                            "UPDATE room_grants SET state='suspended' WHERE agent_id=? AND room_id=? AND revision=? AND state IN ('active','checking')",
                        )
                        .run(agentId, row.room_id, row.revision).changes
                )
                    this.blockRoom(agentId, String(row.room_id));
                this.secretBlocked(agentId, String(row.event_id), "command", "", kinds);
            }
        });
    }

    /** Reserved DM turns without a result, with the Pi file that ran them (`pi.sqlite` before files were recorded). */
    public interruptedMessages(agentId: string): { event_id: string; body: string; pi_file: string }[] {
        return this.database
            .prepare(`SELECT m.event_id,m.body,coalesce(p.file,'pi.sqlite') AS pi_file FROM messages m
                LEFT JOIN turn_pi_files p ON p.agent_id=m.agent_id AND p.event_id=m.event_id
                WHERE m.agent_id=? AND m.delivered=-2 AND m.answer IS NULL`)
            .all(agentId) as { event_id: string; body: string; pi_file: string }[];
    }

    public pending(
        agentId: string,
        separateNotices = false,
    ): { event_id: string; body: string; answer: string | null }[] {
        return this.database
            .prepare(`SELECT event_id, body, answer FROM messages m WHERE agent_id=? AND delivered=0
                AND (?=0 OR NOT EXISTS (SELECT 1 FROM owner_notices n WHERE n.agent_id=m.agent_id
                    AND n.event_id=m.event_id AND n.kind='fixed')) ORDER BY answer IS NULL, rowid`)
            .all(agentId, Number(separateNotices)) as unknown as {
            event_id: string;
            body: string;
            answer: string | null;
        }[];
    }

    /**
     * Claim before any model or tool can run; only this caller can finish the turn. The claim records which Pi file
     * runs it, so recovery reads that file even after a provider switch.
     */
    public beginExecution(eventId: string, piFile = "pi.sqlite"): boolean {
        return this.savepoint(() => {
            if (
                this.database
                    .prepare("UPDATE messages SET delivered=-2 WHERE event_id=? AND delivered=0 AND answer IS NULL")
                    .run(eventId).changes !== 1
            )
                return false;
            this.database
                .prepare(
                    "INSERT OR REPLACE INTO turn_pi_files SELECT agent_id,event_id,? FROM messages WHERE event_id=?",
                )
                .run(piFile, eventId);
            return true;
        });
    }

    /** A lost receipt must never cause another Matrix request, even in the same process. */
    public beginDelivery(eventId: string): boolean {
        return (
            this.database
                .prepare("UPDATE messages SET delivered=-3 WHERE event_id=? AND delivered=0 AND answer IS NOT NULL")
                .run(eventId).changes === 1
        );
    }

    public answer(eventId: string, answer: string): void {
        this.database
            .prepare("UPDATE messages SET answer = ?, delivered=0 WHERE event_id = ? AND delivered=-2")
            .run(answer, eventId);
    }

    public artifact(agentId: string, id: string, eventId: string, file: MachineArtifact): void {
        const old = this.database
            .prepare("SELECT sha256,path,event_id FROM artifacts WHERE agent_id=? AND id=?")
            .get(agentId, id);
        if (old && (old.sha256 !== file.sha256 || old.path !== file.path || old.event_id !== eventId))
            throw new Error("artifact_conflict");
        this.database
            .prepare("INSERT OR IGNORE INTO artifacts (id,agent_id,path,content,sha256,event_id) VALUES (?,?,?,?,?,?)")
            .run(id, agentId, file.path, file.content, file.sha256, eventId);
    }

    public pendingArtifacts(
        agentId: string,
        eventId: string,
    ): (MachineArtifact & { id: string; media_json: string | null })[] {
        return this.database
            .prepare(
                "SELECT id,path,content,sha256,media_json FROM artifacts WHERE agent_id=? AND event_id=? AND delivered=0 ORDER BY rowid",
            )
            .all(agentId, eventId) as unknown as (MachineArtifact & { id: string; media_json: string | null })[];
    }

    /** Fence both the file and its parent before upload or publication. */
    public beginArtifact(agentId: string, id: string, eventId: string): boolean {
        this.database.exec("BEGIN IMMEDIATE");
        try {
            const ok =
                this.beginDelivery(eventId) &&
                this.database
                    .prepare(
                        "UPDATE artifacts SET delivered=-3 WHERE agent_id=? AND id=? AND event_id=? AND delivered=0",
                    )
                    .run(agentId, id, eventId).changes === 1;
            this.database.exec(ok ? "COMMIT" : "ROLLBACK");
            return ok;
        } catch (error) {
            this.database.exec("ROLLBACK");
            throw error;
        }
    }

    public artifactMedia(agentId: string, id: string, media: string): void {
        this.finishArtifact(agentId, id, media);
    }

    public artifactDelivered(agentId: string, id: string): void {
        this.finishArtifact(agentId, id, null);
    }

    private finishArtifact(agentId: string, id: string, media: string | null): void {
        this.database.exec("BEGIN IMMEDIATE");
        try {
            const file = this.database
                .prepare(
                    "UPDATE artifacts SET delivered=CASE WHEN ? IS NULL THEN 1 ELSE 0 END, content=CASE WHEN ? IS NULL THEN '' ELSE content END, media_json=coalesce(?,media_json) WHERE agent_id=? AND id=? AND delivered=-3 RETURNING event_id",
                )
                .get(media, media, media, agentId, id);
            if (
                !file ||
                this.database
                    .prepare("UPDATE messages SET delivered=0 WHERE event_id=? AND agent_id=? AND delivered=-3")
                    .run(file.event_id, agentId).changes !== 1
            )
                throw new Error("artifact_fence_lost");
            this.database.exec("COMMIT");
        } catch (error) {
            this.database.exec("ROLLBACK");
            throw error;
        }
    }

    public delivered(eventId: string): void {
        this.database.prepare("UPDATE messages SET delivered = 1 WHERE event_id = ? AND delivered=-3").run(eventId);
    }

    /**
     * An owner control the barrier blocked: a row with no room, revision 0, kind `secret` and its reply already
     * written, so no binary ever parses it as a share or revoke. No grant is created or changed. Once per event.
     */
    public secretControl(agentId: string, eventId: string, reply: string, kinds: readonly SecretKind[]): void {
        this.transaction(() => {
            if (
                this.database
                    .prepare(
                        "INSERT OR IGNORE INTO room_controls (agent_id,event_id,room_id,revision,kind,reply) VALUES (?,?,'',0,'secret',?)",
                    )
                    .run(agentId, eventId, reply).changes === 1
            )
                this.secretBlocked(agentId, eventId, "command", "", kinds);
        });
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

    public beginControlDelivery(agentId: string, eventId: string): boolean {
        return (
            this.database
                .prepare("UPDATE room_controls SET delivered=-3 WHERE agent_id=? AND event_id=? AND delivered=0")
                .run(agentId, eventId).changes === 1
        );
    }

    public controlDelivered(agentId: string, eventId: string): void {
        this.database
            .prepare("UPDATE room_controls SET delivered=1 WHERE agent_id=? AND event_id=? AND delivered=-3")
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
                "UPDATE room_turns SET state='blocked' WHERE agent_id=? AND room_id=? AND state IN ('pending','executing')",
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

    public ignoreFactoryDm(agentId: string, events: string[]): void {
        this.transaction(() => {
            this.ignoreRoomEvents(agentId, events);
            const add = this.database.prepare("INSERT OR IGNORE INTO factory_ignored_dm VALUES (?,?)");
            for (const id of events) add.run(agentId, id);
        });
    }

    /** Only decrypted, attributed events can resolve a retained envelope. Ordinary text is not a delivery receipt. */
    public classifyFactoryDm(agentId: string, event: string, command: boolean): void {
        this.database
            .prepare(
                `INSERT OR IGNORE INTO factory_dm_class SELECT agent_id,event_id,? FROM factory_ignored_dm WHERE agent_id=? AND event_id=?`,
            )
            .run(command ? "command" : "other", agentId, event);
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

    /** A room turn the barrier blocked: the marker and the warning as a ready answer, never a model turn. */
    public admitRoomBlocked(
        grant: RoomGrant,
        eventId: string,
        sender: string,
        answer: string,
        kinds: readonly SecretKind[],
    ): void {
        this.transaction(() => {
            if (
                this.database
                    .prepare(`INSERT OR IGNORE INTO room_turns (agent_id,event_id,room_id,revision,sender,body,answer)
                    SELECT agent_id,?,room_id,revision,?,?,? FROM room_grants
                    WHERE agent_id=? AND room_id=? AND revision=? AND state='active'`)
                    .run(eventId, sender, blockedBody, answer, grant.agent_id, grant.room_id, grant.revision)
                    .changes === 1
            )
                this.secretBlocked(grant.agent_id, eventId, "room", grant.room_id, kinds);
        });
    }

    /** As in the DM, ready text does not wait for an earlier model opening. */
    public roomTurns(grant: RoomGrant, state: "pending" | "execution_lost" = "pending"): RoomTurn[] {
        return this.database
            .prepare(
                `SELECT t.*,coalesce(p.file,'pi.sqlite') AS pi_file FROM room_turns t
                LEFT JOIN turn_pi_files p ON p.agent_id=t.agent_id AND p.event_id=t.event_id
                WHERE t.agent_id=? AND t.room_id=? AND t.revision=? AND t.state=? ORDER BY t.answer IS NULL, t.rowid`,
            )
            .all(grant.agent_id, grant.room_id, grant.revision, state) as unknown as RoomTurn[];
    }

    /** As in the DM, the claim records which Pi file of the revision runs the turn. */
    public beginRoomExecution(turn: RoomTurn, piFile = "pi.sqlite"): boolean {
        return this.savepoint(() => {
            if (
                this.database
                    .prepare(
                        "UPDATE room_turns SET state='executing' WHERE agent_id=? AND event_id=? AND state='pending' AND answer IS NULL",
                    )
                    .run(turn.agent_id, turn.event_id).changes !== 1
            )
                return false;
            this.database
                .prepare("INSERT OR REPLACE INTO turn_pi_files VALUES (?,?,?)")
                .run(turn.agent_id, turn.event_id, piFile);
            return true;
        });
    }

    public roomAnswer(turn: RoomTurn, answer: string): void {
        this.database
            .prepare(
                "UPDATE room_turns SET answer=?,state='pending' WHERE agent_id=? AND event_id=? AND state=? AND answer IS NULL",
            )
            .run(
                answer,
                turn.agent_id,
                turn.event_id,
                turn.state === "execution_lost" ? "execution_lost" : "executing",
            );
    }

    public roomSending(turn: RoomTurn, encrypted: string): boolean {
        return (
            this.database
                .prepare(`UPDATE room_turns SET state='delivery_uncertain',encrypted_json=? WHERE agent_id=? AND event_id=? AND state='pending'
            AND EXISTS (SELECT 1 FROM room_grants WHERE agent_id=? AND room_id=? AND revision=? AND state='active')`)
                .run(encrypted, turn.agent_id, turn.event_id, turn.agent_id, turn.room_id, turn.revision).changes === 1
        );
    }

    public roomDelivered(turn: RoomTurn): void {
        this.database
            .prepare(
                "UPDATE room_turns SET state='delivered' WHERE agent_id=? AND event_id=? AND state='delivery_uncertain'",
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
            // Task IDs are numbered per Pi file: only a row whose parent turn ran in this turn's file is the same call.
            const piFile = this.turnPiFile(request.agentId, request.requestEventId);
            let own = this.database
                .prepare(
                    `SELECT d.* FROM delegations d WHERE d.agent_id=? AND (d.task_id=? OR (d.first_task_id=? AND d.task_id IS NULL))
                    AND coalesce((SELECT file FROM turn_pi_files p WHERE p.agent_id=d.agent_id AND p.event_id=d.request_event_id),'pi.sqlite')=?
                    ORDER BY d.rowid LIMIT 1`,
                )
                .get(request.agentId, request.taskId, request.taskId, piFile) as unknown as Delegation | undefined;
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
                if (own.state === "failed" || own.state === "done")
                    return { kind: "refused", code: "delegation_conflict" };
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
            if (request.argumentsJson !== undefined)
                this.database
                    .prepare("INSERT INTO child_work VALUES (?,?,?,'reserved')")
                    .run(request.agentId, request.id, request.argumentsJson);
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

    /** Commit uncertainty before crossing the Matrix transport boundary. */
    public reserveNotice(agent: string, event: string, id: string, kind: string): boolean {
        return this.transaction(() => {
            const changed = this.database
                .prepare(
                    `UPDATE owner_notices SET delivered=-3 WHERE agent_id=? AND event_id=? AND delegation_id=? AND kind=? AND delivered=0`,
                )
                .run(agent, event, id, kind).changes;
            if (changed && kind === "warning")
                this.database.prepare("INSERT OR REPLACE INTO owner_warning_rate VALUES (?,unixepoch())").run(agent);
            if (changed && kind === "fixed" && !this.beginDelivery(event)) throw new Error("notice_conflict");
            return changed === 1;
        });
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
        blocked?: readonly SecretKind[],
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
            if (
                kind === "cancel" &&
                outcome === "applied" &&
                (previous === "approved" || previous === "running") &&
                row?.approval_event_id
            ) {
                this.database
                    .prepare(
                        "UPDATE messages SET answer=? WHERE event_id=? AND agent_id=? AND answer IS NULL AND delivered=0",
                    )
                    .run(message("approval_closed").answer, row.approval_event_id, agentId);
            }
            this.database.prepare("INSERT INTO delegation_commands VALUES (?,?,?,?)").run(agentId, eventId, id, kind);
            if (blocked) this.secretBlocked(agentId, eventId, "command", "", blocked);
            if (kind === "approve" && outcome === "applied") this.queueOwnerNotice(agentId, eventId, id, "approved");
            const reply = message(outcome);
            if (reply.answer !== null) this.queueOwnerNotice(agentId, eventId, id, "fixed");
            this.database
                .prepare("INSERT OR IGNORE INTO messages (event_id, agent_id, body, answer) VALUES (?,?,?,?)")
                .run(eventId, agentId, reply.body, reply.answer);
            return previous === undefined ? { outcome } : { outcome, previous };
        });
    }

    /** A DM status message the homeserver accepted, recorded after its PUT. Outside every turn fence. */
    public statusSent(
        agentId: string,
        eventId: string,
        kind: "turn" | "approval",
        statusEvent: string,
        text: string,
        at: number,
    ): void {
        this.database
            .prepare(
                "INSERT OR IGNORE INTO turn_status (agent_id,event_id,kind,status_event_id,sent_text,edited_at) VALUES (?,?,?,?,?,?)",
            )
            .run(agentId, eventId, kind, statusEvent, text, at);
    }

    /**
     * A reply of the DM is pending or being encrypted: a ready answer, an owner notice or a control reply not yet
     * reserved for its PUT. Each stays at `delivered=0` until after its encryption.
     */
    public dmReplyPending(agentId: string): boolean {
        return !!this.database
            .prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM messages WHERE agent_id=? AND delivered=0 AND answer IS NOT NULL)
            OR EXISTS (SELECT 1 FROM owner_notices WHERE agent_id=? AND delivered=0)
            OR EXISTS (SELECT 1 FROM room_controls WHERE agent_id=? AND delivered=0)`)
            .get(agentId, agentId, agentId);
    }

    public turnStatus(agentId: string, eventId: string): TurnStatusRow | undefined {
        return this.database
            .prepare(
                "SELECT kind,status_event_id,state,sent_text,edited_at,pending_seq,pending_text,attempted_at FROM turn_status WHERE agent_id=? AND event_id=?",
            )
            .get(agentId, eventId) as TurnStatusRow | undefined;
    }

    public workingStatuses(agentId: string): { event_id: string }[] {
        return this.database
            .prepare("SELECT event_id FROM turn_status WHERE agent_id=? AND state='working' ORDER BY rowid")
            .all(agentId) as { event_id: string }[];
    }

    /**
     * Reserve the edit number of `text` before its PUT. A retry of the same pending text gets the same number, so its
     * transaction is reused; other text gets a new one, so a lost receipt never reuses a transaction for other text.
     */
    public reserveStatusEdit(agentId: string, eventId: string, text: string): number {
        return this.transaction(() => {
            const pending = this.database
                .prepare("SELECT pending_seq FROM turn_status WHERE agent_id=? AND event_id=? AND pending_text IS ?")
                .get(agentId, eventId, text);
            if (typeof pending?.pending_seq === "number") return pending.pending_seq;
            const row = this.database
                .prepare(
                    "UPDATE turn_status SET seq=seq+1,pending_seq=seq+1,pending_text=? WHERE agent_id=? AND event_id=? RETURNING seq",
                )
                .get(text, agentId, eventId);
            if (typeof row?.seq !== "number") throw new Error("status_unknown");
            return row.seq;
        });
    }

    /** The PUT of pending edit `seq` is about to start: a lost receipt still counts for the 10 s interval. */
    public statusAttempt(agentId: string, eventId: string, seq: number, at: number): void {
        this.database
            .prepare("UPDATE turn_status SET attempted_at=? WHERE agent_id=? AND event_id=? AND pending_seq=?")
            .run(at, agentId, eventId, seq);
    }

    /** The homeserver accepted edit `seq` with `text`. */
    public statusEdited(agentId: string, eventId: string, seq: number, text: string, at: number): void {
        this.database
            .prepare(
                "UPDATE turn_status SET sent_text=?,edited_at=?,pending_seq=NULL,pending_text=NULL WHERE agent_id=? AND event_id=? AND pending_seq=?",
            )
            .run(text, at, agentId, eventId, seq);
    }

    public statusFinal(agentId: string, eventId: string): void {
        this.database
            .prepare("UPDATE turn_status SET state='final' WHERE agent_id=? AND event_id=? AND state='working'")
            .run(agentId, eventId);
    }

    /**
     * The durable receipt of a DM turn, read first from `messages` for an approval too; for an approval, also its
     * delegation's state and child phase.
     */
    public statusReceipt(agentId: string, eventId: string, kind: "turn" | "approval"): StatusReceipt | undefined {
        const message = this.database
            .prepare("SELECT answer,delivered FROM messages WHERE agent_id=? AND event_id=?")
            .get(agentId, eventId);
        if (!message) return;
        const receipt: StatusReceipt = {
            kind,
            answer: typeof message.answer === "string" ? message.answer : null,
            delivered: Number(message.delivered),
        };
        if (kind !== "approval") return receipt;
        const delegation = this.database
            .prepare(
                `SELECT d.state,d.refusal,w.phase FROM delegations d LEFT JOIN child_work w ON w.agent=d.agent_id AND w.id=d.id
                WHERE d.agent_id=? AND d.approval_event_id=? ORDER BY d.rowid LIMIT 1`,
            )
            .get(agentId, eventId);
        if (delegation)
            receipt.delegation = {
                state: String(delegation.state),
                refusal: typeof delegation.refusal === "string" ? delegation.refusal : null,
                phase: typeof delegation.phase === "string" ? delegation.phase : null,
            };
        return receipt;
    }

    /** Atomic on its own and inside a caller's transaction, unlike BEGIN. */
    /**
     * Reserve one `run_command` before the worker sees it. Refused without a reservation when an earlier command
     * blocked this turn, or outside an executing DM turn. A known call ID returns its row and never runs again.
     */
    public reserveCommand(
        agentId: string,
        eventId: string,
        piCallId: string,
        callId: string,
        deadline: number,
        created = Date.now(),
    ): { kind: "blocked" | "outside_dm" | "reserved" } | { kind: "existing"; row: MachineCommand } {
        return this.transaction(() => {
            if (this.turnBlocked(agentId, eventId)) return { kind: "blocked" as const };
            const row = this.command(callId);
            if (row) return { kind: "existing" as const, row };
            if (
                !this.database
                    .prepare(
                        "SELECT 1 FROM messages WHERE agent_id=? AND event_id=? AND delivered=-2 AND answer IS NULL",
                    )
                    .get(agentId, eventId)
            )
                return { kind: "outside_dm" as const };
            this.database
                .prepare(
                    "INSERT INTO machine_commands (call_id,agent_id,event_id,pi_call_id,state,deadline,created) VALUES (?,?,?,?,'reserved',?,?)",
                )
                .run(callId, agentId, eventId, piCallId, deadline, created);
            return { kind: "reserved" as const };
        });
    }

    public command(callId: string): MachineCommand | undefined {
        return this.database.prepare("SELECT * FROM machine_commands WHERE call_id=?").get(callId) as
            | MachineCommand
            | undefined;
    }

    /**
     * A conclusive result (metadata only): the output itself is never stored. A command that ran keeps an
     * acknowledgement pending until the worker confirms it, also across restarts.
     */
    public commandRecorded(callId: string, state: "completed" | "timed_out" | "not_started", result: object): boolean {
        return (
            this.database
                .prepare(
                    "UPDATE machine_commands SET state=?,result_json=?,ack_state=? WHERE call_id=? AND state='reserved'",
                )
                .run(state, JSON.stringify(result), state === "not_started" ? null : "pending", callId).changes === 1
        );
    }

    public pendingAcks(agentId: string): string[] {
        return (
            this.database
                .prepare(
                    "SELECT call_id FROM machine_commands WHERE agent_id=? AND ack_state='pending' ORDER BY created LIMIT 256",
                )
                .all(agentId) as { call_id: string }[]
        ).map((row) => row.call_id);
    }

    public ackDone(callIds: readonly string[]): void {
        const done = this.database.prepare(
            "UPDATE machine_commands SET ack_state='done' WHERE call_id=? AND ack_state='pending'",
        );
        for (const callId of callIds) done.run(callId);
    }

    /**
     * Uncertainty, the pending release and the turn block in one transaction. With `settle`, a turn no longer running
     * in this process gets the fixed answer at once, in the same transaction.
     */
    public commandUncertain(callId: string, answer: string, settle: boolean): boolean {
        return this.transaction(() => {
            const row = this.command(callId);
            if (
                !row ||
                this.database
                    .prepare(
                        "UPDATE machine_commands SET state='uncertain',release_state='pending' WHERE call_id=? AND state='reserved'",
                    )
                    .run(callId).changes !== 1
            )
                return false;
            this.database
                .prepare("INSERT OR IGNORE INTO turn_blocks (agent_id,event_id,call_id,at) VALUES (?,?,?,?)")
                .run(row.agent_id, row.event_id, callId, Date.now());
            if (settle)
                this.database
                    .prepare(
                        "UPDATE messages SET answer=?,delivered=0 WHERE agent_id=? AND event_id=? AND delivered=-2 AND answer IS NULL",
                    )
                    .run(answer, row.agent_id, row.event_id);
            return true;
        });
    }

    public releaseDone(callId: string): void {
        this.database
            .prepare("UPDATE machine_commands SET release_state='done' WHERE call_id=? AND release_state='pending'")
            .run(callId);
    }

    /** Reserved commands without a terminal state, for reconciliation. */
    public openCommands(agentId: string): MachineCommand[] {
        return this.database
            .prepare("SELECT * FROM machine_commands WHERE agent_id=? AND state='reserved' ORDER BY created")
            .all(agentId) as unknown as MachineCommand[];
    }

    public pendingReleases(agentId: string): MachineCommand[] {
        return this.database
            .prepare("SELECT * FROM machine_commands WHERE agent_id=? AND release_state='pending' ORDER BY created")
            .all(agentId) as unknown as MachineCommand[];
    }

    public turnBlocked(agentId: string, eventId: string): boolean {
        return !!this.database
            .prepare("SELECT 1 FROM turn_blocks WHERE agent_id=? AND event_id=?")
            .get(agentId, eventId);
    }

    private savepoint<T>(work: () => T): T {
        this.database.exec("SAVEPOINT claim");
        try {
            const result = work();
            this.database.exec("RELEASE claim");
            return result;
        } catch (error) {
            this.database.exec("ROLLBACK TO claim; RELEASE claim");
            throw error;
        }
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
