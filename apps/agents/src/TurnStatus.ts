/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";
import type { AgentStore } from "./store.ts";

/** The fixed answer a turn records when the model fails; the status of such a turn says it failed. */
export const failedAnswer = "Agent response failed. Please send your message again to try another turn.";

/** Typing lasts this long on the server unless renewed or cleared. */
export const typingTimeout = 30_000;
/** A positive typing signal is renewed this often while the turn runs. */
export const typingRenewal = 20_000;
/** A typing request is aborted by the transport after this long, so a stuck request never holds the queue. */
const typingDeadline = 10_000;
/** The DM status appears once a turn runs this long, or at its first tool call. */
export const statusThreshold = 20_000;
/** The status is edited at most this often, and only when its text changes. */
export const statusInterval = 10_000;

/** Tools the status may name; anything else is never shown. */
const knownTools = new Set(["write_file", "read_file", "restart_machine", "delegate"]);

/**
 * One typing queue per agent and room. Every signal, positive or not, runs in order, so a delayed `true` never lands
 * after a later `false`. Positive signals need the current authorization; `false` never does, so the indicator can be
 * cleared even after access was revoked. Failures are ignored: typing expires by itself on the server.
 */
export class TypingQueue {
    private chain: Promise<void> = Promise.resolve();
    /** The outcome of the last request is unknown: it may have been applied, or may still be. */
    private uncertain = false;
    private readonly send: (typing: boolean, deadline: number) => Promise<unknown>;

    public constructor(send: (typing: boolean, deadline: number) => Promise<unknown>) {
        this.send = send;
    }

    private enqueue(work: () => Promise<void>): void {
        this.chain = this.chain.then(work).catch(() => undefined);
    }

    private put(typing: boolean): Promise<void> {
        return this.send(typing, typingDeadline).then(
            () => {
                this.uncertain = false;
            },
            () => {
                this.uncertain = true;
            },
        );
    }

    /** Settles once every signal queued so far has run. */
    public idle(): Promise<void> {
        return this.chain;
    }

    /**
     * Start typing for one turn: `true` now and every 20 s, each after `authorize` passes. A failed check drops the
     * positive signal, sends `false` and stops renewing. The returned function queues `false` without waiting for it.
     */
    public begin(authorize: () => Promise<void>): () => void {
        let active = true;
        const positive = (): void =>
            this.enqueue(async () => {
                if (!active) return;
                // Never trust a presumed state after an uncertain request: clear it first, as a best effort. The
                // server may still apply an older true it had received, until its own 30 s timeout.
                if (this.uncertain) await this.put(false);
                if (!active) return;
                // The audience is checked right before each true, after any clearing, never from an older check.
                try {
                    await authorize();
                } catch {
                    active = false;
                    clearInterval(timer);
                    await this.put(false);
                    return;
                }
                if (active) await this.put(true);
            });
        const timer = setInterval(positive, typingRenewal);
        timer.unref?.();
        positive();
        let ended = false;
        return () => {
            if (ended) return;
            ended = true;
            active = false;
            clearInterval(timer);
            this.enqueue(() => this.put(false));
        };
    }
}

/** The Matrix side of the DM status, with the same two audience checks as the answers. */
export interface StatusSink {
    /** True only while the DM is exactly the owner and the bot. */
    audience(): Promise<boolean>;
    /**
     * True while a reply of the same room (answer, owner notice or control reply) is pending or being encrypted.
     * Encryption shares the SDK's locks and may start key requests, so the status never encrypts then.
     */
    busy(): boolean;
    encrypt(content: Record<string, unknown>): Promise<unknown>;
    /** PUT an encrypted event under a stable transaction ID; resolves to the homeserver's event ID. */
    send(transaction: string, encrypted: unknown): Promise<string | undefined>;
}

