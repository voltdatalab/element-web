/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { lock } from "proper-lockfile";
import type { SharedMessage, SharingSync } from "./roomSharingTypes.ts";

/*
 * Agent-to-agent turn control, slice 1 (shadow). One bot per room, the chronicler, gives every timeline event of its
 * own sync a fixed position and epoch; the other bots only observe. For each room turn the current flow admitted from
 * an agent, the shadow records what slice 2 would decide. Nothing here changes admission, delivery or prompts, writes
 * outside its own tables (except the additive `room_turns.sender_kind`), or throws into the sync.
 */

const LEASE_MS = 90_000;
const APT_MS = 90_000;
const GRACE_MS = 120_000;
const WAIT_MS = 600_000;
const EPOCH_TURNS = 6;
const WINDOW_TURNS = 12;
const WINDOW_MS = 3_600_000;
/** Fixed, grep-able log token: the 7-day criterion also requires zero occurrences of it in the service log. */
export const LEDGER_ERROR_LOG = "room_ledger_error";
/** Errors the service could not persist yet, next to `agents.sqlite`; removed once the counters are written. */
export const RETAINED_ERRORS_FILE = "room-ledger-retained.json";
const LATENCY_BUCKETS: [number, string][] = [
    [5_000, "latency_le_5s"],
    [30_000, "latency_le_30s"],
    [60_000, "latency_le_60s"],
    [WAIT_MS, "latency_le_600s"],
];

/**
 * Where a measurement happened: `normal` traffic, a `retomada` (gap, forced resume or their replay) or a `troca`
 * (a new term, or no valid chronicler). The 7-day criterion reads `normal` only.
 */
export type LedgerContext = "normal" | "retomada" | "troca";
const CONTEXTS: LedgerContext[] = ["normal", "retomada", "troca"];

/** Envelope fields read without decryption; everything is optional because the batch is untrusted input. */
interface LedgerEvent {
    event_id?: unknown;
    sender?: unknown;
    type?: unknown;
    state_key?: unknown;
    redacts?: unknown;
    unsigned?: { redacted_because?: unknown };
    content?: Record<string, unknown>;
}

interface Chronicle {
    room_id: string;
    agent_id: string;
    term: number;
    revision: number;
    process_id: string;
    lease_until_mono: number;
    lease_until_wall: number;
    since_token: string | null;
    next_token: string | null;
    last_kind: "normal" | "retomada";
    resume_epoch: number | null;
    resume_required: number;
    last_seq: number;
    current_epoch: number;
}

interface Receipt {
    agent_id: string;
    event_id: string;
    room_id: string;
    revision: number;
    state: "waiting" | "admitted" | "refused";
    process_id: string;
    received_mono: number;
}

export interface RoomLedgerOptions {
    serverName: string;
    /** `ELEMENT_AGENTS_OTHER_BOTS`: agents that are not bots of this installation. */
    otherBots?: Iterable<string>;
    /** `ELEMENT_AGENTS_ALLOWED_USERS`: people exempt from the room window. */
    allowedUsers?: Iterable<string>;
    /** Process-local clock for leases, liveness and deadlines. */
    monotonic?: () => number;
    /** Wall clock for the hourly window, which spans restarts, and for the offline report. */
    wall?: () => number;
}

function describe(error: unknown): string {
    return (error instanceof Error ? error.message : "unknown").slice(0, 200);
}

/**
 * Additive schema; `:7` ignores the new tables and columns. The status table is created by its own statement first,
 * so a failed migration still leaves its state and last error for the report.
 */
