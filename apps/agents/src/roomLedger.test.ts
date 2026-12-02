/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { lock } from "proper-lockfile";
import { AgentMatrixClient } from "./AgentMatrixClient.ts";
import { loadFactory } from "./FactoryManifest.ts";
import { AgentManager } from "./matrix.ts";
import { PiConversation } from "./pi.ts";
import { agentsOff, ensureLedgerSchema, ledgerReport, RoomLedger, type LedgerReport } from "./roomLedger.ts";
import type { RoomGrant, SharingSync } from "./roomSharingTypes.ts";
import { AgentStore, type Agent } from "./store.ts";
import { downgradeTurns } from "./turnRecovery.ts";

const ROOM = "!room:test";
const P = "@p:test"; // authorized person, owner of every agent
const Q = "@q:test"; // person outside ELEMENT_AGENTS_ALLOWED_USERS

interface Event {
    event_id: string;
    sender: string;
    type: string;
    content: Record<string, unknown>;
    redacts?: string;
    unsigned?: Record<string, unknown>;
    to: Agent[];
}

const botOf = (agent: Agent) => `@clawdia_${agent.id.replaceAll("-", "")}:test`;

function grantRoom(store: AgentStore, agent: Agent, audience: string[], room = ROOM): void {
    store.roomControl(agent.id, `$share-${agent.id}-${Math.random()}`, room, "share");
    const checking = store.grant(agent.id, room)!;
    store.roomSync(checking, "initial");
    assert.ok(store.activateRoom(store.grant(agent.id, room)!, audience));
}

/** Three agents A < B < C by ID; A and B (and C when asked) share ROOM with P, Q and an unlisted bot X. */
function fixture(t: TestContext, options: { grantC?: boolean } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "room-ledger-"));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    t.after(() => {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const [A, B, C] = [0, 1, 2]
        .map((n) => store.create(P, `key${n}`, `Agent ${n}`, ""))
        .sort((x, y) => (x.id < y.id ? -1 : 1));
    const audience = [P, Q, "@x:test", botOf(A), botOf(B), botOf(C)].sort();
    for (const agent of options.grantC ? [A, B, C] : [A, B]) grantRoom(store, agent, audience);
    const clock = { mono: 1_000_000, wall: Date.parse("2026-12-02T12:00:00Z") };
    const make = () =>
        new RoomLedger(store.database, {
            serverName: "test",
            allowedUsers: [P],
            monotonic: () => clock.mono,
            wall: () => clock.wall,
        });
    let ledger = make();
    const tokens = new Map<string, string | null>();
    let serial = 0;
    const ev = (id: string, sender: string, to: Agent[] = [], extra: Partial<Event> = {}): Event => ({
        event_id: id,
        sender,
        type: "m.room.encrypted",
        content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "opaque" },
        to,
        ...extra,
    });
    const batch = (events: Event[], next: string): SharingSync =>
        ({ next_batch: next, rooms: { join: { [ROOM]: { timeline: { events } } } } }) as unknown as SharingSync;
    /** The current flow admitted a decrypted mention, then the shadow saw it. */
    const deliver = (agent: Agent, id: string, sender: string) => {
        store.admitRoom(store.grant(agent.id, ROOM)! as RoomGrant, id, sender, "texto");
        ledger.received(agent.id, ROOM, { event_id: id, sender, content: {} });
    };
    /** beforeSync, emission, afterSync of one batch for one bot. */
    const sync = (agent: Agent, events: Event[], options: { prev?: string | null; complete?: boolean } = {}) => {
        const prev = options.prev !== undefined ? options.prev : (tokens.get(agent.id) ?? null);
        const next = `t${++serial}`;
        ledger.observe(agent.id, batch(events, next), () => prev);
        for (const event of events) if (event.to.includes(agent)) deliver(agent, event.event_id, event.sender);
        if (options.complete !== false) ledger.completed(agent.id);
        tokens.set(agent.id, next);
        return { prev, next };
    };
    const db = store.database;
    const one = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).get(...args) as T;
    const chronicle = () =>
        one<{
            agent_id: string;
            term: number;
            current_epoch: number;
            resume_epoch: number | null;
            last_kind: string;
            since_token: string | null;
        }>("SELECT * FROM room_chronicle WHERE room_id=?", ROOM);
    const epochKind = (epoch: number) =>
        one<{ kind: string }>("SELECT kind FROM room_epochs WHERE room_id=? AND epoch_seq=?", ROOM, epoch).kind;
    const position = (id: string) =>
        one<{ epoch_seq: number; opens_epoch: number; seq: number } | undefined>(
            "SELECT epoch_seq,opens_epoch,seq FROM room_ledger WHERE room_id=? AND event_id=?",
            ROOM,
            id,
        );
    const receipt = (agent: Agent, id: string) =>
        one<{ state: string; reason: string | null; chronicle_valid: number | null; body: string | null } | undefined>(
            "SELECT state,reason,chronicle_valid,body FROM room_agent_receipts WHERE agent_id=? AND event_id=?",
            agent.id,
            id,
        );
    const turns = (epoch: number) =>
        one<{ n: number }>("SELECT count(*) AS n FROM room_epoch_turns WHERE room_id=? AND epoch_seq=?", ROOM, epoch).n;
    /** A counter summed over its contexts (`name` and `name:<context>`). */
    const counter = (name: string) =>
        one<{ value: number | null }>(
            "SELECT sum(value) AS value FROM room_ledger_counters WHERE name=? OR name LIKE ?",
            name,
            `${name}:%`,
        ).value ?? 0;
    return {
        dir,
        store,
        A,
        B,
        C,
        clock,
        get ledger() {
            return ledger;
        },
        restart() {
            ledger = make();
        },
        ev,
        sync,
        deliver,
        chronicle,
        epochKind,
        position,
        receipt,
        turns,
        counter,
        tokens,
    };
}

/** A is the chronicler of a person epoch opened by P's `p-open`. */
function chronicled(f: ReturnType<typeof fixture>) {
    f.ledger.completed(f.A.id);
    f.ledger.completed(f.B.id);
    f.sync(f.A, []);
    assert.equal(f.chronicle().agent_id, f.A.id);
    assert.equal(f.epochKind(f.chronicle().current_epoch), "pausa");
    f.sync(f.A, [f.ev("$p-open", P)]);
    assert.equal(f.epochKind(f.chronicle().current_epoch), "pessoa");
    return f.chronicle().current_epoch;
}

