/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { presentStream } from "./commandOutput.ts";
import { reconcileMs, type WorkerRunState } from "./FirecrackerMachine.ts";
import type { AgentStore, MachineCommand } from "./store.ts";

/** Final answer of a turn that a command left uncertain; it never suggests sending the request again. */
export const blockedTurnAnswer =
    "O turno parou depois de um comando com resultado incerto. Ele não será repetido. Confira o workspace antes de pedir de novo.";

/**
 * Agents whose `run_command` switch is on: `ELEMENT_AGENTS_RUN_COMMAND`, a comma-separated list of agent UUIDs.
 * Off for every agent when absent; anything that is not a UUID is refused at startup.
 */
export function runCommandAgents(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
    const ids = (env.ELEMENT_AGENTS_RUN_COMMAND ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
    for (const id of ids)
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))
            throw new Error("run_command_agents_invalid");
    return new Set(ids);
}

/** A release stops the VM: SIGTERM, SIGKILL and the cgroup wait fit in 45 s. */
export const releaseMs = 45_000;

/** The deadline leaves 60 s around the command's own timeout: the first RPC, then 20 s of reconciliation. */
export const deadlineSlackMs = 60_000;
export const commandLimit = 4096;
export const timeoutMax = 120;

/** The worker calls one command makes; `FirecrackerMachine` in production. */
export interface CommandMachine {
    run(
        callId: string,
        eventId: string,
        args: { command: string; timeoutS: number; workdir: string },
        deadline: number,
    ): Promise<WorkerRunState>;
    cancel(callId: string, timeoutMs: number): Promise<WorkerRunState>;
    runStatus(callId: string, timeoutMs: number): Promise<WorkerRunState>;
    release(callId: string, timeoutMs: number): Promise<{ release?: unknown }>;
    ack(callIds: string[]): Promise<unknown>;
}

export interface CommandArgs {
    command: string;
    timeout_s?: number;
    workdir?: string;
}

/** What Pi sees of one command. */
export interface CommandOutcome {
    outcome: "completed" | "timed_out" | "not_started" | "execution_uncertain" | "turn_blocked";
    exit_code?: number;
    reason?: string;
    stdout: string;
    stderr: string;
    deadline_ms: number;
    wait_ms: number;
    boot_ms: number;
    run_ms: number;
    receipt: string;
}

/** Durable call ID of one Pi tool call: the agent, the Matrix event and Pi's own call ID. */
export function commandCallId(agentId: string, eventId: string, piCallId: string): string {
    return createHash("sha256").update(`run_command\u0000${agentId}\u0000${eventId}\u0000${piCallId}`).digest("hex");
}