export function ensureLedgerSchema(db: DatabaseSync, wall: () => number = Date.now): void {
    db.exec(`CREATE TABLE IF NOT EXISTS room_ledger_status (
        name TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('ok','falhou')), error TEXT, at_wall INTEGER NOT NULL
    )`);
    const status = (state: "ok" | "falhou", error: string | null): void => {
        db.prepare("INSERT OR REPLACE INTO room_ledger_status VALUES ('schema',?,?,?)").run(state, error, wall());
    };
    db.exec("BEGIN IMMEDIATE");
    try {
        const column = (table: string, name: string, ddl: string): void => {
            if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(name))
                db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
        };
        column("room_turns", "sender_kind", "sender_kind TEXT");
        column("room_turns", "controlled", "controlled INTEGER NOT NULL DEFAULT 0");
        db.exec(`
            CREATE TABLE IF NOT EXISTS room_chronicle (
                room_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, term INTEGER NOT NULL, revision INTEGER NOT NULL,
                process_id TEXT NOT NULL, lease_until_mono REAL NOT NULL, since_token TEXT, next_token TEXT,
                last_kind TEXT NOT NULL CHECK(last_kind IN ('normal','retomada')), resume_epoch INTEGER,
                last_seq INTEGER NOT NULL, current_epoch INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS room_ledger (
                room_id TEXT NOT NULL, event_id TEXT NOT NULL, seq INTEGER NOT NULL, epoch_seq INTEGER NOT NULL,
                term INTEGER NOT NULL, sender TEXT NOT NULL, opens_epoch INTEGER NOT NULL,
                redacted INTEGER NOT NULL DEFAULT 0, seen_counted INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(room_id,event_id), UNIQUE(room_id,seq)
            );
            CREATE TABLE IF NOT EXISTS room_ledger_redactions (
                room_id TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY(room_id,event_id)
            );
            CREATE TABLE IF NOT EXISTS room_epochs (
                room_id TEXT NOT NULL, epoch_seq INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('pessoa','pausa')),
                opener_event_id TEXT, term INTEGER NOT NULL, notified INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(room_id,epoch_seq)
            );
            CREATE TABLE IF NOT EXISTS room_epoch_turns (
                room_id TEXT NOT NULL, epoch_seq INTEGER NOT NULL, agent_id TEXT NOT NULL, event_id TEXT NOT NULL,
                PRIMARY KEY(room_id,agent_id,event_id)
            );
            CREATE TABLE IF NOT EXISTS room_agent_receipts (
                agent_id TEXT NOT NULL, event_id TEXT NOT NULL, room_id TEXT NOT NULL, revision INTEGER NOT NULL,
                sender TEXT NOT NULL, body TEXT,
                state TEXT NOT NULL CHECK(state IN ('waiting','admitted','refused')), reason TEXT,
                process_id TEXT NOT NULL, received_mono REAL NOT NULL, received_wall INTEGER NOT NULL,
                decided_wall INTEGER, chronicle_valid INTEGER, PRIMARY KEY(agent_id,event_id)
            );
            CREATE TABLE IF NOT EXISTS room_turn_window (
                room_id TEXT NOT NULL, agent_id TEXT NOT NULL, event_id TEXT NOT NULL, at_wall INTEGER NOT NULL,
                PRIMARY KEY(room_id,agent_id,event_id)
            );
            CREATE TABLE IF NOT EXISTS room_ledger_seen (
                room_id TEXT NOT NULL, event_id TEXT NOT NULL, process_id TEXT NOT NULL, seen_mono REAL NOT NULL,
                PRIMARY KEY(room_id,event_id)
            );
            CREATE TABLE IF NOT EXISTS room_ledger_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
        `);
        column("room_chronicle", "lease_until_wall", "lease_until_wall INTEGER NOT NULL DEFAULT 0");
        column("room_chronicle", "resume_required", "resume_required INTEGER NOT NULL DEFAULT 0");
        column("room_epochs", "cause", "cause TEXT");
        column("room_agent_receipts", "context", "context TEXT");
        column("room_ledger_seen", "seen_wall", "seen_wall INTEGER NOT NULL DEFAULT 0");
        // The per-decision counts must not grow with the history of the room.
        db.exec(`
            CREATE INDEX IF NOT EXISTS room_epoch_turns_epoch ON room_epoch_turns(room_id,epoch_seq,agent_id);
            CREATE INDEX IF NOT EXISTS room_agent_receipts_waiting ON room_agent_receipts(room_id) WHERE state='waiting';
            CREATE INDEX IF NOT EXISTS room_turn_window_at ON room_turn_window(room_id,at_wall);
        `);
        status("ok", null);
        db.exec("COMMIT");
    } catch (error) {
        db.exec("ROLLBACK");
        try {
            status("falhou", describe(error));
        } catch {
            // Read-only or unavailable database: the report shows the schema as absent.
        }
        throw error;
    }
}

function redactionTargets(event: LedgerEvent): string[] {
    if (event.type !== "m.room.redaction") return [];
    // Room versions up to 10 carry the target at the top level; v11 and later in the content.
    return [event.redacts, event.content?.redacts].filter((id): id is string => typeof id === "string");
}

/** Shadow chronicler, receipts and decisions for one process; all bots of the process share it. */
export class RoomLedger {
    public readonly processId = randomUUID();
    private readonly db: DatabaseSync;
    private readonly serverName: string;
    private readonly otherBots: ReadonlySet<string>;
    private readonly allowed: ReadonlySet<string>;
    private readonly monotonic: () => number;
    private readonly wall: () => number;
    private readonly started: number;
    private readonly liveness = new Map<string, number>();
    private readonly statements = new Map<string, StatementSync>();
    /** Error counters kept in memory until a write transaction persists them. */
    private readonly retained = new Map<string, number>();
    private retainedSince: number | null = null;
    private enabled = true;

    public constructor(db: DatabaseSync, options: RoomLedgerOptions) {
        this.db = db;
        this.serverName = options.serverName;
        this.otherBots = new Set(options.otherBots ?? []);
        this.allowed = new Set(options.allowedUsers ?? []);
        this.monotonic = options.monotonic ?? (() => performance.now());
        this.wall = options.wall ?? Date.now;
        this.started = this.monotonic();
        try {
            ensureLedgerSchema(db, this.wall);
        } catch {
            this.enabled = false;
            this.failed("schema", "schema_errors");
        }
    }

    /** Call after the existing room checks of `beforeSync`, synchronously, before the batch is emitted. */
    public observe(agentId: string, batch: SharingSync, previousToken: () => unknown): void {
        if (!this.enabled) return;
        try {
            // Reads first: a bot with no active grant, or an observer with nothing in its rooms, pays no COMMIT.
            if (!this.observeNeedsWrite(agentId, batch)) return;
            const previous = previousToken();
            this.transaction(() => this.observeBatch(agentId, batch, typeof previous === "string" ? previous : null));
        } catch {
            this.failed("observe");
        }
    }

    /** Liveness counts only completed batches. */
    public completed(agentId: string): void {
        this.liveness.set(agentId, this.monotonic());
    }