void test("ledger P1.1: an event of an earlier epoch admits nothing after P opened a new one, nor during a pause", (t) => {
    const f = fixture(t);
    const e0epoch = chronicled(f);
    // 1. C mentions B; A positions e0 in the current person epoch. B has not received it.
    f.sync(f.A, [f.ev("$e0", botOf(f.C), [f.B])]);
    assert.equal(f.position("$e0")!.epoch_seq, e0epoch);
    // 2. P writes: E1 opens.
    f.sync(f.A, [f.ev("$p1", P)]);
    const e1 = f.chronicle().current_epoch;
    assert.notEqual(e1, e0epoch);
    // 3. Six agent mentions in E1, alternating between A and B.
    const six = [1, 2, 3, 4, 5, 6].map((n) => f.ev(`$c${n}`, botOf(f.C), [n % 2 ? f.A : f.B]));
    f.sync(f.A, six);
    f.sync(f.B, six);
    assert.equal(f.turns(e1), 6);
    // 4. B receives e0 only now.
    f.sync(f.B, [f.ev("$e0", botOf(f.C), [f.B])]);
    assert.deepEqual(
        { ...f.receipt(f.B, "$e0") },
        { state: "refused", reason: "fora_da_epoca", chronicle_valid: 1, body: null },
    );
    assert.equal(f.turns(e1), 6);
    assert.equal(f.turns(e0epoch), 0);
    assert.equal(f.counter("simulated_notices"), 0);
    // 6. Pause: A's grant is revoked; B takes over with a resume batch, then an old positioned event arrives.
    f.store.roomControl(f.A.id, "$revoke-a", ROOM, "revoke");
    f.sync(f.B, []);
    assert.equal(f.chronicle().agent_id, f.B.id);
    assert.equal(f.chronicle().term, 2);
    const pause = f.chronicle().current_epoch;
    assert.equal(f.epochKind(pause), "pausa");
    f.sync(f.B, [f.ev("$e0b", botOf(f.C), [])]);
    f.deliver(f.B, "$c2", botOf(f.C)); // already decided for B: stays as it was
    assert.equal(f.receipt(f.B, "$c2")!.state, "admitted");
    f.deliver(f.B, "$c1", botOf(f.C)); // positioned in E1, first received by B during the pause
    assert.equal(f.receipt(f.B, "$c1")!.reason, "fora_da_epoca");
    assert.equal(f.counter("simulated_notices"), 1);
});

void test("ledger P1.1: losing the chronicler refuses positioned mentions until a successor resumes", (t) => {
    const f = fixture(t);
    const epoch = chronicled(f);
    f.sync(f.A, [f.ev("$c1", botOf(f.C)), f.ev("$c2", botOf(f.C))]);
    assert.equal(f.position("$c1")!.epoch_seq, epoch);
    // Revocation: the epoch is still current, but no chronicler is valid.
    f.store.roomControl(f.A.id, "$revoke-a", ROOM, "revoke");
    f.deliver(f.B, "$c1", botOf(f.C));
    assert.deepEqual(
        { ...f.receipt(f.B, "$c1") },
        {
            state: "refused",
            reason: "cronista_invalido",
            chronicle_valid: 0,
            body: null,
        },
    );
    assert.equal(f.turns(epoch), 0);
    assert.deepEqual(ledgerReport(f.dir, f.clock.wall).contexts.troca.receipts, { "refused:cronista_invalido": 1 });
});

void test("ledger P1.1: a chronicler lease that lapses by time refuses positioned mentions", (t) => {
    const f = fixture(t);
    const epoch = chronicled(f);
    f.sync(f.A, [f.ev("$c1", botOf(f.C))]);
    f.clock.mono += 91_000;
    f.deliver(f.B, "$c1", botOf(f.C));
    assert.equal(f.receipt(f.B, "$c1")!.reason, "cronista_invalido");
    assert.equal(f.turns(epoch), 0);
    // The wall clock jumping does not revive or expire the lease.
    f.clock.wall += 3_600_000;
    f.deliver(f.A, "$c1", botOf(f.C));
    assert.equal(f.receipt(f.A, "$c1")!.reason, "cronista_invalido");
});

void test("ledger P1.2: a resume batch keeps its pause, and its replay reuses that pause and notice", (t) => {
    const f = fixture(t);
    const epoch = chronicled(f);
    f.sync(
        f.A,
        [1, 2, 3, 4, 5, 6].map((n) => f.ev(`$x${n}`, botOf(f.C), [f.A])),
    );
    assert.equal(f.turns(epoch), 6);
    // 1-2. A stops; P writes p1, then C mentions B. Nothing positions them.
    f.sync(f.B, []); // B observes while A is valid
    f.clock.mono += 91_000;
    f.ledger.completed(f.B.id);
    const history = [f.ev("$p1", P), f.ev("$c1", botOf(f.C), [f.B])];
    // 3. B is the lowest apt bot: its next batch carries p1 and c1 and is a resume batch.
    const resume = f.sync(f.B, history);
    const pause = f.chronicle().current_epoch;
    assert.deepEqual(
        { agent: f.chronicle().agent_id, term: f.chronicle().term, kind: f.epochKind(pause) },
        { agent: f.B.id, term: 2, kind: "pausa" },
    );
    assert.deepEqual([f.position("$p1")!.epoch_seq, f.position("$p1")!.opens_epoch], [pause, 0]);
    assert.deepEqual([f.position("$c1")!.epoch_seq, f.position("$c1")!.opens_epoch], [pause, 0]);
    assert.equal(f.receipt(f.B, "$c1")!.reason, "fora_da_epoca");
    assert.equal(f.counter("simulated_notices"), 1);
    // 4. Replay of the same batch (same previous token) with c2 appended.
    f.sync(f.B, [...history, f.ev("$c2", botOf(f.C), [f.B])], { prev: resume.prev });
    assert.equal(f.chronicle().current_epoch, pause);
    assert.equal(f.chronicle().resume_epoch, pause);
    assert.deepEqual([f.position("$c2")!.epoch_seq, f.position("$c2")!.opens_epoch], [pause, 0]);
    assert.equal(f.receipt(f.B, "$c2")!.reason, "fora_da_epoca");
    assert.equal(f.counter("simulated_notices"), 1);
    assert.equal(f.counter("resumes_replayed"), 1);
    assert.equal(
        (f.store.database.prepare("SELECT count(*) AS n FROM room_epochs WHERE room_id=?").get(ROOM) as { n: number })
            .n,
        pause,
    );
    // 5. A later batch: P writes p2 and C mentions B.
    f.sync(f.B, [f.ev("$p2", P), f.ev("$c3", botOf(f.C), [f.B])]);
    const reopened = f.chronicle().current_epoch;
    assert.equal(f.epochKind(reopened), "pessoa");
    assert.equal(f.position("$p2")!.opens_epoch, 1);
    assert.equal(f.receipt(f.B, "$c3")!.state, "admitted");
    assert.equal(f.turns(reopened), 1);
    // 7. B, behind, sees the opener A positioned long ago: nothing moves.
    const before = f.position("$p-open");
    f.sync(f.B, [f.ev("$p-open", P)]);
    assert.deepEqual(f.position("$p-open"), before);
    assert.equal(f.chronicle().current_epoch, reopened);
});

