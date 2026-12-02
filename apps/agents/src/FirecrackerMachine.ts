/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createConnection } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import type { MachineArtifact } from "./MachineArtifact.ts";

/** Reconciliation time at the end of a command's deadline. */
export const reconcileMs = 20_000;

/** What the worker says about one command; output only comes with a result recorded in this answer. */
export interface WorkerRunState {
    state?: unknown;
    result?: {
        outcome?: unknown;
        exit_code?: unknown;
        reason?: unknown;
        run_ms?: unknown;
        boot_ms?: unknown;
        wait_ms?: unknown;
        stdout_meta?: { bytes?: unknown; truncated?: unknown };
        stderr_meta?: { bytes?: unknown; truncated?: unknown };
    } | null;
    stdout?: unknown;
    stderr?: unknown;
    output_unavailable?: unknown;
    output_pruned?: unknown;
}

/** Client bound by the trusted product service to exactly one registered agent. */
export class FirecrackerMachine {
    private readonly socket: string;
    private readonly agentId: string;

    public constructor(socket: string, agentId: string) {
        this.socket = socket;
        this.agentId = agentId;
    }

    public request(
        op: "ensure" | "restart" | "read" | "write" | "run" | "cancel" | "run_status" | "release" | "ack",
        requestId: string,
        args: object = {},
        timeoutMs = 60_000,
    ): Promise<unknown> {
        return new Promise((resolve, reject) => {
            const connection = createConnection(this.socket);
            const chunks: Buffer[] = [];
            let size = 0;
            let done = false;
            const fail = (code?: unknown): void => {
                if (done) return;
                done = true;
                connection.destroy();
                // A known worker code (vm_quarantined, vm_maintenance…) or the generic failure; never a message.
                reject(
                    new Error(
                        typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? code : "machine_operation_failed",
                    ),
                );
            };
            const timer = setTimeout(() => fail(), Math.max(1, timeoutMs));
            connection.once("close", () => clearTimeout(timer));
            connection.once("error", () => fail());
            connection.once("end", () => {
                if (!done) fail();
            });
            connection.once("connect", () => {
                connection.write(JSON.stringify({ ...args, op, requestId, agentId: this.agentId }) + "\n");
            });
            connection.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size > 512_000) return fail();
                chunks.push(chunk);
                if (!chunk.includes(10)) return;
                try {
                    const response = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                        ok?: boolean;
                        result?: unknown;
                        code?: unknown;
                    };
                    if (!response.ok) return fail(response.code);
                    done = true;
                    connection.destroy();
                    resolve(response.result);
                } catch {
                    fail();
                }
            });
        });
    }

    /**
     * The first RPC of a command: the worker and the guest get until `deadline − 20 s`; the last 20 s belong to
     * cancel, run_status and release.
     */
    public run(
        callId: string,
        eventId: string,
        args: { command: string; timeoutS: number; workdir: string },
        deadline: number,
    ): Promise<WorkerRunState> {
        return this.request(
            "run",
            callId,
            { ...args, eventId, deadlineMs: deadline },
            deadline - reconcileMs - Date.now(),
        ) as Promise<WorkerRunState>;
    }

    /** Reconciliation calls take the caller's remaining window, never a fresh one of their own. */
    public cancel(callId: string, timeoutMs: number): Promise<WorkerRunState> {
        return this.request("cancel", callId, {}, timeoutMs) as Promise<WorkerRunState>;
    }

    public runStatus(callId: string, timeoutMs: number): Promise<WorkerRunState> {
        return this.request("run_status", callId, {}, timeoutMs) as Promise<WorkerRunState>;
    }

    public release(callId: string, timeoutMs: number): Promise<{ release?: unknown }> {
        return this.request("release", callId, {}, timeoutMs) as Promise<{ release?: unknown }>;
    }

    public ack(callIds: string[]): Promise<unknown> {
        return this.request("ack", randomUUID(), { callIds }, 10_000);
    }

    public ensure(): Promise<unknown> {
        return this.request("ensure", randomUUID());
    }

    public async file(
        op: "read" | "write",
        requestId: string,
        path: string,
        content?: string,
    ): Promise<MachineArtifact> {
        const file = (await this.request(op, requestId, {
            path,
            ...(op === "write" ? { content } : {}),
        })) as MachineArtifact;
        if (
            !file ||
            file.path !== path ||
            typeof file.content !== "string" ||
            Buffer.byteLength(file.content) > 65_536 ||
            createHash("sha256").update(file.content).digest("hex") !== file.sha256
        )
            throw new Error("machine_artifact_invalid");
        return { path: file.path, content: file.content, sha256: file.sha256 };
    }
}