    /** Call right after the current room admission for a decrypted event. */
    public received(agentId: string, roomId: string, event: SharedMessage): void {
        if (!this.enabled || typeof event.event_id !== "string") return;
        try {
            // Reads first: a DM, an event the current flow did not admit, or a decided turn pays no COMMIT.
            if (!this.receivedNeedsWrite(agentId, roomId, event.event_id)) return;
            this.transaction(() => {
                const turn = this.sql(
                    "SELECT sender,revision,sender_kind FROM room_turns WHERE agent_id=? AND event_id=? AND room_id=?",
                ).get(agentId, event.event_id, roomId) as
                    | { sender: string; revision: number; sender_kind: string | null }
                    | undefined;
                if (!turn) return;
                const agent = this.isAgent(turn.sender);
                const first = turn.sender_kind === null;
                if (first)
                    this.sql(
                        "UPDATE room_turns SET sender_kind=? WHERE agent_id=? AND event_id=? AND sender_kind IS NULL",
                    ).run(agent ? "agente" : "pessoa", agentId, event.event_id);
                if (agent) {
                    // The turn is already stored by the current flow: the shadow receipt never keeps the text.
                    this.sql(
                        `INSERT OR IGNORE INTO room_agent_receipts
                        (agent_id,event_id,room_id,revision,sender,body,state,process_id,received_mono,received_wall)
                        VALUES (?,?,?,?,?,NULL,'waiting',?,?,?)`,
                    ).run(
                        agentId,
                        event.event_id,
                        roomId,
                        turn.revision,
                        turn.sender,
                        this.processId,
                        this.monotonic(),
                        this.wall(),
                    );
                    this.decide(agentId, event.event_id);
                } else if (first && !this.allowed.has(turn.sender)) {
                    if (this.windowFull(roomId)) this.count("window_person", this.contextOf(roomId));
                    else
                        this.sql("INSERT OR IGNORE INTO room_turn_window VALUES (?,?,?,?)").run(
                            roomId,
                            agentId,
                            event.event_id,
                            this.wall(),
                        );
                }
            });
        } catch {
            this.failed("receive");
        }
    }

    /** Decide waiting receipts and expire unpositioned sightings; one transaction per receipt. */
    public tick(): void {
        if (!this.enabled) return;
        try {
            const waiting = this.sql(
                "SELECT agent_id,event_id FROM room_agent_receipts WHERE state='waiting' ORDER BY rowid",
            ).all() as { agent_id: string; event_id: string }[];
            for (const receipt of waiting)
                if (this.decidable(receipt.agent_id, receipt.event_id))
                    this.transaction(() => this.decide(receipt.agent_id, receipt.event_id));
            const expired = this.sql(
                "SELECT room_id,event_id FROM room_ledger_seen WHERE process_id<>? OR seen_mono<?",
            ).all(this.processId, this.monotonic() - WAIT_MS) as { room_id: string; event_id: string }[];
            // Also the moment to persist errors retained while writes were failing.
            if (expired.length || this.retained.size)
                this.transaction(() => {
                    for (const seen of expired) {
                        this.sql("DELETE FROM room_ledger_seen WHERE room_id=? AND event_id=?").run(
                            seen.room_id,
                            seen.event_id,
                        );
                        this.count("seen_expired", this.contextOf(seen.room_id));
                    }
                });
        } catch {
            this.failed("tick");
        }
    }

    private observeNeedsWrite(agentId: string, batch: SharingSync): boolean {
        if (this.retained.size) return true;
        const now = this.monotonic();
        const grants = this.sql("SELECT room_id,revision FROM room_grants WHERE agent_id=? AND state='active'").all(
            agentId,
        ) as { room_id: string; revision: number }[];
        return grants.some(
            (grant) =>
                (batch.rooms?.join?.[grant.room_id]?.timeline?.events?.length ?? 0) > 0 ||
                this.role(agentId, grant, this.chronicle(grant.room_id), now) !== "observer",
        );
    }

    private receivedNeedsWrite(agentId: string, roomId: string, eventId: string): boolean {
        if (this.retained.size) return true;
        const turn = this.sql(
            "SELECT sender,sender_kind FROM room_turns WHERE agent_id=? AND event_id=? AND room_id=?",
        ).get(agentId, eventId, roomId) as { sender: string; sender_kind: string | null } | undefined;
        if (!turn) return false;
        if (turn.sender_kind === null) return true;
        if (!this.isAgent(turn.sender)) return false;
        return (
            !this.sql("SELECT 1 FROM room_agent_receipts WHERE agent_id=? AND event_id=?").get(agentId, eventId) ||
            this.decidable(agentId, eventId)
        );
    }

    /** A waiting receipt changes only once positioned or past its deadline. */
    private decidable(agentId: string, eventId: string): boolean {
        const receipt = this.sql(
            "SELECT room_id,state,process_id,received_mono FROM room_agent_receipts WHERE agent_id=? AND event_id=?",
        ).get(agentId, eventId) as Pick<Receipt, "room_id" | "state" | "process_id" | "received_mono"> | undefined;
        if (!receipt || receipt.state !== "waiting") return false;
        return (
            receipt.process_id !== this.processId ||
            this.monotonic() - receipt.received_mono > WAIT_MS ||
            !!this.sql("SELECT 1 FROM room_ledger WHERE room_id=? AND event_id=?").get(receipt.room_id, eventId)
        );
    }