void test("ledger P1.2: a gap keeps the term, pauses, and history in that batch does not reopen the budget", (t) => {
    const f = fixture(t);
    chronicled(f);
    f.sync(f.A, [f.ev("$p1", P), f.ev("$c1", botOf(f.C), [f.B])], { prev: "unknown-cursor" });
    assert.equal(f.chronicle().term, 1);
    assert.equal(f.epochKind(f.chronicle().current_epoch), "pausa");
    assert.equal(f.position("$p1")!.opens_epoch, 0);
    f.deliver(f.B, "$c1", botOf(f.C));
    assert.equal(f.receipt(f.B, "$c1")!.reason, "fora_da_epoca");
    assert.equal(f.counter("resumes_gap"), 1);
});

void test("ledger: a delayed bot defers mentions until the chronicler positions them, in the chronicler's order", (t) => {
    const f = fixture(t);
    chronicled(f);
    // B is ahead: it receives P's message and eight mentions before A's sync has them.
    const events = [f.ev("$p", P), ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => f.ev(`$m${n}`, botOf(f.C), [f.B]))];
    f.sync(f.B, events);
    assert.ok(events.slice(1).every((event) => f.receipt(f.B, event.event_id)!.state === "waiting"));
    f.sync(f.A, events);
    const epoch = f.position("$p")!.epoch_seq;
    assert.equal(f.position("$m1")!.epoch_seq, epoch);
    assert.equal(f.turns(epoch), 6);
    assert.deepEqual(
        events.slice(1).map((event) => f.receipt(f.B, event.event_id)!.reason),
        [null, null, null, null, null, null, "limite", "limite"],
    );
    assert.equal(f.counter("simulated_notices"), 1);
    // Replaying B's batch neither duplicates receipts nor turns.
    f.sync(f.B, events, { prev: null });
    assert.equal(f.turns(epoch), 6);
    assert.equal(
        (f.store.database.prepare("SELECT count(*) AS n FROM room_agent_receipts").get() as { n: number }).n,
        8,
    );
});

void test("ledger: one message mentioning two agents with one slot left admits exactly one turn", (t) => {
    const f = fixture(t);
    const epoch = chronicled(f);
    f.sync(
        f.A,
        [1, 2, 3, 4, 5].map((n) => f.ev(`$x${n}`, botOf(f.C), [f.A])),
    );
    assert.equal(f.turns(epoch), 5);
    f.sync(f.A, [f.ev("$both", botOf(f.C), [f.A])]);
    f.deliver(f.B, "$both", botOf(f.C));
    assert.equal(f.turns(epoch), 6);
    assert.deepEqual([f.receipt(f.A, "$both")!.state, f.receipt(f.B, "$both")!.reason], ["admitted", "limite"]);
    assert.equal(f.counter("simulated_notices"), 1);
});

void test("ledger: the room window counts turns; the 13th mention of an unauthorized person is still admitted today", (t) => {
    const f = fixture(t);
    chronicled(f);
    // Window with 11 turns, then one message mentioning A and B.
    for (let n = 1; n <= 11; n++) {
        if (n === 5 || n === 9) f.sync(f.A, [f.ev(`$p${n}`, P)]); // a person reopens the epoch budget, not the window
        f.sync(f.A, [f.ev(`$w${n}`, botOf(f.C), [f.A])]);
    }
    f.sync(f.A, [f.ev("$both", botOf(f.C), [f.A])]);
    f.deliver(f.B, "$both", botOf(f.C));
    const window = (f.store.database.prepare("SELECT count(*) AS n FROM room_turn_window").get() as { n: number }).n;
    assert.equal(window, 12);
    assert.equal(f.receipt(f.B, "$both")!.reason, "janela");
    // Q, an unauthorized person, is never refused by the current flow.
    for (let n = 1; n <= 2; n++) f.deliver(f.A, `$q${n}`, Q);
    assert.equal(f.counter("window_person"), 2);
    assert.equal(
        (f.store.database.prepare("SELECT count(*) AS n FROM room_turns WHERE sender=?").get(Q) as { n: number }).n,
        2,
    );
    // P is exempt; an hour later the window has room again.
    f.deliver(f.A, "$p-turn", P);
    assert.equal(f.counter("window_person"), 2);
    f.clock.wall += 3_600_001;
    f.sync(f.A, [f.ev("$later", botOf(f.C), [f.A])]);
    assert.equal(f.receipt(f.A, "$later")!.state, "admitted");
});

void test("ledger: redactions in the batch, in both formats, and redacted envelopes never open an epoch", (t) => {
    const f = fixture(t);
    const epoch = chronicled(f);
    const redaction = (id: string, target: string, v11: boolean): Event => ({
        event_id: id,
        sender: P,
        type: "m.room.redaction",
        content: v11 ? { redacts: target } : {},
        ...(v11 ? {} : { redacts: target }),
        to: [],
    });
    f.sync(f.A, [f.ev("$gone-top", P), redaction("$r1", "$gone-top", false)]);
    f.sync(f.A, [f.ev("$gone-v11", P), redaction("$r2", "$gone-v11", true)]);
    f.sync(f.A, [
        f.ev("$stripped", P, [], { content: {}, unsigned: { redacted_because: { event_id: "$r3" } } }),
        f.ev("$edit", P, [], {
            content: { "ciphertext": "opaque", "m.relates_to": { rel_type: "m.replace" } },
        }),
        f.ev("$reaction", P, [], {
            content: { "ciphertext": "opaque", "m.relates_to": { rel_type: "m.annotation" } },
        }),
    ]);
    assert.equal(f.chronicle().current_epoch, epoch);
    for (const id of ["$gone-top", "$gone-v11", "$stripped"]) assert.equal(f.position(id)!.opens_epoch, 0, id);
    // An agent mention redacted in the same batch is refused; a later redaction never reopens or closes anything.
    f.sync(f.A, [f.ev("$c", botOf(f.C), [f.A]), redaction("$r4", "$c", true)]);
    assert.equal(f.receipt(f.A, "$c")!.reason, "redigido");
    f.sync(f.A, [redaction("$r5", "$p-open", true)]);
    assert.equal(f.chronicle().current_epoch, epoch);
});

