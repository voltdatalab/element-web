/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { presentStream } from "./commandOutput.ts";
import type { WorkerRunState } from "./FirecrackerMachine.ts";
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
    cancel(callId: string): Promise<WorkerRunState>;
    runStatus(callId: string): Promise<WorkerRunState>;
    release(callId: string): Promise<{ release?: unknown }>;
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
                return await this.reconcile(row);
            }
            const settled = this.settle(row, response);
            return settled ?? (await this.reconcile(row));
        } finally {
            this.active.delete(callId);
        }
    }

    /** At startup and every few minutes: open reservations, then pending releases. */
    public async recover(): Promise<void> {
        for (const row of this.store.openCommands(this.agentId)) {
            if (this.active.has(row.call_id)) continue;
            this.active.add(row.call_id);
            try {
                await this.reconcile(row);
            } finally {
                this.active.delete(row.call_id);
            }
        }
        for (const row of this.store.pendingReleases(this.agentId)) await this.release(row.call_id);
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
        this.store.commandRecorded(row.call_id, result.outcome, meta);
        // Recorded first: only now may the guest prune its receipt.
        this.machine.ack([row.call_id]).catch(() => undefined);
        const unavailable = response.output_unavailable === true || response.output_pruned === true;
        return this.outcome(row.call_id, row.deadline - row.created, {
            outcome: result.outcome,
            ...meta,
            stdout: unavailable ? "[saída indisponível]" : presentStream(response.stdout, result.stdout_meta),
            stderr: unavailable ? "[saída indisponível]" : presentStream(response.stderr, result.stderr_meta),
        });
    }

    private async reconcile(row: MachineCommand): Promise<CommandOutcome> {
        let state = await this.machine.cancel(row.call_id).catch(() => undefined);
        if (state?.state === "not_started") return this.settle(row, state)!;
        state = await this.machine.runStatus(row.call_id).catch(() => undefined);
        // Still running in a live worker: wait for its result while the deadline lasts.
        while (state?.state === "in_progress" && this.now() < row.deadline) {
            await this.pause(1000);
            state = await this.machine.runStatus(row.call_id).catch(() => undefined);
        }
        const settled = this.settle(row, state);
        if (settled) return settled;
        this.store.commandUncertain(row.call_id, blockedTurnAnswer, !this.executing(row.event_id));
        await this.release(row.call_id);
        return this.outcome(row.call_id, row.deadline - row.created, { outcome: "execution_uncertain" });
    }

    private async release(callId: string): Promise<void> {
        try {
            const released = await this.machine.release(callId);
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