    private observeBatch(agentId: string, batch: SharingSync, previous: string | null): void {
        const now = this.monotonic();
        const grants = this.sql(
            "SELECT room_id,revision,audience_json FROM room_grants WHERE agent_id=? AND state='active'",
        ).all(agentId) as { room_id: string; revision: number; audience_json: string }[];
        for (const grant of grants) {
            const events = (batch.rooms?.join?.[grant.room_id]?.timeline?.events ?? []) as LedgerEvent[];
            const row = this.chronicle(grant.room_id);
            const role = this.role(agentId, grant, row, now);
            if (role === "observer") {
                this.sighted(grant.room_id, events, now);
                continue;
            }
            let kind: "normal" | "retomada" | "replay";
            let cause: "troca" | "retomada" = "retomada";
            let term = row?.term ?? 0;
            if (role === "claim") {
                term += 1;
                kind = "retomada";
                cause = "troca";
                this.count("terms_new");
            } else if (row!.resume_required) {
                // agents-off wins over replay detection: its pause is a new one, whatever the cursor says.
                kind = "retomada";
                this.count("resumes_forced");
            } else if (row!.last_kind === "retomada" && previous === row!.since_token) {
                // The same resume batch again, even when the SDK reset its cursor (both previous tokens null).
                kind = "replay";
            } else if (previous !== null && (previous === row!.next_token || previous === row!.since_token))
                kind = "normal";
            else {
                kind = "retomada";
                this.count("resumes_gap");
            }
            let current = row?.current_epoch ?? 0;
            let resumeEpoch = row?.resume_epoch ?? null;
            if (kind === "retomada") {
                current = this.openEpoch(grant.room_id, "pausa", null, term, cause);
                resumeEpoch = current;
                this.sql(
                    `UPDATE room_agent_receipts SET state='refused',reason='retomada',body=NULL,decided_wall=?,
                    chronicle_valid=1,context=? WHERE room_id=? AND state='waiting'`,
                ).run(this.wall(), cause, grant.room_id);
            } else if (kind === "replay") {
                // The same pause, its notice flag and its decided receipts stay.
                current = resumeEpoch!;
                this.count("resumes_replayed");
            }
            const resuming = kind !== "normal";
            const audience = new Set(JSON.parse(grant.audience_json) as string[]);
            const redacted = new Set(events.flatMap(redactionTargets));
            let seq = row?.last_seq ?? 0;
            for (const event of events) {
                if (typeof event.event_id !== "string" || typeof event.sender !== "string") continue;
                // A position never changes, and an event that already has one never moves the current epoch.
                if (
                    this.sql("SELECT 1 FROM room_ledger WHERE room_id=? AND event_id=?").get(
                        grant.room_id,
                        event.event_id,
                    )
                )
                    continue;
                // A redaction seen before its target (same batch, a pending one, or an already redacted envelope).
                const gone =
                    redacted.has(event.event_id) ||
                    !!event.unsigned?.redacted_because ||
                    !!this.sql("SELECT 1 FROM room_ledger_redactions WHERE room_id=? AND event_id=?").get(
                        grant.room_id,
                        event.event_id,
                    );
                const opens = !resuming && !gone && this.opensEpoch(event, audience);
                if (opens) current = this.openEpoch(grant.room_id, "pessoa", event.event_id, term, null);
                this.sql("INSERT INTO room_ledger VALUES (?,?,?,?,?,?,?,?,0)").run(
                    grant.room_id,
                    event.event_id,
                    ++seq,
                    current,
                    term,
                    event.sender,
                    opens ? 1 : 0,
                    gone ? 1 : 0,
                );
                // Classified by the epoch in effect at this point of the batch: a continuous batch during a pause
                // keeps that pause's cause, and a replayed resume batch keeps the cause it had.
                this.positioned(grant.room_id, event.event_id, now, this.epochContext(grant.room_id, current));
            }
            for (const target of redacted) {
                const marked = this.sql("UPDATE room_ledger SET redacted=1 WHERE room_id=? AND event_id=?").run(
                    grant.room_id,
                    target,
                ).changes;
                if (!marked)
                    this.sql("INSERT OR IGNORE INTO room_ledger_redactions VALUES (?,?)").run(grant.room_id, target);
            }
            this.sql(
                `INSERT INTO room_chronicle (room_id,agent_id,term,revision,process_id,lease_until_mono,lease_until_wall,
                since_token,next_token,last_kind,resume_epoch,resume_required,last_seq,current_epoch)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,?) ON CONFLICT(room_id) DO UPDATE SET
                agent_id=excluded.agent_id,term=excluded.term,revision=excluded.revision,process_id=excluded.process_id,
                lease_until_mono=excluded.lease_until_mono,lease_until_wall=excluded.lease_until_wall,
                since_token=excluded.since_token,next_token=excluded.next_token,last_kind=excluded.last_kind,
                resume_epoch=excluded.resume_epoch,resume_required=0,last_seq=excluded.last_seq,
                current_epoch=excluded.current_epoch`,
            ).run(
                grant.room_id,
                agentId,
                term,
                grant.revision,
                this.processId,
                now + LEASE_MS,
                this.wall() + LEASE_MS,
                previous,
                batch.next_batch,
                resuming ? "retomada" : "normal",
                resumeEpoch,
                seq,
                current,
            );
            // Decide in the batch transaction, in the order of the chronicler's stream.
            const ready = this.sql(
                `SELECT r.agent_id,r.event_id FROM room_agent_receipts r JOIN room_ledger l
                ON l.room_id=r.room_id AND l.event_id=r.event_id WHERE r.room_id=? AND r.state='waiting' ORDER BY l.seq`,
            ).all(grant.room_id) as { agent_id: string; event_id: string }[];
            for (const receipt of ready) this.decide(receipt.agent_id, receipt.event_id);
        }
    }

    private role(
        agentId: string,
        grant: { room_id: string; revision: number },
        row: Chronicle | undefined,
        now: number,
    ): "continue" | "claim" | "observer" {
        // Continuation: the same bot in the same grant revision, possibly in a new process.
        if (row && row.agent_id === agentId && row.revision === grant.revision) return "continue";
        const free =
            !row ||
            row.process_id !== this.processId ||
            row.lease_until_mono <= now ||
            !this.grantActive(row.agent_id, row.room_id, row.revision);
        if (!free) return "observer";
        // Startup grace: a row from a previous process accepts only its chronicler's continuation for 120 s,
        // while that chronicler's grant is still active in the recorded revision.
        if (
            row &&
            row.process_id !== this.processId &&
            now - this.started < GRACE_MS &&
            row.agent_id !== agentId &&
            this.grantActive(row.agent_id, row.room_id, row.revision)
        )
            return "observer";
        const lowest = (
            this.sql("SELECT agent_id FROM room_grants WHERE room_id=? AND state='active' ORDER BY agent_id").all(
                grant.room_id,
            ) as { agent_id: string }[]
        ).find(({ agent_id }) => {
            const last = this.liveness.get(agent_id);
            return last !== undefined && now - last < APT_MS;
        });
        return lowest?.agent_id === agentId ? "claim" : "observer";
    }