void test("ledger election: liveness after a completed batch, lowest apt ID, no grace for new rooms", (t) => {
    const f = fixture(t, { grantC: true });
    // No bot has completed a batch in this process: nobody claims.
    f.sync(f.B, [], { complete: false });
    f.sync(f.A, [], { complete: false });
    assert.equal(f.chronicle(), undefined);
    // B completes first, but A is the lowest apt ID once it completes too; a new room has no grace.
    f.ledger.completed(f.B.id);
    f.ledger.completed(f.C.id);
    f.sync(f.B, []);
    assert.equal(f.chronicle().agent_id, f.B.id);
    // A becomes apt later; B keeps renewing and is not displaced.
    f.ledger.completed(f.A.id);
    f.sync(f.A, []);
    f.sync(f.B, []);
    assert.equal(f.chronicle().agent_id, f.B.id);
    // B's sync stops: 90 s after its last completed batch, A (lowest apt) takes over; C does not while A is apt.
    f.clock.mono += 91_000;
    f.ledger.completed(f.A.id);
    f.ledger.completed(f.C.id);
    f.sync(f.C, []);
    assert.equal(f.chronicle().agent_id, f.B.id);
    f.sync(f.A, []);
    assert.deepEqual([f.chronicle().agent_id, f.chronicle().term], [f.A.id, 2]);
    // B's sync comes back: it does not write while A renews.
    const before = f.chronicle();
    f.sync(f.B, [f.ev("$late", P)]);
    assert.deepEqual(f.chronicle(), before);
    assert.equal(f.position("$late"), undefined);
});

void test("ledger election: continuation across a restart keeps the term; grace only for an apt previous chronicler", (t) => {
    const f = fixture(t);
    const epoch = chronicled(f);
    f.restart();
    // In the first 120 s only A may continue; B, apt, waits.
    f.ledger.completed(f.B.id);
    f.sync(f.B, []);
    assert.equal(f.chronicle().agent_id, f.A.id);
    f.sync(f.A, [], { complete: false });
    assert.deepEqual([f.chronicle().term, f.chronicle().current_epoch], [1, epoch]);
    // Discontinuous token after a restart: same term, a pause.
    f.restart();
    f.sync(f.A, [], { prev: "elsewhere" });
    assert.equal(f.chronicle().term, 1);
    assert.equal(f.epochKind(f.chronicle().current_epoch), "pausa");
    // A revoked previous chronicler gives no grace.
    f.restart();
    f.store.roomControl(f.A.id, "$revoke-a", ROOM, "revoke");
    f.ledger.completed(f.B.id);
    f.sync(f.B, []);
    assert.deepEqual([f.chronicle().agent_id, f.chronicle().term], [f.B.id, 2]);
});

void test("ledger: a waiting receipt past its deadline, or from another process, is refused when its position arrives", (t) => {
    const f = fixture(t);
    chronicled(f);
    f.deliver(f.B, "$slow", botOf(f.C));
    f.deliver(f.B, "$old", botOf(f.C));
    f.clock.mono += 601_000;
    f.ledger.completed(f.A.id);
    f.sync(f.A, [f.ev("$slow", botOf(f.C))], { prev: f.tokens.get(f.A.id) });
    assert.equal(f.receipt(f.B, "$slow")!.reason, "sem_posicao");
    f.restart();
    f.sync(f.A, [f.ev("$old", botOf(f.C))]);
    assert.equal(f.receipt(f.B, "$old")!.reason, "sem_posicao");
    // Unpositioned sightings expire into the coverage counter.
    f.sync(f.B, [f.ev("$never", P)]);
    f.clock.mono += 601_000;
    f.ledger.tick();
    assert.equal(f.counter("seen_expired"), 1);
});

void test("ledger shadow: current admission, grants and ignored events are what they would be without the ledger", (t) => {
    const f = fixture(t);
    chronicled(f);
    const snapshot = () =>
        ["room_grants", "room_ignored_events", "room_controls"].map((table) =>
            f.store.database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
        );
    const turnsWithoutShadow = () =>
        f.store.database
            .prepare(
                "SELECT agent_id,event_id,room_id,revision,sender,body,answer,state,encrypted_json,controlled FROM room_turns ORDER BY rowid",
            )
            .all();
    const before = snapshot();
    const mentions = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => f.ev(`$c${n}`, botOf(f.C), [f.A, f.B]));
    for (const mention of mentions) f.sync(f.A, [mention]);
    f.sync(f.B, mentions);
    f.deliver(f.A, "$person", Q);
    // Every mention is admitted by the current flow, refused or not by the shadow.
    assert.equal(turnsWithoutShadow().length, 17);
    assert.ok(turnsWithoutShadow().every((row) => row.state === "pending" && row.controlled === 0));
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(
        f.store.database
            .prepare("SELECT sender_kind,count(*) AS n FROM room_turns GROUP BY sender_kind ORDER BY 1")
            .all()
            .map((r) => Object.values(r)),
        [
            ["agente", 16],
            ["pessoa", 1],
        ],
    );
});

void test("ledger shadow: a failing schema disables the shadow without throwing", (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "room-ledger-schema-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    new AgentStore(path.join(dir, "agents.sqlite")).close();
    const reader = new DatabaseSync(path.join(dir, "agents.sqlite"), { readOnly: true });
    t.after(() => reader.close());
    const logs = t.mock.method(console, "error", () => {});
    const shadow = new RoomLedger(reader, { serverName: "test" });
    shadow.observe("agent", { next_batch: "x" }, () => null);
    shadow.received("agent", ROOM, { event_id: "$x", sender: P, content: {} });
    shadow.tick();
    assert.deepEqual(logs.mock.calls[0]?.arguments, ["room_ledger_error", "schema"]);
    assert.equal(logs.mock.callCount(), 1);
});