function number(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Runs `run_command` for one agent: reservation before the worker, the first RPC up to `deadline − 20 s`, and on any
 * doubt cancel → run_status → uncertainty with the turn blocked and the VM released. `not_started` only with proof.
 */
export class MachineCommands {
    private readonly active = new Set<string>();
    private readonly store: AgentStore;
    private readonly agentId: string;
    private readonly machine: CommandMachine;
    private readonly executing: (eventId: string) => boolean;
    private readonly now: () => number;
    private readonly pause: (ms: number) => Promise<unknown>;

    /**
     * @param executing - whether the event's turn is running in this process right now; its drain then writes the
     * final answer, otherwise the uncertainty transaction does.
     */
    public constructor(
        store: AgentStore,
        agentId: string,
        machine: CommandMachine,
        executing: (eventId: string) => boolean,
        now: () => number = Date.now,
        pause: (ms: number) => Promise<unknown> = (ms) => delay(ms),
    ) {
        this.store = store;
        this.agentId = agentId;
        this.machine = machine;
        this.executing = executing;
        this.now = now;
        this.pause = pause;
    }

    public async run(eventId: string, piCallId: string, args: CommandArgs): Promise<CommandOutcome> {
        const timeoutS = args.timeout_s ?? 30;
        const workdir = args.workdir ?? ".";
        const callId = commandCallId(this.agentId, eventId, piCallId);
        const window = timeoutS * 1000 + deadlineSlackMs;
        const deadline = this.now() + window;
        if (
            typeof args.command !== "string" ||
            !args.command ||
            Buffer.byteLength(args.command) > commandLimit ||
            !Number.isInteger(timeoutS) ||
            timeoutS < 1 ||
            timeoutS > timeoutMax ||
            typeof workdir !== "string"
        )
            return this.outcome(callId, window, { outcome: "not_started", reason: "invalid_request" });
        const reservation = this.store.reserveCommand(
            this.agentId,
            eventId,
            piCallId,
            callId,
            deadline,
            deadline - window,
        );
        if (reservation.kind === "blocked") return this.outcome(callId, window, { outcome: "turn_blocked" });
        if (reservation.kind === "outside_dm")
            return this.outcome(callId, window, { outcome: "not_started", reason: "outside_dm" });
        if (reservation.kind === "existing") return this.stored(reservation.row);
        const row = this.store.command(callId)!;
        this.active.add(callId);
        try {
            let response: WorkerRunState | undefined;
            try {
                response = await this.machine.run(
                    callId,
                    eventId,
                    { command: args.command, timeoutS, workdir },
                    deadline,
                );
            } catch {
                return await this.reconcile(row, row.deadline);
            }
            const settled = this.settle(row, response);
            return settled ?? (await this.reconcile(row, row.deadline));
        } finally {
            this.active.delete(callId);
        }
    }

    /**
     * At startup and every few minutes, whether or not the tool is on: open reservations (with their own window once
     * the command's has passed), pending releases, then acknowledgements the worker has not confirmed.
     */
    public async recover(): Promise<void> {
        for (const row of this.store.openCommands(this.agentId)) {
            if (this.active.has(row.call_id)) continue;
            this.active.add(row.call_id);
            try {
                await this.reconcile(row, Math.max(row.deadline, this.now() + reconcileMs));
            } finally {
                this.active.delete(row.call_id);
            }
        }
        for (const row of this.store.pendingReleases(this.agentId)) await this.release(row.call_id, releaseMs);
        const acks = this.store.pendingAcks(this.agentId);
        if (acks.length) await this.acknowledge(acks);
    }

    /** The worker may let the guest prune these receipts; confirmed only when it answers. */
    private async acknowledge(callIds: string[]): Promise<void> {
        try {
            await this.machine.ack(callIds);
            this.store.ackDone(callIds);
        } catch {
            // Still pending in machine_commands: sent again by the next recovery.
        }
    }

    /** A conclusive worker answer is recorded; anything else returns undefined for reconciliation. */
    private settle(row: MachineCommand, response: WorkerRunState | undefined): CommandOutcome | undefined {
        const result = response?.result;
        if (response?.state === "not_started") {
            const reason = typeof result?.reason === "string" ? result.reason : "not_started";
            this.store.commandRecorded(row.call_id, "not_started", { reason });
            return this.outcome(row.call_id, row.deadline - row.created, { outcome: "not_started", reason });
        }
        if (response?.state !== "recorded" || (result?.outcome !== "completed" && result?.outcome !== "timed_out"))
            return undefined;
        const meta = {
            exit_code: typeof result.exit_code === "number" ? result.exit_code : undefined,
            run_ms: number(result.run_ms),
            boot_ms: number(result.boot_ms),
            wait_ms: number(result.wait_ms),
        };
        // Recorded with its pending acknowledgement: only then may the guest prune its receipt.
        this.store.commandRecorded(row.call_id, result.outcome, meta);
        void this.acknowledge([row.call_id]);
        const unavailable = response.output_unavailable === true || response.output_pruned === true;
        return this.outcome(row.call_id, row.deadline - row.created, {
            outcome: result.outcome,
            ...meta,
            stdout: unavailable ? "[saída indisponível]" : presentStream(response.stdout, result.stdout_meta),
            stderr: unavailable ? "[saída indisponível]" : presentStream(response.stderr, result.stderr_meta),
        });
    }

    /**
     * cancel → run_status → uncertainty, every call bounded by the same absolute `end`. When the window is over, the
     * block and the pending release are persisted and the answer returns; the release goes on in the recovery.
     */
    private async reconcile(row: MachineCommand, end: number): Promise<CommandOutcome> {
        const left = (): number => end - this.now();
        let state: WorkerRunState | undefined;
        if (left() > 0) state = await this.machine.cancel(row.call_id, left()).catch(() => undefined);
        if (state?.state === "not_started") return this.settle(row, state)!;
        state = left() > 0 ? await this.machine.runStatus(row.call_id, left()).catch(() => undefined) : undefined;
        // Still running in a live worker: wait for its result while the window lasts.
        while (state?.state === "in_progress" && left() > 0) {
            await this.pause(Math.min(1000, left()));
            state = left() > 0 ? await this.machine.runStatus(row.call_id, left()).catch(() => undefined) : undefined;
        }
        const settled = this.settle(row, state);
        if (settled) return settled;
        this.store.commandUncertain(row.call_id, blockedTurnAnswer, !this.executing(row.event_id));
        if (left() > 0) await this.release(row.call_id, left());
        return this.outcome(row.call_id, row.deadline - row.created, { outcome: "execution_uncertain" });
    }

    private async release(callId: string, timeoutMs: number): Promise<void> {
        try {
            const released = await this.machine.release(callId, timeoutMs);
            if (released?.release === "released") this.store.releaseDone(callId);
        } catch {
            // Still pending: retried at the next startup and by the periodic recovery.
        }
    }

    /** A call ID already reserved: its metadata, never output, and never a second run. */
    private stored(row: MachineCommand): CommandOutcome {
        const meta = row.result_json ? (JSON.parse(row.result_json) as Record<string, unknown>) : {};
        const outcome = row.state === "reserved" || row.state === "uncertain" ? "execution_uncertain" : row.state;
        return this.outcome(row.call_id, row.deadline - row.created, {
            outcome,
            exit_code: typeof meta.exit_code === "number" ? meta.exit_code : undefined,
            reason: typeof meta.reason === "string" ? meta.reason : undefined,
            stdout: "[saída indisponível]",
            stderr: "[saída indisponível]",
        });
    }

    /** `deadline_ms` is the command's whole window: its timeout plus the 60 s of dispatch and reconciliation. */
    private outcome(
        callId: string,
        deadline: number,
        fields: Partial<CommandOutcome> & Pick<CommandOutcome, "outcome">,
    ): CommandOutcome {
        const outcome: CommandOutcome = {
            stdout: "",
            stderr: "",
            deadline_ms: deadline,
            wait_ms: 0,
            boot_ms: 0,
            run_ms: 0,
            receipt: callId,
            ...fields,
        };
        if (outcome.exit_code === undefined) delete outcome.exit_code;
        if (outcome.reason === undefined) delete outcome.reason;
        return outcome;
    }
}