    private opensEpoch(event: LedgerEvent, audience: ReadonlySet<string>): boolean {
        const sender = event.sender as string;
        const relation = event.content?.["m.relates_to"] as { rel_type?: unknown } | undefined;
        return (
            audience.has(sender) &&
            !this.isAgent(sender) &&
            event.state_key === undefined &&
            (event.type === "m.room.message" ||
                (event.type === "m.room.encrypted" &&
                    event.content?.ciphertext !== undefined &&
                    event.content.ciphertext !== null)) &&
            relation?.rel_type !== "m.replace" &&
            relation?.rel_type !== "m.annotation"
        );
    }

    private openEpoch(
        roomId: string,
        kind: "pessoa" | "pausa",
        opener: string | null,
        term: number,
        cause: "troca" | "retomada" | null,
    ): number {
        const next = (
            this.sql("SELECT coalesce(max(epoch_seq),0)+1 AS next FROM room_epochs WHERE room_id=?").get(roomId) as {
                next: number;
            }
        ).next;
        this.sql(
            "INSERT INTO room_epochs (room_id,epoch_seq,kind,opener_event_id,term,notified,cause) VALUES (?,?,?,?,?,0,?)",
        ).run(roomId, next, kind, opener, term, cause);
        return next;
    }

    /** Observers record the first sighting of an unpositioned event; positioned ones count once for coverage. */
    private sighted(roomId: string, events: LedgerEvent[], now: number): void {
        for (const event of events) {
            if (typeof event.event_id !== "string") continue;
            const counted = this.sql(
                "UPDATE room_ledger SET seen_counted=1 WHERE room_id=? AND event_id=? AND seen_counted=0",
            ).run(roomId, event.event_id).changes;
            if (counted) this.count("seen_positioned_before", this.contextOf(roomId));
            else if (!this.sql("SELECT 1 FROM room_ledger WHERE room_id=? AND event_id=?").get(roomId, event.event_id))
                this.sql(
                    "INSERT OR IGNORE INTO room_ledger_seen (room_id,event_id,process_id,seen_mono,seen_wall) VALUES (?,?,?,?,?)",
                ).run(roomId, event.event_id, this.processId, now, this.wall());
        }
    }

    private positioned(roomId: string, eventId: string, now: number, context: LedgerContext): void {
        const seen = this.sql("SELECT process_id,seen_mono FROM room_ledger_seen WHERE room_id=? AND event_id=?").get(
            roomId,
            eventId,
        ) as { process_id: string; seen_mono: number } | undefined;
        if (!seen) return;
        this.sql("DELETE FROM room_ledger_seen WHERE room_id=? AND event_id=?").run(roomId, eventId);
        this.sql("UPDATE room_ledger SET seen_counted=1 WHERE room_id=? AND event_id=?").run(roomId, eventId);
        const bucket =
            seen.process_id === this.processId
                ? LATENCY_BUCKETS.find(([limit]) => now - seen.seen_mono <= limit)
                : undefined;
        this.count(bucket?.[1] ?? "seen_expired", context);
    }

    /** Slice 2 decision, recorded only in shadow state. The caller holds the write transaction. */
    private decide(agentId: string, eventId: string): void {
        const receipt = this.sql("SELECT * FROM room_agent_receipts WHERE agent_id=? AND event_id=?").get(
            agentId,
            eventId,
        ) as Receipt | undefined;
        if (!receipt || receipt.state !== "waiting") return;
        const now = this.monotonic();
        const room = receipt.room_id;
        const finish = (state: "admitted" | "refused", reason: string | null, valid: number | null): void => {
            this.sql(
                `UPDATE room_agent_receipts SET state=?,reason=?,body=NULL,decided_wall=?,chronicle_valid=?,context=?
                WHERE agent_id=? AND event_id=? AND state='waiting'`,
            ).run(state, reason, this.wall(), valid, this.contextOf(room), agentId, eventId);
        };
        if (receipt.process_id !== this.processId || now - receipt.received_mono > WAIT_MS)
            return finish("refused", "sem_posicao", null);
        const position = this.sql("SELECT epoch_seq,redacted FROM room_ledger WHERE room_id=? AND event_id=?").get(
            room,
            eventId,
        ) as { epoch_seq: number; redacted: number } | undefined;
        if (!position) return;
        if (!this.grantActive(agentId, room, receipt.revision)) return finish("refused", "vinculo", null);
        if (
            position.redacted ||
            this.sql("SELECT 1 FROM room_ledger_redactions WHERE room_id=? AND event_id=?").get(room, eventId) ||
            this.sql("SELECT 1 FROM room_ignored_events WHERE agent_id=? AND event_id=?").get(agentId, eventId)
        )
            return finish("refused", "redigido", null);
        const chronicle = this.chronicle(room);
        if (!chronicle || !this.valid(chronicle, now)) return finish("refused", "cronista_invalido", 0);
        const current = this.sql("SELECT kind FROM room_epochs WHERE room_id=? AND epoch_seq=?").get(
            room,
            chronicle.current_epoch,
        ) as { kind: "pessoa" | "pausa" };
        const notice = (): void => {
            const marked = this.sql(
                "UPDATE room_epochs SET notified=1 WHERE room_id=? AND epoch_seq=? AND notified=0",
            ).run(room, chronicle.current_epoch).changes;
            if (marked) this.count("simulated_notices", this.contextOf(room));
        };
        if (position.epoch_seq !== chronicle.current_epoch || current.kind !== "pessoa") {
            if (current.kind === "pausa") notice();
            return finish("refused", "fora_da_epoca", 1);
        }
        const roomTurns = this.sql(
            "SELECT count(*) AS total FROM room_epoch_turns WHERE room_id=? AND epoch_seq=?",
        ).get(room, chronicle.current_epoch) as { total: number };
        const agentTurns = this.sql(
            "SELECT count(*) AS total FROM room_epoch_turns WHERE room_id=? AND epoch_seq=? AND agent_id=?",
        ).get(room, chronicle.current_epoch, agentId) as { total: number };
        // Slice 2 adds the per-agent limit command; until then every agent uses the room ceiling.
        if (roomTurns.total >= EPOCH_TURNS || agentTurns.total >= EPOCH_TURNS) {
            notice();
            return finish("refused", "limite", 1);
        }
        if (this.windowFull(room)) {
            notice();
            return finish("refused", "janela", 1);
        }
        this.sql("INSERT OR IGNORE INTO room_epoch_turns VALUES (?,?,?,?)").run(
            room,
            chronicle.current_epoch,
            agentId,
            eventId,
        );
        this.sql("INSERT OR IGNORE INTO room_turn_window VALUES (?,?,?,?)").run(room, agentId, eventId, this.wall());
        finish("admitted", null, 1);
    }