void test("ledger report: contexts apart, pending sightings in the denominator, chronicler validity, no IDs", (t) => {
    const f = fixture(t);
    chronicled(f);
    // B sees s1 before A positions it; s2 is still unpositioned.
    f.sync(f.B, [f.ev("$s1", P)]);
    f.sync(f.A, [f.ev("$s1", P), f.ev("$c1", botOf(f.C), [f.A])]);
    f.clock.mono += 2_000;
    f.sync(f.B, [f.ev("$s2", P)]);
    let report = ledgerReport(f.dir, f.clock.wall + 1_000);
    assert.equal(report.schema.state, "ok");
    assert.deepEqual(report.rooms, { chronicled: 1, valid: 1, revoked: 0, expired: 0, paused: 0, person_epoch: 1 });
    assert.deepEqual(
        { ...report.contexts.normal },
        {
            coverage: 0.5,
            covered: 1,
            expired: 0,
            pending: 1,
            latency: { le_5s: 1 },
            receipts: { admitted: 1 },
            simulated_notices: 0,
            window_person: 0,
        },
    );
    assert.deepEqual(report.pending, {
        sightings: 1,
        oldest_sighting_s: 1,
        waiting_receipts: 0,
        oldest_waiting_s: null,
    });
    assert.equal(report.counters.terms_new, 1);
    // The wall-clock lease lapses: the room counts as expired and its pending sighting moves to `troca`.
    report = ledgerReport(f.dir, f.clock.wall + 91_000);
    assert.deepEqual([report.rooms.valid, report.rooms.expired], [0, 1]);
    assert.deepEqual([report.contexts.normal.pending, report.contexts.troca.pending], [0, 1]);
    assert.equal(report.contexts.normal.coverage, 1);
    assert.equal(report.contexts.troca.coverage, 0);
    // Revoked: the refusal is counted under `troca`, never with normal traffic.
    f.store.roomControl(f.A.id, "$revoke", ROOM, "revoke");
    f.deliver(f.B, "$c1", botOf(f.C));
    report = ledgerReport(f.dir, f.clock.wall + 1_000);
    assert.deepEqual([report.rooms.valid, report.rooms.revoked], [0, 1]);
    assert.deepEqual(report.contexts.troca.receipts, { "refused:cronista_invalido": 1 });
    assert.deepEqual(report.contexts.normal.receipts, { admitted: 1 });
    const run = spawnSync(process.execPath, [path.join(import.meta.dirname, "turnRecovery.ts"), "agents", f.dir], {
        encoding: "utf8",
    });
    assert.equal(run.status, 0);
    assert.equal((JSON.parse(run.stdout) as LedgerReport).schema.state, "ok");
    for (const secret of [f.A.id, f.B.id, ROOM, "$c1", "$s2", P]) assert.ok(!run.stdout.includes(secret), secret);
});

void test("ledger report: the schema state is explicit when the first migration fails or never ran", (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "room-ledger-failed-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    t.after(() => store.close());
    assert.equal(ledgerReport(dir).schema.state, "ausente");
    // A conflicting table makes the migration fail after the status table exists.
    store.database.exec("CREATE TABLE room_agent_receipts (x TEXT)");
    const logs = t.mock.method(console, "error", () => {});
    const shadow = new RoomLedger(store.database, { serverName: "test" });
    shadow.observe("agent", { next_batch: "x" }, () => null);
    assert.deepEqual(logs.mock.calls[0]?.arguments, ["room_ledger_error", "schema"]);
    const report = ledgerReport(dir);
    assert.equal(report.schema.state, "falhou");
    assert.match(report.schema.error ?? "", /no such column/u);
    assert.ok(report.schema.at);
    assert.equal(store.database.prepare("SELECT 1 FROM sqlite_master WHERE name='room_chronicle'").get(), undefined);
});

void test("ledger P2: the replay of a resume batch with a reset cursor (since null) reuses the same pause", (t) => {
    const f = fixture(t);
    chronicled(f);
    f.clock.mono += 91_000;
    f.ledger.completed(f.B.id);
    // B's cursor was reset (filter recreated): its resume batch has no previous token.
    const history = [f.ev("$p1", P), f.ev("$c1", botOf(f.C), [f.B])];
    f.sync(f.B, history, { prev: null });
    const pause = f.chronicle().current_epoch;
    assert.equal(f.epochKind(pause), "pausa");
    assert.equal(f.counter("simulated_notices"), 1);
    // Crash after the ledger write, before the SDK persists the cursor: the same batch, since null again.
    f.sync(f.B, [...history, f.ev("$p2", P), f.ev("$c2", botOf(f.C), [f.B])], { prev: null });
    assert.equal(f.chronicle().current_epoch, pause);
    assert.deepEqual([f.position("$p2")!.epoch_seq, f.position("$p2")!.opens_epoch], [pause, 0]);
    assert.equal(f.receipt(f.B, "$c2")!.reason, "fora_da_epoca");
    assert.equal(f.counter("simulated_notices"), 1);
    assert.equal(f.counter("resumes_replayed"), 1);
    assert.equal(f.counter("resumes_gap"), 0);
});

void test("ledger P2: after agents-off, the same chronicler's continuous batch starts with a pause", async (t) => {
    const f = fixture(t);
    const epoch = chronicled(f);
    assert.deepEqual(await agentsOff(f.dir), { dropped: 0, refused: 0 });
    f.restart();
    f.sync(f.A, [f.ev("$c1", botOf(f.C), [f.A])]);
    assert.equal(f.chronicle().term, 1);
    const pause = f.chronicle().current_epoch;
    assert.notEqual(pause, epoch);
    assert.equal(f.epochKind(pause), "pausa");
    assert.equal(f.receipt(f.A, "$c1")!.reason, "fora_da_epoca");
    assert.equal(f.counter("resumes_forced"), 1);
    // The marker is consumed: the next continuous batch is normal and a person reopens the budget.
    f.sync(f.A, [f.ev("$p", P), f.ev("$c2", botOf(f.C), [f.A])]);
    assert.equal(f.epochKind(f.chronicle().current_epoch), "pessoa");
    assert.equal(f.receipt(f.A, "$c2")!.state, "admitted");
});

