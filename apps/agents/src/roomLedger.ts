/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { randomUUID } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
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
const LATENCY_BUCKETS: [number, string][] = [
    [5_000, "latency_le_5s"],
    [30_000, "latency_le_30s"],
    [60_000, "latency_le_60s"],
    [WAIT_MS, "latency_le_600s"],
];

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
    since_token: string | null;
    next_token: string | null;
    last_kind: "normal" | "retomada";
    resume_epoch: number | null;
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
    /** Wall clock for the hourly window, which spans restarts. */
    wall?: () => number;
}

/** Additive schema; `:7` ignores the new tables and columns. */
export function ensureLedgerSchema(db: DatabaseSync): void {
    db.exec("BEGIN IMMEDIATE");
    try {
        const column = (name: string): boolean =>
            !!db.prepare("SELECT 1 FROM pragma_table_info('room_turns') WHERE name=?").get(name);
        if (!column("sender_kind")) db.exec("ALTER TABLE room_turns ADD COLUMN sender_kind TEXT");
        if (!column("controlled")) db.exec("ALTER TABLE room_turns ADD COLUMN controlled INTEGER NOT NULL DEFAULT 0");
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
            CREATE INDEX IF NOT EXISTS room_agent_receipts_waiting ON room_agent_receipts(room_id) WHERE state='waiting';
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
        db.exec("COMMIT");
    } catch (error) {
        db.exec("ROLLBACK");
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
            ensureLedgerSchema(db);
        } catch {
            this.enabled = false;
            this.failed("schema", "schema_errors");
        }
    }

    /** Call after the existing room checks of `beforeSync`, synchronously, before the batch is emitted. */
    public observe(agentId: string, batch: SharingSync, previousToken: () => unknown): void {
        if (!this.enabled) return;
        try {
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
            this.transaction(() => {
                const turn = this.db
                    .prepare(
                        "SELECT sender,revision,sender_kind FROM room_turns WHERE agent_id=? AND event_id=? AND room_id=?",
                    )
                    .get(agentId, event.event_id, roomId) as
                    | { sender: string; revision: number; sender_kind: string | null }
                    | undefined;
                if (!turn) return;
                const agent = this.isAgent(turn.sender);
                const first = turn.sender_kind === null;
                if (first)
                    this.db
                        .prepare(
                            "UPDATE room_turns SET sender_kind=? WHERE agent_id=? AND event_id=? AND sender_kind IS NULL",
                        )
                        .run(agent ? "agente" : "pessoa", agentId, event.event_id);
                if (agent) {
                    // The turn is already stored by the current flow: the shadow receipt never keeps the text.
                    this.db
                        .prepare(
                            `INSERT OR IGNORE INTO room_agent_receipts
                            (agent_id,event_id,room_id,revision,sender,body,state,process_id,received_mono,received_wall)
                            VALUES (?,?,?,?,?,NULL,'waiting',?,?,?)`,
                        )
                        .run(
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
                    if (this.windowFull(roomId)) this.count("window_person");
                    else
                        this.db
                            .prepare("INSERT OR IGNORE INTO room_turn_window VALUES (?,?,?,?)")
                            .run(roomId, agentId, event.event_id, this.wall());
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
            const waiting = this.db
                .prepare("SELECT agent_id,event_id FROM room_agent_receipts WHERE state='waiting' ORDER BY rowid")
                .all() as { agent_id: string; event_id: string }[];
            for (const receipt of waiting) this.transaction(() => this.decide(receipt.agent_id, receipt.event_id));
            this.transaction(() => {
                const now = this.monotonic();
                const expired = this.db
                    .prepare("DELETE FROM room_ledger_seen WHERE process_id<>? OR seen_mono<?")
                    .run(this.processId, now - WAIT_MS).changes;
                if (expired) this.count("seen_expired", Number(expired));
            });
        } catch {
            this.failed("tick");
        }
    }

    private observeBatch(agentId: string, batch: SharingSync, previous: string | null): void {
        const now = this.monotonic();
        const grants = this.db
            .prepare("SELECT room_id,revision,audience_json FROM room_grants WHERE agent_id=? AND state='active'")
            .all(agentId) as { room_id: string; revision: number; audience_json: string }[];
        for (const grant of grants) {
            const events = (batch.rooms?.join?.[grant.room_id]?.timeline?.events ?? []) as LedgerEvent[];
            const row = this.chronicle(grant.room_id);
            const role = this.role(agentId, grant, row, now);
            if (role === "observer") {
                this.sighted(grant.room_id, events, now);
                continue;
            }
            let kind: "normal" | "retomada" | "replay";
            let term = row?.term ?? 0;
            if (role === "claim") {
                term += 1;
                kind = "retomada";
                this.count("terms_new");
            } else if (previous !== null && previous === row!.next_token) kind = "normal";
            else if (previous !== null && previous === row!.since_token)
                kind = row!.last_kind === "retomada" ? "replay" : "normal";
            else {
                kind = "retomada";
                this.count("resumes_gap");
            }
            let current = row?.current_epoch ?? 0;
            let resumeEpoch = row?.resume_epoch ?? null;
            if (kind === "retomada") {
                current = this.openEpoch(grant.room_id, "pausa", null, term);
                resumeEpoch = current;
                this.db
                    .prepare(
                        `UPDATE room_agent_receipts SET state='refused',reason='retomada',body=NULL,decided_wall=?,chronicle_valid=1
                        WHERE room_id=? AND state='waiting'`,
                    )
                    .run(this.wall(), grant.room_id);
            } else if (kind === "replay") {
                // The same resume batch again: the same pause, its notice flag and its decided receipts stay.
                current = resumeEpoch!;
                this.count("resumes_replayed");
            }
            const resuming = kind !== "normal";
            const audience = new Set(JSON.parse(grant.audience_json) as string[]);
            const redacted = new Set(events.flatMap(redactionTargets));
            let seq = row?.last_seq ?? 0;
            const exists = this.db.prepare("SELECT 1 FROM room_ledger WHERE room_id=? AND event_id=?");
            const insert = this.db.prepare("INSERT INTO room_ledger VALUES (?,?,?,?,?,?,?,?,0)");
            for (const event of events) {
                if (typeof event.event_id !== "string" || typeof event.sender !== "string") continue;
                // A position never changes, and an event that already has one never moves the current epoch.
                if (exists.get(grant.room_id, event.event_id)) continue;
                const opens = !resuming && this.opensEpoch(event, audience, redacted);
                if (opens) current = this.openEpoch(grant.room_id, "pessoa", event.event_id, term);
                const gone = redacted.has(event.event_id) || !!event.unsigned?.redacted_because;
                insert.run(
                    grant.room_id,
                    event.event_id,
                    ++seq,
                    current,
                    term,
                    event.sender,
                    opens ? 1 : 0,
                    gone ? 1 : 0,
                );
                this.positioned(grant.room_id, event.event_id, now);
            }
            for (const target of redacted) {
                const marked = this.db
                    .prepare("UPDATE room_ledger SET redacted=1 WHERE room_id=? AND event_id=?")
                    .run(grant.room_id, target).changes;
                if (!marked)
                    this.db
                        .prepare("INSERT OR IGNORE INTO room_ledger_redactions VALUES (?,?)")
                        .run(grant.room_id, target);
            }
            this.db
                .prepare(
                    `INSERT INTO room_chronicle VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(room_id) DO UPDATE SET
                    agent_id=excluded.agent_id,term=excluded.term,revision=excluded.revision,process_id=excluded.process_id,
                    lease_until_mono=excluded.lease_until_mono,since_token=excluded.since_token,next_token=excluded.next_token,
                    last_kind=excluded.last_kind,resume_epoch=excluded.resume_epoch,last_seq=excluded.last_seq,
                    current_epoch=excluded.current_epoch`,
                )
                .run(
                    grant.room_id,
                    agentId,
                    term,
                    grant.revision,
                    this.processId,
                    now + LEASE_MS,
                    previous,
                    batch.next_batch,
                    resuming ? "retomada" : "normal",
                    resumeEpoch,
                    seq,
                    current,
                );
            // Decide in the batch transaction, in the order of the chronicler's stream.
            const ready = this.db
                .prepare(
                    `SELECT r.agent_id,r.event_id FROM room_agent_receipts r JOIN room_ledger l
                    ON l.room_id=r.room_id AND l.event_id=r.event_id WHERE r.room_id=? AND r.state='waiting' ORDER BY l.seq`,
                )
                .all(grant.room_id) as { agent_id: string; event_id: string }[];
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
            this.db
                .prepare("SELECT agent_id FROM room_grants WHERE room_id=? AND state='active' ORDER BY agent_id")
                .all(grant.room_id) as { agent_id: string }[]
        ).find(({ agent_id }) => {
            const last = this.liveness.get(agent_id);
            return last !== undefined && now - last < APT_MS;
        });
        return lowest?.agent_id === agentId ? "claim" : "observer";
    }

    private opensEpoch(event: LedgerEvent, audience: ReadonlySet<string>, redacted: ReadonlySet<string>): boolean {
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
            !event.unsigned?.redacted_because &&
            !redacted.has(event.event_id as string) &&
            relation?.rel_type !== "m.replace" &&
            relation?.rel_type !== "m.annotation"
        );
    }

    private openEpoch(roomId: string, kind: "pessoa" | "pausa", opener: string | null, term: number): number {
        const next = (
            this.db
                .prepare("SELECT coalesce(max(epoch_seq),0)+1 AS next FROM room_epochs WHERE room_id=?")
                .get(roomId) as { next: number }
        ).next;
        this.db.prepare("INSERT INTO room_epochs VALUES (?,?,?,?,?,0)").run(roomId, next, kind, opener, term);
        return next;
    }

    /** Observers record the first sighting of an unpositioned event; positioned ones count once for coverage. */
    private sighted(roomId: string, events: LedgerEvent[], now: number): void {
        for (const event of events) {
            if (typeof event.event_id !== "string") continue;
            const counted = this.db
                .prepare("UPDATE room_ledger SET seen_counted=1 WHERE room_id=? AND event_id=? AND seen_counted=0")
                .run(roomId, event.event_id).changes;
            if (counted) this.count("seen_positioned_before");
            else if (
                !this.db.prepare("SELECT 1 FROM room_ledger WHERE room_id=? AND event_id=?").get(roomId, event.event_id)
            )
                this.db
                    .prepare("INSERT OR IGNORE INTO room_ledger_seen VALUES (?,?,?,?)")
                    .run(roomId, event.event_id, this.processId, now);
        }
    }

    private positioned(roomId: string, eventId: string, now: number): void {
        const seen = this.db
            .prepare("SELECT process_id,seen_mono FROM room_ledger_seen WHERE room_id=? AND event_id=?")
            .get(roomId, eventId) as { process_id: string; seen_mono: number } | undefined;
        if (!seen) return;
        this.db.prepare("DELETE FROM room_ledger_seen WHERE room_id=? AND event_id=?").run(roomId, eventId);
        this.db.prepare("UPDATE room_ledger SET seen_counted=1 WHERE room_id=? AND event_id=?").run(roomId, eventId);
        const bucket =
            seen.process_id === this.processId
                ? LATENCY_BUCKETS.find(([limit]) => now - seen.seen_mono <= limit)
                : undefined;
        this.count(bucket?.[1] ?? "seen_expired");
    }

    /** Slice 2 decision, recorded only in shadow state. The caller holds the write transaction. */
    private decide(agentId: string, eventId: string): void {
        const receipt = this.db
            .prepare("SELECT * FROM room_agent_receipts WHERE agent_id=? AND event_id=?")
            .get(agentId, eventId) as Receipt | undefined;
        if (!receipt || receipt.state !== "waiting") return;
        const now = this.monotonic();
        const finish = (state: "admitted" | "refused", reason: string | null, valid: number | null): void => {
            this.db
                .prepare(
                    `UPDATE room_agent_receipts SET state=?,reason=?,body=NULL,decided_wall=?,chronicle_valid=?
                    WHERE agent_id=? AND event_id=? AND state='waiting'`,
                )
                .run(state, reason, this.wall(), valid, agentId, eventId);
        };
        if (receipt.process_id !== this.processId || now - receipt.received_mono > WAIT_MS)
            return finish("refused", "sem_posicao", null);
        const room = receipt.room_id;
        const position = this.db
            .prepare("SELECT epoch_seq,redacted FROM room_ledger WHERE room_id=? AND event_id=?")
            .get(room, eventId) as { epoch_seq: number; redacted: number } | undefined;
        if (!position) return;
        if (!this.grantActive(agentId, room, receipt.revision)) return finish("refused", "vinculo", null);
        if (
            position.redacted ||
            this.db.prepare("SELECT 1 FROM room_ledger_redactions WHERE room_id=? AND event_id=?").get(room, eventId) ||
            this.db.prepare("SELECT 1 FROM room_ignored_events WHERE agent_id=? AND event_id=?").get(agentId, eventId)
        )
            return finish("refused", "redigido", null);
        const chronicle = this.chronicle(room);
        if (!chronicle || !this.valid(chronicle, now)) return finish("refused", "cronista_invalido", 0);
        const current = this.db
            .prepare("SELECT kind FROM room_epochs WHERE room_id=? AND epoch_seq=?")
            .get(room, chronicle.current_epoch) as { kind: "pessoa" | "pausa" };
        const notice = (): void => {
            const marked = this.db
                .prepare("UPDATE room_epochs SET notified=1 WHERE room_id=? AND epoch_seq=? AND notified=0")
                .run(room, chronicle.current_epoch).changes;
            if (marked) this.count("simulated_notices");
        };
        if (position.epoch_seq !== chronicle.current_epoch || current.kind !== "pessoa") {
            if (current.kind === "pausa") notice();
            return finish("refused", "fora_da_epoca", 1);
        }
        const turns = (where: string, ...args: (string | number)[]): number =>
            (
                this.db
                    .prepare(`SELECT count(*) AS total FROM room_epoch_turns WHERE room_id=? AND epoch_seq=?${where}`)
                    .get(room, chronicle.current_epoch, ...args) as { total: number }
            ).total;
        // Slice 2 adds the per-agent limit command; until then every agent uses the room ceiling.
        if (turns("") >= EPOCH_TURNS || turns(" AND agent_id=?", agentId) >= EPOCH_TURNS) {
            notice();
            return finish("refused", "limite", 1);
        }
        if (this.windowFull(room)) {
            notice();
            return finish("refused", "janela", 1);
        }
        this.db
            .prepare("INSERT OR IGNORE INTO room_epoch_turns VALUES (?,?,?,?)")
            .run(room, chronicle.current_epoch, agentId, eventId);
        this.db
            .prepare("INSERT OR IGNORE INTO room_turn_window VALUES (?,?,?,?)")
            .run(room, agentId, eventId, this.wall());
        finish("admitted", null, 1);
    }

    private windowFull(roomId: string): boolean {
        const since = this.wall() - WINDOW_MS;
        this.db.prepare("DELETE FROM room_turn_window WHERE room_id=? AND at_wall<=?").run(roomId, since);
        const { total } = this.db
            .prepare("SELECT count(*) AS total FROM room_turn_window WHERE room_id=? AND at_wall>?")
            .get(roomId, since) as { total: number };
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
        return this.db.prepare("SELECT * FROM room_chronicle WHERE room_id=?").get(roomId) as Chronicle | undefined;
    }

    private grantActive(agentId: string, roomId: string, revision: number): boolean {
        return !!this.db
            .prepare("SELECT 1 FROM room_grants WHERE agent_id=? AND room_id=? AND revision=? AND state='active'")
            .get(agentId, roomId, revision);
    }

    private isAgent(mxid: string): boolean {
        if (this.otherBots.has(mxid)) return true;
        const prefix = "@clawdia_";
        const suffix = `:${this.serverName}`;
        if (!mxid.startsWith(prefix) || !mxid.endsWith(suffix)) return false;
        const local = mxid.slice(prefix.length, -suffix.length);
        return (this.db.prepare("SELECT id FROM agents").all() as { id: string }[]).some(
            ({ id }) => id.replaceAll("-", "") === local,
        );
    }

    private count(name: string, value = 1): void {
        this.db
            .prepare(
                "INSERT INTO room_ledger_counters VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=value+excluded.value",
            )
            .run(name, value);
    }

    private transaction(work: () => void): void {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            work();
            this.db.exec("COMMIT");
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    /** A fixed label, never IDs or text. The counter is a separate write that may fail too. */
    private failed(label: string, counter = "ledger_errors"): void {
        console.error("Room ledger operation failed", label);
        try {
            if (this.db.isTransaction) this.db.exec("ROLLBACK");
            this.count(counter);
        } catch {
            // The shadow never interrupts the service.
        }
    }
}

/** Shadow metrics, counts only: no room, event or user IDs and no text. */
export function ledgerReport(folder: string): {
    counters: Record<string, number>;
    receipts: Record<string, number>;
    rooms: { chronicled: number; paused: number; person_epoch: number };
    chronicle_invalid_refusals: number;
} {
    const db = new DatabaseSync(path.join(folder, "agents.sqlite"), { readOnly: true });
    try {
        const table = (name: string): boolean =>
            !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
        const report = {
            counters: {} as Record<string, number>,
            receipts: {} as Record<string, number>,
            rooms: { chronicled: 0, paused: 0, person_epoch: 0 },
            chronicle_invalid_refusals: 0,
        };
        if (!table("room_chronicle")) return report;
        for (const { name, value } of db.prepare("SELECT name,value FROM room_ledger_counters ORDER BY name").all() as {
            name: string;
            value: number;
        }[])
            report.counters[name] = value;
        for (const { label, total } of db
            .prepare(
                `SELECT CASE WHEN state='refused' THEN 'refused:'||coalesce(reason,'') ELSE state END AS label,
                count(*) AS total FROM room_agent_receipts GROUP BY label ORDER BY label`,
            )
            .all() as { label: string; total: number }[])
            report.receipts[label] = total;
        report.chronicle_invalid_refusals = report.receipts["refused:cronista_invalido"] ?? 0;
        for (const { kind, total } of db
            .prepare(
                `SELECT e.kind,count(*) AS total FROM room_chronicle c JOIN room_epochs e
                ON e.room_id=c.room_id AND e.epoch_seq=c.current_epoch GROUP BY e.kind`,
            )
            .all() as { kind: string; total: number }[]) {
            report.rooms.chronicled += total;
            if (kind === "pausa") report.rooms.paused = total;
            else report.rooms.person_epoch = total;
        }
        return report;
    } finally {
        db.close();
    }
}

/**
 * Before returning to `:7`, with the service stopped: drop only rows that slice 2 rules created (`controlled=1`),
 * refuse waiting receipts and release leases. Rows of the current flow, including a bot's explicit mention, stay for
 * `:7`. Run before `factory-off`, which refuses any non-terminal turn.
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
                if (db.prepare("SELECT 1 FROM pragma_table_info('room_turns') WHERE name='controlled'").get())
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
                if (table("room_chronicle")) db.exec("UPDATE room_chronicle SET lease_until_mono=0");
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