    /** `troca` without a valid chronicler, the pause's cause during a pause, `normal` otherwise. */
    private contextOf(roomId: string): LedgerContext {
        const chronicle = this.chronicle(roomId);
        if (!chronicle || !this.valid(chronicle, this.monotonic())) return "troca";
        return this.epochContext(roomId, chronicle.current_epoch);
    }

    /** A pause carries its cause; a person epoch is normal traffic. */
    private epochContext(roomId: string, epoch: number): LedgerContext {
        const row = this.sql("SELECT kind,cause FROM room_epochs WHERE room_id=? AND epoch_seq=?").get(
            roomId,
            epoch,
        ) as { kind: string; cause: "troca" | "retomada" | null } | undefined;
        return row?.kind === "pausa" ? (row.cause ?? "retomada") : "normal";
    }

    private windowFull(roomId: string): boolean {
        const since = this.wall() - WINDOW_MS;
        this.sql("DELETE FROM room_turn_window WHERE room_id=? AND at_wall<=?").run(roomId, since);
        const { total } = this.sql("SELECT count(*) AS total FROM room_turn_window WHERE room_id=? AND at_wall>?").get(
            roomId,
            since,
        ) as { total: number };
        return total >= WINDOW_TURNS;
    }

    private valid(chronicle: Chronicle, now: number): boolean {
        return (
            chronicle.process_id === this.processId &&
            chronicle.lease_until_mono > now &&
            this.grantActive(chronicle.agent_id, chronicle.room_id, chronicle.revision)
        );
    }

    private chronicle(roomId: string): Chronicle | undefined {
        return this.sql("SELECT * FROM room_chronicle WHERE room_id=?").get(roomId) as Chronicle | undefined;
    }

    private grantActive(agentId: string, roomId: string, revision: number): boolean {
        return !!this.sql(
            "SELECT 1 FROM room_grants WHERE agent_id=? AND room_id=? AND revision=? AND state='active'",
        ).get(agentId, roomId, revision);
    }

    private isAgent(mxid: string): boolean {
        if (this.otherBots.has(mxid)) return true;
        const prefix = "@clawdia_";
        const suffix = `:${this.serverName}`;
        if (!mxid.startsWith(prefix) || !mxid.endsWith(suffix)) return false;
        const local = mxid.slice(prefix.length, -suffix.length);
        return (this.sql("SELECT id FROM agents").all() as { id: string }[]).some(
            ({ id }) => id.replaceAll("-", "") === local,
        );
    }

    /** Context-bound counters are stored as `name:context`; global ones without a suffix. */
    private count(name: string, context?: LedgerContext, value = 1): void {
        this.sql(
            "INSERT INTO room_ledger_counters VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=value+excluded.value",
        ).run(context ? `${name}:${context}` : name, value);
    }

    /** Prepared once per connection: the cost per batch must not include compiling the same SQL again. */
    private sql(text: string): StatementSync {
        let statement = this.statements.get(text);
        if (!statement) {
            statement = this.db.prepare(text);
            this.statements.set(text, statement);
        }
        return statement;
    }

    /** Every write transaction also persists retained error counters, which are cleared only after COMMIT. */
    private transaction(work: () => void): void {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            work();
            for (const [name, value] of this.retained) this.count(name, undefined, value);
            this.db.exec("COMMIT");
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
        if (this.retained.size) {
            this.retained.clear();
            this.retainedSince = null;
            this.sidecar();
        }
    }

    /**
     * A fixed log token and label, never IDs or text. The counter stays in memory until a write succeeds; while it
     * cannot be written, a file next to the database tells the report that errors are retained.
     */
    private failed(label: string, counter = "ledger_errors"): void {
        console.error(LEDGER_ERROR_LOG, label);
        this.retained.set(counter, (this.retained.get(counter) ?? 0) + 1);
        this.retainedSince ??= this.wall();
        try {
            if (this.db.isTransaction) this.db.exec("ROLLBACK");
            if (!this.enabled) throw new Error("schema_unavailable");
            this.transaction(() => {});
        } catch {
            this.sidecar();
        }
    }