void test("ledger P2: a v11 redaction seen before its target marks the target and keeps it from opening an epoch", (t) => {
    const f = fixture(t);
    const epoch = chronicled(f);
    f.sync(f.A, [{ event_id: "$r", sender: P, type: "m.room.redaction", content: { redacts: "$late" }, to: [] }]);
    f.sync(f.A, [f.ev("$late", P), f.ev("$c", botOf(f.C), [f.A])]);
    assert.equal(f.chronicle().current_epoch, epoch);
    assert.deepEqual(
        { ...f.store.database.prepare("SELECT opens_epoch,redacted FROM room_ledger WHERE event_id='$late'").get() },
        { opens_epoch: 0, redacted: 1 },
    );
    assert.equal(f.receipt(f.A, "$c")!.state, "admitted");
});

void test("ledger P2: per-decision counts use the epoch index, not the room's history", (t) => {
    const f = fixture(t);
    const plan = (sql: string) =>
        (f.store.database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("!r", 1, "a") as { detail: string }[])
            .map((row) => row.detail)
            .join(" ");
    for (const sql of ["SELECT count(*) AS total FROM room_epoch_turns WHERE room_id=? AND epoch_seq=? AND agent_id=?"])
        assert.match(plan(sql), /USING COVERING INDEX room_epoch_turns_epoch/u);
    assert.match(
        (
            f.store.database
                .prepare("EXPLAIN QUERY PLAN SELECT count(*) FROM room_turn_window WHERE room_id=? AND at_wall>?")
                .all("!r", 1) as { detail: string }[]
        )
            .map((row) => row.detail)
            .join(" "),
        /room_turn_window_at/u,
    );
});

void test("ledger report: one read transaction, so a tick between two queries cannot show 100% coverage", (t) => {
    const f = fixture(t);
    chronicled(f);
    f.sync(f.B, [f.ev("$seen", P)]);
    f.sync(f.A, [f.ev("$seen", P)]);
    f.sync(f.B, [f.ev("$stuck", P)]);
    f.clock.mono += 601_000;
    f.sync(f.A, []); // A keeps renewing: the room stays in normal traffic
    let ticks = 0;
    const report = ledgerReport(f.dir, f.clock.wall + 1_000, () => {
        // The service expires the stuck sighting while the report is between its counter and pending reads.
        f.ledger.tick();
        ticks++;
    });
    assert.equal(ticks, 1);
    assert.equal(f.counter("seen_expired"), 1);
    // Same snapshot: the sighting is still pending and not yet expired, so coverage stays below 1.
    assert.deepEqual(
        [report.contexts.normal.covered, report.contexts.normal.expired, report.contexts.normal.pending],
        [1, 0, 1],
    );
    assert.equal(report.contexts.normal.coverage, 0.5);
    const after = ledgerReport(f.dir, f.clock.wall + 1_000);
    assert.deepEqual([after.contexts.normal.expired, after.contexts.normal.pending], [1, 0]);
    assert.equal(after.contexts.normal.coverage, 0.5);
});

void test("ledger report: positions made during a pause count under its cause, also in a replayed resume", (t) => {
    const f = fixture(t, { grantC: true });
    for (const agent of [f.A, f.B, f.C]) f.ledger.completed(agent.id);
    // A's claim opens a `troca` pause; a continuous batch keeps it (no person yet).
    f.sync(f.A, []);
    f.sync(f.B, [f.ev("$late", botOf(f.C))]);
    f.clock.mono += 65_000;
    f.ledger.completed(f.A.id);
    f.sync(f.A, [f.ev("$late", botOf(f.C))]);
    assert.equal(f.counter("latency_le_600s:troca"), 1);
    assert.equal(f.counter("latency_le_600s:normal"), 0);
    // A is revoked; B claims (`troca`), and the replay of that batch keeps the cause.
    f.store.roomControl(f.A.id, "$revoke-a", ROOM, "revoke");
    f.ledger.completed(f.B.id);
    f.ledger.completed(f.C.id);
    const claim = f.sync(f.B, []);
    f.sync(f.C, [f.ev("$replayed", botOf(f.C))]);
    f.sync(f.B, [f.ev("$replayed", botOf(f.C))], { prev: claim.prev });
    assert.equal(f.counter("resumes_replayed"), 1);
    assert.equal(f.counter("latency_le_5s:troca"), 1);
    assert.equal(f.counter("latency_le_5s:retomada"), 0);
    assert.deepEqual(ledgerReport(f.dir, f.clock.wall + 1_000).contexts.normal.latency, {});
});

void test("ledger errors: a failed counter write is logged, retained in memory and persisted later, no extra file", (t) => {
    const f = fixture(t);
    chronicled(f);
    const files = () => readdirSync(f.dir).sort();
    const before = files();
    const logs = t.mock.method(console, "error", () => {});
    // Another writer holds the database: every ledger write fails, the counter included.
    const blocker = new DatabaseSync(path.join(f.dir, "agents.sqlite"));
    blocker.exec("BEGIN IMMEDIATE");
    f.sync(f.A, [f.ev("$blocked", P)]);
    assert.deepEqual(logs.mock.calls[0]?.arguments, ["room_ledger_error", "observe"]);
    let report = ledgerReport(f.dir, f.clock.wall);
    assert.equal(report.counters.ledger_errors, undefined);
    assert.ok(!("retained_errors" in report));
    // Nothing new in the state directory (the backup lists it): only the log line records the error now.
    assert.deepEqual(files(), before);
    // Writes come back: the next write transaction persists the retained count.
    blocker.exec("COMMIT");
    blocker.close();
    f.ledger.tick();
    report = ledgerReport(f.dir, f.clock.wall);
    assert.equal(report.counters.ledger_errors, 1);
    assert.deepEqual(files(), before);
});

void test("ledger report: room_ledger_status without a column it reads is incompatible, not a crash", (t) => {
    const f = fixture(t);
    chronicled(f);
    f.store.database.exec("ALTER TABLE room_ledger_status DROP COLUMN at_wall");
    const report = ledgerReport(f.dir, f.clock.wall);
    assert.deepEqual(report.schema, { state: "falhou", error: "schema_incompatible", at: null });
    assert.equal(report.rooms.chronicled, 0);
    assert.equal(report.generated_at, new Date(f.clock.wall).toISOString());
});

