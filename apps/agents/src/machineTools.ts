/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";
import type { MachineArtifact } from "./MachineArtifact.ts";
import { commandLimit, timeoutMax, type CommandArgs, type MachineCommands } from "./machineCommands.ts";

/** `run_command` for an agent whose switch is on, bound to the DM turn the service is executing. */
export interface CommandBinding {
    commands: MachineCommands;
    /** The Matrix event of the DM turn running now, if any. */
    event: () => string | undefined;
    /** An uncertain command blocked this turn: no machine tool runs again in it. */
    blocked: (eventId: string) => boolean;
}

/** Expose bounded files and lifecycle only for the current agent's machine. */
export function createMachineTools(
    machine: FirecrackerMachine,
    record: (callId: string, file: MachineArtifact) => void,
    invoked?: (task: number, callId: string, tool: string) => void,
    command?: CommandBinding,
): ReturnType<typeof defineExtension> {
    const path = { type: "string", minLength: 1, maxLength: 240 };
    const refuseBlocked = (): void => {
        const event = command?.event();
        if (event && command?.blocked(event)) throw new Error("turn_blocked");
    };
    const tools = ["write", "read"].map((op) =>
        defineTool({
            name: `${op}_file`,
            description:
                `${op === "write" ? "Create or replace" : "Read"} a UTF-8 file in your own Firecracker workspace. ` +
                "Use a relative path. A real encrypted file attachment is delivered to this DM automatically.",
            parameters: {
                type: "object",
                properties: { path, ...(op === "write" ? { content: { type: "string", maxLength: 65_536 } } : {}) },
                required: op === "write" ? ["path", "content"] : ["path"],
                additionalProperties: false,
            },
            replay: "unsafe",
            executionMode: "sequential",
            execute: async (raw: unknown, api) => {
                // The Harness validates the JSON Schema before execution; the guest checks paths and byte limits too.
                invoked?.(api.taskId, api.callId, `${op}_file`);
                refuseBlocked();
                const args = raw as { path: string; content?: string };
                const file = await machine.file(op as "write" | "read", api.callId, args.path, args.content);
                record(api.callId, file);
                return { output: [{ type: "text", text: JSON.stringify(file) }] };
            },
        }),
    );
    const restart = defineTool({
        name: "restart_machine",
        description:
            "Stop and start your own microVM using its same persistent workspace disk. Use only when the user requests a restart. Returns a new boot ID.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        replay: "unsafe",
        executionMode: "sequential",
        execute: async (_args, api) => {
            invoked?.(api.taskId, api.callId, "restart_machine");
            refuseBlocked();
            return { output: [{ type: "text", text: JSON.stringify(await machine.request("restart", api.callId)) }] };
        },
    });
    const run = command
        ? [
              defineTool({
                  name: "run_command",
                  description:
                      "Run one shell command inside your own microVM, as an unprivileged user in /workspace. The VM has no " +
                      "network and no credentials. At most one command runs at a time. Output above 16 KiB per stream is " +
                      "suppressed and known credential formats are redacted. Outcomes: completed (with exit_code), " +
                      "timed_out, not_started (it did not run), execution_uncertain (it may have run; the turn stops and " +
                      "the command must not be repeated) and turn_blocked (an earlier command of this turn was uncertain).",
                  parameters: {
                      type: "object",
                      properties: {
                          command: { type: "string", minLength: 1, maxLength: commandLimit },
                          timeout_s: { type: "integer", minimum: 1, maximum: timeoutMax, default: 30 },
                          workdir: { type: "string", minLength: 1, maxLength: 240, default: "." },
                      },
                      required: ["command"],
                      additionalProperties: false,
                  },
                  // Never replayed by Pi: the durable call ID below makes a repeated call return the recorded state.
                  replay: "unsafe",
                  executionMode: "sequential",
                  execute: async (raw: unknown, api) => {
                      invoked?.(api.taskId, api.callId, "run_command");
                      const event = command.event();
                      if (!event) throw new Error("run_command_outside_dm");
                      const result = await command.commands.run(event, api.callId, raw as CommandArgs);
                      return { output: [{ type: "text", text: JSON.stringify(result) }] };
                  },
              }),
          ]
        : [];
    return defineExtension({ name: "firecracker-workspace", tools: [...tools, restart, ...run] });
}