/** Durable state that decides what an orphaned or finished status says. */
export interface StatusReceipt {
    kind: "turn" | "approval";
    answer: string | null;
    delivered: number;
    /** For an approval turn: its delegation's state, refusal and child phase. */
    delegation?: { state: string; refusal: string | null; phase: string | null };
}

/** What one turn did, as observed by the service; only backend fields, never model text. */
export interface TurnStats {
    elapsed: number;
    tools: number;
}

export const statusTexts = {
    answered: "Concluído · a resposta será enviada em seguida",
    delivered: "Concluído",
    deliveryUncertain: "Terminou, mas não sei se a resposta chegou. Confira a conversa acima antes de pedir de novo.",
    executionUncertain:
        "Interrompido durante a execução: pode ter tido efeito e não será repetido. Confira o resultado antes de pedir de novo.",
    delegationUncertain:
        "Delegação interrompida: pode ter tido efeito e não será repetida. Confira antes de pedir de novo.",
} as const;

/** `47 s`, `1 min 12 s`. */
export function duration(milliseconds: number): string {
    const seconds = Math.max(0, Math.floor(milliseconds / 1000));
    return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function toolCount(tools: number): string {
    return `${tools} ${tools === 1 ? "ferramenta" : "ferramentas"}`;
}

/**
 * The status text for a durable receipt, read first from `messages` for turns and approvals alike: recovery may have
 * finished a child and recorded its answer. Uncertainty always wins over a generic completion, and no text offers to
 * send the request again. `final` is true only when the receipt cannot change any more; undefined leaves the status
 * as it is (an approval that will resume, or no receipt).
 */
export function statusFor(
    receipt: StatusReceipt | undefined,
    stats?: TurnStats,
): { text: string; final: boolean } | undefined {
    if (!receipt) return;
    const { answer, delivered } = receipt;
    if (delivered === -3) return { text: statusTexts.deliveryUncertain, final: true };
    if ((delivered === -2 || delivered === -4) && answer === null)
        return {
            text: receipt.kind === "approval" ? statusTexts.delegationUncertain : statusTexts.executionUncertain,
            final: true,
        };
    if (delivered === 1) {
        if (!stats) return { text: statusTexts.delivered, final: true };
        if (answer === failedAnswer) return { text: `Falhou · ${duration(stats.elapsed)}`, final: true };
        return {
            text: [
                statusTexts.delivered,
                duration(stats.elapsed),
                ...(stats.tools ? [toolCount(stats.tools)] : []),
            ].join(" · "),
            final: true,
        };
    }
    if (answer !== null && delivered === 0) return { text: statusTexts.answered, final: false };
    if (receipt.kind === "approval" && answer === null && delivered === 0 && receipt.delegation) {
        const { state, refusal, phase } = receipt.delegation;
        if ((state === "failed" && refusal === "execution_lost") || (state === "running" && phase !== "reserved"))
            return { text: statusTexts.delegationUncertain, final: true };
    }
    return;
}

/** Strip anything but printable text from a backend field and cut it to `limit` code points. */
function label(value: string, limit: number): string {
    const clean = value.replaceAll(/[\p{C}\p{Z}]+/gu, " ").trim();
    const points = [...clean];
    return points.length > limit ? points.slice(0, limit - 1).join("") + "…" : clean;
}

/** One DM turn as the service sees it, from execution start to delivery. */
export class TurnObserver {
    private readonly board: StatusBoard;
    public readonly eventId: string;
    public readonly kind: "turn" | "approval";
    private readonly started: number;
    private stopped?: number;
    private tools = 0;
    private tool?: { name: string; path?: string };
    private delegation?: { id: string; role: string; station: string; state: "running" | "done" | "failed" };
    private awaiting = false;
    private threshold?: ReturnType<typeof setTimeout>;
    private interval?: ReturnType<typeof setInterval>;
    /** The status message, once the homeserver accepted it. */
    public statusEvent?: string;
    public failed = false;
    public lastText?: string;
    private shown = false;
    private ended = false;

    public constructor(board: StatusBoard, eventId: string, kind: "turn" | "approval") {
        this.board = board;
        this.eventId = eventId;
        this.kind = kind;
        this.started = Date.now();
        this.threshold = setTimeout(() => this.show(), statusThreshold);
        this.threshold.unref?.();
    }

    /** First status now, then an edit at most every 10 s while the turn runs. */
    private show(): void {
        if (this.shown || this.stopped !== undefined) return;
        this.shown = true;
        clearTimeout(this.threshold);
        this.board.publish(this);
        this.interval = setInterval(() => this.board.publish(this), statusInterval);
        this.interval.unref?.();
    }

    /** A tool call started; only names from the fixed list are recorded. */
    public toolStarted(name: string): void {
        if (!knownTools.has(name) || this.stopped !== undefined) return;
        this.tools += 1;
        this.tool = { name };
        this.show();
    }

    /** The current file tool succeeded with this file, whose path the machine checked against the request. */
    public toolResult(path: string): void {
        if (this.tool && this.stopped === undefined) this.tool.path = label(path, 40);
    }

    public delegationState(id: string, role: string, station: string, state: "running" | "done" | "failed"): void {
        if (this.stopped !== undefined) return;
        this.delegation = { id, role: label(role, 32), station: label(station, 32), state };
        this.show();
    }

    public awaitingOwner(): void {
        if (this.stopped === undefined) this.awaiting = true;
    }

    /** Text while the turn runs. */
    public text(): string {
        const parts = [`Trabalhando · ${duration(Date.now() - this.started)}`];
        if (this.tool) parts.push(`ferramenta: ${this.tool.name}${this.tool.path ? ` (${this.tool.path})` : ""}`);
        if (this.delegation) {
            const state = { running: "em execução", done: "concluída", failed: "falhou" }[this.delegation.state];
            parts.push(
                `delegação ${this.delegation.id}: ${this.delegation.role}, estação ${this.delegation.station}, ${state}`,
            );
        }
        if (this.awaiting) parts.push("aguardando sua aprovação (veja o aviso da delegação)");
        if (this.tools) parts.push(toolCount(this.tools));
        return parts.join(" · ");
    }

    /** Execution ended (answer recorded or not): no more running edits. */
    public stop(): void {
        if (this.stopped !== undefined) return;
        this.stopped = Date.now();
        clearTimeout(this.threshold);
        clearInterval(this.interval);
    }

    /** The turn left the queue: settle the status from its durable receipt, without delaying anything. */
    public end(): void {
        this.stop();
        if (this.ended) return;
        this.ended = true;
        this.board.settle(this.eventId, this);
    }

    public stats(): TurnStats {
        return { elapsed: (this.stopped ?? Date.now()) - this.started, tools: this.tools };
    }
}

/** The reply of the room has priority, or the last edit is too recent: the operation waits and is tried again. */
class StatusDeferred extends Error {
    public readonly delay: number;

    public constructor(delay = settleRetry) {
        super("status_deferred");
        this.delay = delay;
    }
}

/** How often a deferred final text is tried again, and for how long. */
const settleRetry = 1000;
const settleAttempts = 600;

/**
 * The DM status of one agent: a single queue for its first message, edits, final texts and startup reconciliation.
 * Nothing here takes part in the turn fences, and no caller waits for it.
 */
export class StatusBoard {
    private chain: Promise<void> = Promise.resolve();
    private readonly retries = new Map<string, number>();
    /** Turns observed by this process: their own flow settles them, never the startup reconciliation. */
    private readonly owned = new Set<string>();
    /** Classification of each status left working, captured before any new turn could run. */
    private captured = new Map<string, { text: string; final: boolean } | undefined>();
    private readonly agentId: string;
    private readonly store: Pick<
        AgentStore,
        | "statusReceipt"
        | "turnStatus"
        | "workingStatuses"
        | "statusSent"
        | "reserveStatusEdit"
        | "statusEdited"
        | "statusAttempt"
        | "statusFinal"
    >;
    private readonly sink: StatusSink;

    public constructor(agentId: string, store: StatusBoard["store"], sink: StatusSink) {
        this.agentId = agentId;
        this.store = store;
        this.sink = sink;
    }

    private enqueue(work: () => Promise<void>): void {
        this.chain = this.chain.then(work).catch(() => undefined);
    }

    /** Settles once every operation queued so far has run. */
    public idle(): Promise<void> {
        return this.chain;
    }

    public begin(eventId: string, kind: "turn" | "approval"): TurnObserver {
        this.owned.add(eventId);
        return new TurnObserver(this, eventId, kind);
    }

    /**
     * At startup, after turn and child recovery and before the device starts: classify every status left working
     * from its receipt. Reconciliation applies only these classifications.
     */
    public capture(): void {
        this.captured = new Map(
            this.store.workingStatuses(this.agentId).map((row) => {
                const status = this.store.turnStatus(this.agentId, row.event_id);
                const receipt = status && this.store.statusReceipt(this.agentId, row.event_id, status.kind);
                return [row.event_id, statusFor(receipt)];
            }),
        );
    }

    private transaction(eventId: string, seq?: number): string {
        return createHash("sha256")
            .update(`status:${this.agentId}:${eventId}${seq === undefined ? "" : `:${seq}`}`)
            .digest("hex");
    }

    /**
     * Audience before encrypting and again between encrypting and the PUT, as for the answers. Nothing is encrypted
     * while a reply of the room is pending or being encrypted.
     */
    private async put(
        eventId: string,
        content: Record<string, unknown>,
        seq?: number,
        attempting?: () => void,
    ): Promise<string | undefined> {
        if (this.sink.busy()) throw new StatusDeferred();
        if (!(await this.sink.audience())) throw new Error("private_audience_changed");
        if (this.sink.busy()) throw new StatusDeferred();
        const encrypted = await this.sink.encrypt(content);
        if (!(await this.sink.audience())) throw new Error("private_audience_changed");
        attempting?.();
        return this.sink.send(this.transaction(eventId, seq), encrypted);
    }

    /**
     * Edit the status to `text`: nothing when the homeserver already has it, at most once per 10 s, and with the
     * transaction of a pending edit of the same text when retrying.
     */
    private async edit(eventId: string, statusEvent: string, text: string): Promise<void> {
        const row = this.store.turnStatus(this.agentId, eventId);
        if (!row) throw new Error("status_unknown");
        if (row.sent_text === text) return;
        // With a receipt pending, the last attempt may have been applied: a different text waits the interval from
        // it. Retrying the same pending text reuses its transaction, so it never adds an edit.
        const last = Math.max(
            row.edited_at ?? -Infinity,
            row.pending_seq !== null && row.pending_text !== text ? (row.attempted_at ?? -Infinity) : -Infinity,
        );
        const wait = last + statusInterval - Date.now();
        if (wait > 0) throw new StatusDeferred(wait);
        const seq = this.store.reserveStatusEdit(this.agentId, eventId, text);
        await this.put(
            eventId,
            {
                "msgtype": "m.notice",
                "body": `* ${text}`,
                "m.mentions": {},
                "m.new_content": { "msgtype": "m.notice", "body": text, "m.mentions": {} },
                "m.relates_to": { rel_type: "m.replace", event_id: statusEvent },
            },
            seq,
            () => this.store.statusAttempt(this.agentId, eventId, seq, Date.now()),
        );
        this.store.statusEdited(this.agentId, eventId, seq, text, Date.now());
    }

    /** Send the first status or edit it with the current text, unless unchanged or a send already failed. */
    public publish(turn: TurnObserver): void {
        this.enqueue(async () => {
            if (turn.failed) return;
            const text = turn.text();
            if (text === turn.lastText) return;
            try {
                if (!turn.statusEvent) {
                    const event = await this.put(turn.eventId, {
                        "msgtype": "m.notice",
                        "body": text,
                        "m.mentions": {},
                        "m.relates_to": { "m.in_reply_to": { event_id: turn.eventId } },
                    });
                    if (typeof event !== "string") throw new Error("status_event_unknown");
                    // Recorded after the PUT: a crash in between leaves the status as it is.
                    this.store.statusSent(this.agentId, turn.eventId, turn.kind, event, text, Date.now());
                    turn.statusEvent = event;
                } else await this.edit(turn.eventId, turn.statusEvent, text);
                turn.lastText = text;
            } catch (error) {
                // A deferred edit is tried again by the next tick; any other failure stops the status.
                if (!(error instanceof StatusDeferred)) turn.failed = true;
            }
        });
    }

    /**
     * Edit a recorded status from the durable receipt of its turn. The final state is written only after the edit
     * that shows a receipt that cannot change any more.
     */
    public settle(eventId: string, turn?: TurnObserver): void {
        this.enqueue(() => this.settleOrDefer(eventId, turn));
    }

    /** A final text deferred by a pending reply is tried again later, for a bounded time. */
    private async settleOrDefer(
        eventId: string,
        turn?: TurnObserver,
        expected?: { text: string; final: boolean },
    ): Promise<void> {
        try {
            await this.settleNow(eventId, turn, expected);
            this.retries.delete(eventId);
        } catch (error) {
            if (!(error instanceof StatusDeferred)) throw error;
            const attempts = (this.retries.get(eventId) ?? 0) + 1;
            if (attempts > settleAttempts) {
                this.retries.delete(eventId);
                return;
            }
            this.retries.set(eventId, attempts);
            setTimeout(() => this.enqueue(() => this.settleOrDefer(eventId, turn, expected)), error.delay).unref?.();
        }
    }

    /**
     * With `expected` (the startup reconciliation), the receipt is read again and must still give the captured text;
     * a turn this process observes is left to its own flow.
     */
    private async settleNow(
        eventId: string,
        turn?: TurnObserver,
        expected?: { text: string; final: boolean },
    ): Promise<void> {
        if (turn?.failed) return;
        if (!turn && this.owned.has(eventId)) return;
        const row = this.store.turnStatus(this.agentId, eventId);
        if (!row || row.state !== "working") return;
        const next = statusFor(this.store.statusReceipt(this.agentId, eventId, row.kind), turn?.stats());
        if (expected && (next?.text !== expected.text || next.final !== expected.final)) return;
        if (!next || next.text === turn?.lastText) {
            if (next?.final) this.store.statusFinal(this.agentId, eventId);
            return;
        }
        await this.edit(eventId, row.status_event_id, next.text);
        if (turn) turn.lastText = next.text;
        if (next.final) this.store.statusFinal(this.agentId, eventId);
    }

    /** After the device starts: apply each captured classification that still holds, each on its own. */
    public reconcile(): void {
        const captured = this.captured;
        this.captured = new Map();
        this.enqueue(async () => {
            for (const [eventId, expected] of captured)
                if (expected) await this.settleOrDefer(eventId, undefined, expected).catch(() => undefined);
        });
    }
}

/** The bot's typing request with a transport deadline; `AgentMatrixClient.typing` aborts the HTTP request. */
type TypingTransport = (
    roomId: string,
    typing: boolean,
    timeout: number | undefined,
    deadline: number,
) => Promise<unknown>;

/**
 * A typing queue for one room. Each request has a deadline in the transport: a request still pending then is
 * aborted, its outcome is uncertain, and the queue clears the state before the next positive signal. A client
 * without that request sends nothing.
 */
export function matrixTyping(bot: object, roomId: string): TypingQueue {
    const typing = (bot as { typing?: TypingTransport }).typing?.bind(bot);
    return new TypingQueue(async (value, deadline) => {
        if (!typing) return;
        await typing(roomId, value, value ? typingTimeout : undefined, deadline);
    });
}