    /** Write or remove the retained-errors file; the shadow never interrupts the service. */
    private sidecar(): void {
        try {
            const location = this.db.location();
            if (!location) return;
            const file = path.join(path.dirname(location), RETAINED_ERRORS_FILE);
            if (!this.retained.size) rmSync(file, { force: true });
            else
                writeFileSync(
                    file,
                    JSON.stringify({
                        counters: Object.fromEntries(this.retained),
                        since: new Date(this.retainedSince ?? this.wall()).toISOString(),
                    }),
                    { mode: 0o600 },
                );
        } catch {
            // The fixed log line remains the record of last resort.
        }
    }
}

interface ContextReport {
    /** covered / (covered + expired + pending); null without any observation. */
    coverage: number | null;
    covered: number;
    expired: number;
    pending: number;
    latency: Record<string, number>;
    receipts: Record<string, number>;
    simulated_notices: number;
    window_person: number;
}

export interface LedgerReport {
    schema: { state: "ok" | "ausente" | "falhou"; error: string | null; at: string | null };
    rooms: {
        chronicled: number;
        valid: number;
        revoked: number;
        expired: number;
        paused: number;
        person_epoch: number;
    };
    contexts: Record<LedgerContext, ContextReport>;
    pending: {
        sightings: number;
        oldest_sighting_s: number | null;
        waiting_receipts: number;
        oldest_waiting_s: number | null;
    };
    counters: Record<string, number>;
    /** Errors the service logged but could not yet write to `agents.sqlite`; null when none are retained. */
    retained_errors: { counters: Record<string, number>; since: string } | null;
}

/** Columns the report reads; a schema without them (for example, a migration rolled back) is diagnosed only. */
const REPORT_COLUMNS: Record<string, string[]> = {
    room_chronicle: ["room_id", "agent_id", "revision", "current_epoch", "lease_until_wall"],
    room_epochs: ["room_id", "epoch_seq", "kind", "cause"],
    room_grants: ["agent_id", "room_id", "revision", "state"],
    room_ledger_counters: ["name", "value"],
    room_agent_receipts: ["state", "reason", "context", "received_wall"],
    room_ledger_seen: ["room_id", "seen_wall"],
};

function retainedErrors(folder: string): LedgerReport["retained_errors"] {
    try {
        const parsed = JSON.parse(readFileSync(path.join(folder, RETAINED_ERRORS_FILE), "utf8")) as {
            counters?: unknown;
            since?: unknown;
        };
        const counters = Object.fromEntries(
            Object.entries(parsed.counters ?? {}).filter(
                (entry): entry is [string, number] => /^[a-z_]+$/u.test(entry[0]) && typeof entry[1] === "number",
            ),
        );
        return { counters, since: typeof parsed.since === "string" ? parsed.since.slice(0, 32) : "" };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        return { counters: {}, since: "" };
    }
}

/**
 * Shadow metrics, counts only: no room, event or user IDs and no text. Every query runs in one read transaction,
 * so a concurrent `tick` cannot move an observation between two of them. A room's context is read offline from the
 * wall-clock lease, the grant and the current epoch; the 7-day criterion reads `contexts.normal`. `probe` runs
 * between two reads, for tests only.
 */
export function ledgerReport(folder: string, now: number = Date.now(), probe?: () => void): LedgerReport {
    const db = new DatabaseSync(path.join(folder, "agents.sqlite"), { readOnly: true });
    try {
        db.exec("BEGIN");
        try {
            return readReport(db, folder, now, probe);
        } finally {
            db.exec("COMMIT");
        }
    } finally {
        db.close();
    }
}

