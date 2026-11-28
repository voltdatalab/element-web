/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { DatabaseSync } from "node:sqlite";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { lock } from "proper-lockfile";

/** Inspect storage from the pinned Pi Durable SQLite schema, never opening a scheduler. */
async function checkPi(file: string): Promise<void> {
    const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
    });
    if (!stat) return;
    if (!stat.isFile()) throw new Error("unsafe_pi_path");
    const pi = new DatabaseSync(file, { readOnly: true });
    try {
        if (
            pi.prepare("SELECT 1 FROM tasks WHERE status <> 'terminal' LIMIT 1").get() ||
            pi.prepare("SELECT 1 FROM submissions WHERE status NOT IN ('done','unanswered') LIMIT 1").get()
        )
            throw new Error("pi_execution_quarantined");
    } finally {
        pi.close();
    }
}

/** Reverse only a drained migration. An interrupted downgrade leaves the old startup gate installed. */
export async function downgradeTurns(folder: string): Promise<void> {
    const release = await lock(folder, {
        realpath: true,
        lockfilePath: path.join(folder, "writer.lock"),
        retries: 0,
        stale: 10_000,
    });
    try {
        const file = path.join(folder, "agents.sqlite");
        if (!(await lstat(file)).isFile()) throw new Error("invalid_store");
        const db = new DatabaseSync(file);
        try {
            db.exec("BEGIN IMMEDIATE");
            if (db.prepare("SELECT 1 FROM turn_recovery_counts LIMIT 1").get()) throw new Error("turns_not_drained");
            for (const { id } of db.prepare("SELECT id FROM agents").all()) {
                if (typeof id !== "string" || !/^[a-z0-9-]+$/i.test(id)) throw new Error("invalid_agent_directory");
                const agent = path.join(folder, id);
                await checkPi(path.join(agent, "pi.sqlite"));
                const rooms = path.join(agent, "rooms");
                const children = await readdir(rooms, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== "ENOENT") throw error;
                    return [];
                });
                for (const room of children) {
                    if (!room.isDirectory()) throw new Error("invalid_room_directory");
                    for (const revision of await readdir(path.join(rooms, room.name), { withFileTypes: true })) {
                        if (!revision.isDirectory()) throw new Error("invalid_revision_directory");
                        await checkPi(path.join(rooms, room.name, revision.name, "pi.sqlite"));
                    }
                }
            }
            db.exec(`DROP TABLE provisioned_machines; DROP VIEW turn_recovery_counts; DROP TRIGGER require_turn_recovery_writer;
                ALTER TABLE artifacts DROP COLUMN event_id; COMMIT`);
        } finally {
            db.close();
        }
    } finally {
        await release();
    }
}

/** Read counts only, without initializing, migrating or replaying either store. */
export function recoveryCounts(folder: string): { scope: string; classification: string; total: number }[] {
    const db = new DatabaseSync(path.join(folder, "agents.sqlite"), { readOnly: true });
    try {
        return db
            .prepare("SELECT scope,classification,total FROM turn_recovery_counts ORDER BY scope,classification")
            .all() as { scope: string; classification: string; total: number }[];
    } finally {
        db.close();
    }
}

async function main(): Promise<void> {
    try {
        const [command, folder, ...extra] = process.argv.slice(2);
        if (!folder || extra.length) throw new Error("invalid_arguments");
        if (command === "status") console.log(JSON.stringify(recoveryCounts(folder)));
        else if (command === "downgrade") await downgradeTurns(folder);
        else throw new Error("invalid_command");
    } catch {
        console.error("Turn recovery operation refused");
        process.exitCode = 1;
    }
}
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) void main();