void test("ledger report: an incompatible or failed schema returns only the recorded diagnosis", (t) => {
    const f = fixture(t);
    chronicled(f);
    // A later migration rolled back a column the report reads.
    f.store.database.exec("ALTER TABLE room_chronicle DROP COLUMN lease_until_wall");
    let report = ledgerReport(f.dir);
    assert.deepEqual([report.schema.state, report.schema.error], ["falhou", "schema_incompatible"]);
    assert.equal(report.rooms.chronicled, 0);
    // A recorded failure is shown as recorded, without reading metrics.
    f.store.database
        .prepare("UPDATE room_ledger_status SET state='falhou',error='no such column: x' WHERE name='schema'")
        .run();
    report = ledgerReport(f.dir);
    assert.deepEqual([report.schema.state, report.schema.error], ["falhou", "no such column: x"]);
    assert.deepEqual(report.counters, {});
});

void test("ledger P2: agents-off wins over a null-cursor replay; the forced resume's replay reuses the new pause", async (t) => {
    const f = fixture(t);
    chronicled(f);
    f.clock.mono += 91_000;
    f.ledger.completed(f.B.id);
    f.sync(f.B, [], { prev: null });
    const old = f.chronicle().current_epoch;
    // The null-cursor resume is still B's last batch when the service stops for agents-off.
    assert.deepEqual([f.chronicle().last_kind, f.chronicle().since_token], ["retomada", null]);
    assert.deepEqual(await agentsOff(f.dir), { dropped: 0, refused: 0 });
    f.restart();
    f.sync(f.B, [], { prev: null });
    const forced = f.chronicle().current_epoch;
    assert.ok(forced > old);
    assert.equal(f.epochKind(forced), "pausa");
    assert.equal(f.counter("resumes_forced"), 1);
    // The forced batch replayed (cursor still null): the new pause again, no third one.
    f.sync(f.B, [f.ev("$c", botOf(f.C))], { prev: null });
    assert.equal(f.chronicle().current_epoch, forced);
    assert.equal(f.counter("resumes_replayed"), 1);
});

void test("ledger cost: DMs, events the current flow did not admit and idle observers open no write transaction", (t) => {
    const f = fixture(t);
    chronicled(f);
    const exec = t.mock.method(f.store.database, "exec");
    const begins = () => exec.mock.calls.filter((call) => String(call.arguments[0]).startsWith("BEGIN")).length;
    f.ledger.received(f.A.id, "!dm:test", { event_id: "$dm", sender: P, content: {} });
    f.ledger.received(f.A.id, ROOM, { event_id: "$not-admitted", sender: botOf(f.C), content: {} });
    f.sync(f.B, []);
    f.ledger.observe(f.C.id, { next_batch: "c1" } as SharingSync, () => null);
    f.ledger.tick();
    assert.equal(begins(), 0);
    // A turn that still has something to record does pay for its transaction.
    f.deliver(f.A, "$turn", P);
    assert.equal(begins(), 1);
    f.deliver(f.A, "$turn", P);
    assert.equal(begins(), 1);
});

/** A real client, so `processSync` runs through both of its paths; decryption is simulated by the emitter. */
class SyncClient extends AgentMatrixClient {
    public stopped = false;
    public override stop(): void {
        this.stopped = true;
    }
    public override async start(): Promise<void> {}
    public run(batch: SharingSync): Promise<void> {
        return this.processSync(batch, async (name, ...payload) => {
            if (name === "room.message") this.emit("room.decrypted_event", ...payload);
            this.emit(name, ...payload);
        });
    }
}

async function syncPaths(t: TestContext, factory: boolean) {
    const dir = mkdtempSync(path.join(tmpdir(), "room-ledger-sync-"));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const created = store.create(P, "key", "Agent", "");
    store.token(created.id, "fixture");
    store.room(created.id, "!dm:test");
    const agent = store.get(created.id)!;
    const self = botOf(agent);
    grantRoom(store, agent, [P, self, "@other:test"].sort());
    t.mock.method(PiConversation, "open", async () => {
        throw new Error("model_must_not_open");
    });
    const logs = t.mock.method(console, "error", () => {});
    const client = new SyncClient("https://invalid.test", "fixture");
    Object.assign(client, {
        getJoinedRoomMembers: async () => [agent.owner, self],
        getUserId: async () => self,
        doRequest: async () => ({}),
    });
    Object.defineProperty(client, "crypto", {
        value: {
            updateSyncData: async () => {},
            isRoomEncrypted: async () => false,
            encryptRoomEvent: async (_r: string, _t: string, b: unknown) => b,
        },
    });
    class Manager extends AgentManager {
        protected override createClient(): AgentMatrixClient {
            return client;
        }
        protected override machine(): undefined {
            return undefined;
        }
    }
    const delegation = factory
        ? new Map([[agent.id, await loadFactory(path.join(import.meta.dirname, "factories"), "principal")]])
        : undefined;
    const manager = new Manager(
        {
            stateDir: dir,
            model: "faux-1",
            homeserver: "https://invalid.test",
            serverName: "test",
            adminToken: "",
            ...(delegation ? { delegation } : {}),
        },
        store,
    );
    t.after(async () => {
        await manager.close();
        store.close();
        rmSync(dir, { recursive: true, force: true });
    });
    await manager.recover(agent);
    assert.equal(client.decisionsEnabled, factory);
    // The ledger's own table disappears: every ledger write fails from now on.
    store.database.exec("DROP TABLE room_ledger");
    const message = (id: string, sender: string, body: string, mentions: string[] = []) => ({
        event_id: id,
        sender,
        type: "m.room.message",
        content: { "msgtype": "m.text", body, "m.mentions": { user_ids: mentions } },
    });
    await client.run({
        next_batch: "s1",
        rooms: {
            join: {
                "!dm:test": { timeline: { events: [message("$dm", P, "olá")] } },
                [ROOM]: { timeline: { events: [message("$room", "@other:test", "oi", [self])] } },
            },
        },
    } as unknown as SharingSync);
    // The room is lost from the timeline in the next batch: suspension still applies.
    await client.run({
        next_batch: "s2",
        rooms: { join: { [ROOM]: { timeline: { events: [], limited: true } } } },
    } as unknown as SharingSync);
    assert.equal(client.stopped, false);
    assert.ok(store.database.prepare("SELECT 1 FROM messages WHERE event_id='$dm'").get());
    assert.ok(store.database.prepare("SELECT 1 FROM room_turns WHERE event_id='$room'").get());
    assert.equal(store.grant(agent.id, ROOM)!.state, "suspended");
    // The failing batch is counted; the suspended room is no longer observed in the next one.
    assert.deepEqual(
        { ...store.database.prepare("SELECT value FROM room_ledger_counters WHERE name='ledger_errors'").get() },
        { value: 1 },
    );
    assert.ok(logs.mock.calls.some((call) => call.arguments[0] === "room_ledger_error"));
}