function readReport(db: DatabaseSync, folder: string, now: number, probe?: () => void): LedgerReport {
    {
        const table = (name: string): boolean =>
            !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
        const empty = (): ContextReport => ({
            coverage: null,
            covered: 0,
            expired: 0,
            pending: 0,
            latency: {},
            receipts: {},
            simulated_notices: 0,
            window_person: 0,
        });
        const report: LedgerReport = {
            schema: { state: "ausente", error: null, at: null },
            rooms: { chronicled: 0, valid: 0, revoked: 0, expired: 0, paused: 0, person_epoch: 0 },
            contexts: { normal: empty(), retomada: empty(), troca: empty() },
            pending: { sightings: 0, oldest_sighting_s: null, waiting_receipts: 0, oldest_waiting_s: null },
            counters: {},
            retained_errors: retainedErrors(folder),
        };
        if (table("room_ledger_status")) {
            const status = db
                .prepare("SELECT state,error,at_wall FROM room_ledger_status WHERE name='schema'")
                .get() as { state: "ok" | "falhou"; error: string | null; at_wall: number } | undefined;
            if (status)
                report.schema = {
                    state: status.state,
                    error: status.error,
                    at: new Date(status.at_wall).toISOString(),
                };
        }
        if (report.schema.state !== "ok") return report;
        const missing = Object.entries(REPORT_COLUMNS).some(([from, columns]) =>
            columns.some((name) => !db.prepare(`SELECT 1 FROM pragma_table_info('${from}') WHERE name=?`).get(name)),
        );
        if (missing) {
            report.schema = { ...report.schema, state: "falhou", error: report.schema.error ?? "schema_incompatible" };
            return report;
        }
        // Room context, as the service would see it now.
        const contextOf = new Map<string, LedgerContext>();
        for (const room of db
            .prepare(
                `SELECT c.room_id,c.lease_until_wall,e.kind,e.cause,
                EXISTS(SELECT 1 FROM room_grants g WHERE g.agent_id=c.agent_id AND g.room_id=c.room_id
                    AND g.revision=c.revision AND g.state='active') AS granted
                FROM room_chronicle c LEFT JOIN room_epochs e ON e.room_id=c.room_id AND e.epoch_seq=c.current_epoch`,
            )
            .all() as {
            room_id: string;
            lease_until_wall: number;
            kind: string;
            cause: string | null;
            granted: number;
        }[]) {
            report.rooms.chronicled++;
            const valid = room.granted === 1 && room.lease_until_wall > now;
            if (room.granted !== 1) report.rooms.revoked++;
            else if (!valid) report.rooms.expired++;
            else report.rooms.valid++;
            if (room.kind === "pausa") report.rooms.paused++;
            else report.rooms.person_epoch++;
            contextOf.set(
                room.room_id,
                !valid
                    ? "troca"
                    : room.kind === "pausa"
                      ? ((room.cause as LedgerContext | null) ?? "retomada")
                      : "normal",
            );
        }
        for (const { name, value } of db.prepare("SELECT name,value FROM room_ledger_counters ORDER BY name").all() as {
            name: string;
            value: number;
        }[]) {
            const [base, context] = name.split(":") as [string, LedgerContext | undefined];
            const target = context && CONTEXTS.includes(context) ? report.contexts[context] : undefined;
            if (!target) report.counters[name] = value;
            else if (base.startsWith("latency_")) {
                target.latency[base.slice("latency_".length)] = value;
                target.covered += value;
            } else if (base === "seen_positioned_before") target.covered += value;
            else if (base === "seen_expired") target.expired += value;
            else if (base === "simulated_notices") target.simulated_notices = value;
            else if (base === "window_person") target.window_person = value;
            else report.counters[name] = value;
        }
        probe?.();
        for (const { context, label, total } of db
            .prepare(
                `SELECT coalesce(context,'troca') AS context,
                CASE WHEN state='refused' THEN 'refused:'||coalesce(reason,'') ELSE state END AS label,
                count(*) AS total FROM room_agent_receipts WHERE state<>'waiting' GROUP BY 1,2 ORDER BY 1,2`,
            )
            .all() as { context: LedgerContext; label: string; total: number }[])
            report.contexts[context].receipts[label] = total;
        const pending = db.prepare("SELECT room_id,seen_wall FROM room_ledger_seen").all() as {
            room_id: string;
            seen_wall: number;
        }[];
        for (const seen of pending) report.contexts[contextOf.get(seen.room_id) ?? "troca"].pending++;
        report.pending.sightings = pending.length;
        if (pending.length)
            report.pending.oldest_sighting_s = Math.round((now - Math.min(...pending.map((s) => s.seen_wall))) / 1000);
        const waiting = db
            .prepare(
                "SELECT count(*) AS total,min(received_wall) AS oldest FROM room_agent_receipts WHERE state='waiting'",
            )
            .get() as { total: number; oldest: number | null };
        report.pending.waiting_receipts = waiting.total;
        if (waiting.oldest !== null) report.pending.oldest_waiting_s = Math.round((now - waiting.oldest) / 1000);
        for (const context of CONTEXTS) {
            const entry = report.contexts[context];
            const total = entry.covered + entry.expired + entry.pending;
            entry.coverage = total ? entry.covered / total : null;
        }
        return report;
    }
}

/**
 * Before returning to `:7`, with the service stopped: drop only rows that slice 2 rules created (`controlled=1`),
 * refuse waiting receipts, release leases and require a resume batch from whichever chronicler comes next. Rows of
 * the current flow, including a bot's explicit mention, stay for `:7`. Run before `factory-off`, which refuses any
 * non-terminal turn.
 */
export async function agentsOff(folder: string): Promise<{ dropped: number; refused: number }> {
    const release = await lock(folder, {
        realpath: true,
        lockfilePath: path.join(folder, "writer.lock"),
        retries: 0,
        stale: 10_000,
    });
    try {
        const db = new DatabaseSync(path.join(folder, "agents.sqlite"));
        try {
            db.exec("BEGIN IMMEDIATE");
            try {
                const table = (name: string): boolean =>
                    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
                const column = (from: string, name: string): boolean =>
                    !!db.prepare(`SELECT 1 FROM pragma_table_info('${from}') WHERE name=?`).get(name);
                if (
                    table("turn_pi_files") &&
                    db
                        .prepare(
                            `SELECT 1 FROM room_turns t JOIN turn_pi_files p ON p.agent_id=t.agent_id AND p.event_id=t.event_id
                            WHERE t.state IN ('executing','execution_lost') AND p.file='pi-anthropic.sqlite' LIMIT 1`,
                        )
                        .get()
                )
                    throw new Error("room_anthropic_not_drained");
                let dropped = 0;
                let refused = 0;
                if (column("room_turns", "controlled"))
                    dropped = Number(
                        db
                            .prepare(
                                "UPDATE room_turns SET state='dropped' WHERE controlled=1 AND state IN ('pending','executing','execution_lost')",
                            )
                            .run().changes,
                    );
                if (table("room_agent_receipts"))
                    refused = Number(
                        db
                            .prepare(
                                `UPDATE room_agent_receipts SET state='refused',reason='agents_off',body=NULL,decided_wall=?
                                WHERE state='waiting'`,
                            )
                            .run(Date.now()).changes,
                    );
                if (table("room_chronicle"))
                    db.exec(
                        column("room_chronicle", "resume_required")
                            ? "UPDATE room_chronicle SET lease_until_mono=0,lease_until_wall=0,resume_required=1"
                            : "UPDATE room_chronicle SET lease_until_mono=0",
                    );
                db.exec("COMMIT");
                return { dropped, refused };
            } catch (error) {
                db.exec("ROLLBACK");
                throw error;
            }
        } finally {
            db.close();
        }
    } finally {
        await release();
    }
}