void test("ledger failure in the void sync path (no factory): sync, DM and room admission continue", (t) =>
    syncPaths(t, false));

void test("ledger failure in the awaited sync path (factory): sync, DM and room admission continue", (t) =>
    syncPaths(t, true));

/** The :7 production image (branch api/small-fixes-20261130), extracted from git. */
async function seven(dir: string) {
    const root = path.resolve(import.meta.dirname, "../../..");
    const old = path.join(dir, "seven");
    mkdirSync(old);
    const archive = execFileSync(
        "git",
        ["archive", "68dcd195b766f36199079d02565ddc333c3c3210", "apps/agents/src", "apps/agents/package.json"],
        { cwd: root },
    );
    execFileSync("tar", ["-xf", "-", "-C", old], { input: archive });
    const app = path.join(old, "apps/agents");
    symlinkSync(path.resolve(import.meta.dirname, "../node_modules"), path.join(app, "node_modules"));
    const { AgentStore: OldStore } = await import(path.join(app, "src/store.ts"));
    const { RoomSharing: OldSharing } = await import(path.join(app, "src/RoomSharing.ts"));
    return { OldStore, OldSharing };
}

void test("agents-off keeps a bot mention admitted by the current flow for :7, drops only slice 2 rows", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "agents-off-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "agents.sqlite");
    const current = new AgentStore(file);
    const x = current.create(P, "key-x", "X", "");
    const y = current.create(P, "key-y", "Y", "");
    const audience = [P, botOf(x), botOf(y)].sort();
    grantRoom(current, x, audience);
    const ledger = new RoomLedger(current.database, { serverName: "test", allowedUsers: [P] });
    // The current flow admits Y's explicit mention of X; the shadow marks it as an agent turn.
    current.admitRoom(current.grant(x.id, ROOM)!, "$mention", botOf(y), "X, pode revisar?");
    ledger.received(x.id, ROOM, { event_id: "$mention", sender: botOf(y), content: {} });
    // A row as slice 2 would create it.
    current.database
        .prepare(
            "INSERT INTO room_turns (agent_id,event_id,room_id,revision,sender,body,answer,controlled) VALUES (?,?,?,?,?,?,?,1)",
        )
        .run(x.id, "$controlled", ROOM, current.grant(x.id, ROOM)!.revision, botOf(y), "x", "aviso pronto");
    assert.deepEqual(
        {
            ...current.database
                .prepare("SELECT sender_kind,controlled FROM room_turns WHERE event_id='$mention'")
                .get(),
        },
        { sender_kind: "agente", controlled: 0 },
    );
    current.close();
    // With the writer lock held, it refuses.
    const release = await lock(dir, { realpath: true, lockfilePath: path.join(dir, "writer.lock"), stale: 10_000 });
    await assert.rejects(agentsOff(dir));
    await release();
    assert.deepEqual(await agentsOff(dir), { dropped: 1, refused: 1 });
    // :7 processes the current flow's turn and ignores the dropped one.
    const { OldStore, OldSharing } = await seven(dir);
    const store = new OldStore(file) as AgentStore;
    t.after(() => store.close());
    const agent = store.get(x.id)!;
    const sent: string[] = [];
    const state = [
        { type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } },
        { type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
        { type: "m.room.power_levels", state_key: "", content: { users: { [P]: 100 }, invite: 0 } },
        ...audience.map((id) => ({ type: "m.room.member", state_key: id, content: { membership: "join" } })),
    ];
    const bot = {
        getRoomState: async () => state,
        crypto: { encryptRoomEvent: async (_r: string, _t: string, content: { body: string }) => content },
        doRequest: async (_m: string, _p: string, _q: unknown, body: { body: string }) => sent.push(body.body),
    };
    const prompts: string[] = [];
    const open = async () => ({
        reply: async (_id: string, prompt: string) => {
            prompts.push(prompt);
            return "revisado";
        },
        abort: async () => {},
        close: async () => {},
    });
    const sharing = new OldSharing(agent, bot, store, { serverName: "test", stateDir: dir, model: "faux-1" }, open);
    await sharing.tick();
    await sharing.close();
    assert.deepEqual(sent, ["revisado"]);
    assert.deepEqual(prompts, [`Solicitante Matrix: ${botOf(y)}\nMensagem na sala autorizada:\nX, pode revisar?`]);
    assert.equal(
        store.database.prepare("SELECT state FROM room_turns WHERE event_id='$controlled'").get()?.state,
        "dropped",
    );
});

void test("agents-off refuses room turns lost in pi-anthropic.sqlite and runs before factory-off", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "agents-off-order-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new AgentStore(path.join(dir, "agents.sqlite"));
    const x = store.create(P, "key-x", "X", "");
    grantRoom(store, x, [P, botOf(x)].sort());
    ensureLedgerSchema(store.database);
    const revision = store.grant(x.id, ROOM)!.revision;
    store.database
        .prepare(
            "INSERT INTO room_turns (agent_id,event_id,room_id,revision,sender,body,state,controlled) VALUES (?,?,?,?,?,?,?,?)",
        )
        .run(x.id, "$lost", ROOM, revision, P, "x", "execution_lost", 0);
    store.database.prepare("INSERT INTO turn_pi_files VALUES (?,?,?)").run(x.id, "$lost", "pi-anthropic.sqlite");
    store.close();
    await assert.rejects(agentsOff(dir), /room_anthropic_not_drained/);
    // Drained by the new binary; a slice 2 row is still pending.
    const again = new AgentStore(path.join(dir, "agents.sqlite"));
    again.database.prepare("UPDATE room_turns SET state='delivered' WHERE event_id='$lost'").run();
    again.database.prepare("UPDATE room_controls SET delivered=1").run();
    again.database
        .prepare(
            "INSERT INTO room_turns (agent_id,event_id,room_id,revision,sender,body,controlled) VALUES (?,?,?,?,?,?,1)",
        )
        .run(x.id, "$controlled", ROOM, revision, botOf(x), "x");
    again.close();
    await assert.rejects(downgradeTurns(dir, true), /turns_not_drained/);
    assert.deepEqual(await agentsOff(dir), { dropped: 1, refused: 0 });
    await downgradeTurns(dir, true);
});
