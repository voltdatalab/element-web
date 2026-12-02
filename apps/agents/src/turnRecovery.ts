/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { DatabaseSync } from "node:sqlite";
import { lstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pulseInterval, turnSample } from "./TurnActivity.ts";
import { childConversationFileName, conversationFileNames, finalPiAnswer, recordedConversationFile } from "./pi.ts";
import { roomRevisionFolder, roomTurnPrompt } from "./roomTurnFiles.ts";
import { matrixFileDefaults, readMatrixFile, writeMatrixFile } from "./syncCursor.ts";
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

/** A Pi file that recorded a factory root baseline (the parent was configured for the factory in it). */
function hasFactoryRoot(file: string): boolean {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    const pi = new DatabaseSync(file, { readOnly: true });
    try {
        return !!pi.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_root_baselines'").get();
    } finally {
        pi.close();
    }
}

/** Restore the pre-activation root configuration without rewriting the transcript. */
function projectParent(file: string): void {
    const pi = new DatabaseSync(file);
    try {
        pi.exec("BEGIN IMMEDIATE");
        const roots = pi
            .prepare(
                `SELECT r.* FROM document_revisions r JOIN documents d ON d.id=r.document_id WHERE d.kind='"pi.agent"' AND d.owner_id=1 AND d.scope_kind='conversation' AND d.retired_at IS NULL ORDER BY r.seq DESC`,
            )
            .all();
        if (new Set(roots.map((r) => r.document_id)).size !== 1) throw new Error("factory_root_unknown");
        const current = roots[0];
        if (!current || current.kind !== "base" || current.version !== 1 || typeof current.content !== "string")
            throw new Error("factory_root_unknown");
        if (pi.prepare("SELECT 1 FROM sqlite_master WHERE name='factory_instruction_pairs'").get())
            throw new Error("factory_origin_unknown");
        if (pi.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_root_baselines'").get()) {
            const rows = pi
                .prepare("SELECT * FROM factory_root_baselines WHERE id NOT IN (SELECT id FROM factory_root_restored)")
                .all();
            if (rows.length > 1) throw new Error("factory_root_unknown");
            const prior = rows[0];
            if (prior) {
                if (prior.document_id !== current.document_id || typeof prior.content !== "string")
                    throw new Error("factory_root_unknown");
                pi.exec(
                    "CREATE TABLE IF NOT EXISTS factory_projected_configs (document_id INTEGER, seq INTEGER, content TEXT, PRIMARY KEY(document_id,seq,content))",
                );
                pi.prepare("INSERT OR IGNORE INTO factory_projected_configs VALUES (?,?,?)").run(
                    current.document_id,
                    current.seq,
                    current.content,
                );
                pi.prepare("UPDATE document_revisions SET content=? WHERE document_id=? AND seq=?").run(
                    prior.content,
                    current.document_id,
                    current.seq,
                );
                pi.prepare("INSERT INTO factory_root_restored VALUES (?)").run(prior.id);
            }
        }
        pi.exec("COMMIT");
    } finally {
        pi.close();
    }
}

/** Reverse only a drained migration. An interrupted downgrade leaves the old startup gate installed. */
export async function downgradeTurns(folder: string, factoryOnly = false): Promise<void> {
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
            const factorySchema = !!db
                .prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='factory_recovery_counts'")
                .get();
            if (
                !factorySchema &&
                db
                    .prepare(
                        "SELECT 1 FROM sqlite_master WHERE name IN ('delegations','factory_parents','child_work','require_factory_writer','owner_notices')",
                    )
                    .get()
            )
                throw new Error("factory_schema_unknown");
            if (factorySchema && db.prepare("SELECT 1 FROM factory_recovery_counts LIMIT 1").get())
                throw new Error("factory_not_drained");
            if (
                factorySchema &&
                db
                    .prepare(
                        "SELECT 1 FROM factory_ignored_dm i WHERE NOT EXISTS(SELECT 1 FROM factory_dm_class c WHERE c.agent_id=i.agent_id AND c.event_id=i.event_id) LIMIT 1",
                    )
                    .get()
            )
                throw new Error("factory_dm_unresolved");
            const parents: string[] = [];
            // Each delegation ran under the provider family of the parent turn that reserved it.
            const recorded = !!db
                .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='turn_pi_files'")
                .get();
            const parentFile = recorded
                ? "coalesce((SELECT file FROM turn_pi_files p WHERE p.agent_id=d.agent_id AND p.event_id=d.request_event_id),'pi.sqlite')"
                : "'pi.sqlite'";
            for (const { id } of db.prepare("SELECT id FROM agents").all()) {
                if (typeof id !== "string" || !/^[a-z0-9-]+$/i.test(id)) throw new Error("invalid_agent_directory");
                const agent = path.join(folder, id);
                const folderStat = await lstat(agent).catch((e: NodeJS.ErrnoException) => {
                    if (e.code !== "ENOENT") throw e;
                });
                if (folderStat && !folderStat.isDirectory()) throw new Error("invalid_agent_directory");
                if (factorySchema)
                    for (const { file } of db
                        .prepare(`SELECT DISTINCT ${parentFile} AS file FROM delegations d WHERE d.agent_id=?`)
                        .all(id))
                        if (!(await lstat(recordedConversationFile(agent, String(file)))).isFile())
                            throw new Error("invalid_parent_path");
                // Every provider's file must be idle: a turn may have run in either one.
                for (const name of conversationFileNames) await checkPi(path.join(agent, name));
                if (
                    factorySchema &&
                    folderStat &&
                    db
                        .prepare(
                            "SELECT 1 FROM factory_parents WHERE agent=? AND agent NOT IN (SELECT agent FROM factory_released)",
                        )
                        .get(id) &&
                    (await lstat(path.join(agent, "pi.sqlite")).catch((e: NodeJS.ErrnoException) => {
                        if (e.code !== "ENOENT") throw e;
                    }))
                )
                    parents.push(path.join(agent, "pi.sqlite"));
                // An Anthropic parent was configured for the factory in its own file: restore that root too.
                const anthropicParent = path.join(agent, "pi-anthropic.sqlite");
                if (
                    factorySchema &&
                    folderStat &&
                    db
                        .prepare(
                            "SELECT 1 FROM factory_parents WHERE agent=? AND agent NOT IN (SELECT agent FROM factory_released)",
                        )
                        .get(id) &&
                    hasFactoryRoot(anthropicParent)
                )
                    parents.push(anthropicParent);
                const files = await readdir(agent, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
                    if (e.code !== "ENOENT") throw e;
                    return [];
                });
                if (factorySchema)
                    for (const work of db
                        .prepare(
                            `SELECT w.id,d.id AS delegation,${parentFile} AS file FROM child_work w LEFT JOIN delegations d ON d.agent_id=w.agent AND d.id=w.id WHERE w.agent=? AND w.phase='dispatch'`,
                        )
                        .all(id)) {
                        // A dispatch without its delegation has no provable provider or file: never drain past it.
                        if (work.delegation === null) throw new Error("orphan_child_work");
                        const name = childConversationFileName(String(work.id), String(work.file));
                        if (!files.some((f) => f.name === name && f.isFile())) throw new Error("missing_child_file");
                    }
                for (const child of files.filter((f) => f.name.startsWith("child-"))) {
                    if (!/^child-[a-f0-9]{8}(?:-anthropic)?\.sqlite(?:-wal|-shm)?$/.test(child.name) || !child.isFile())
                        throw new Error("invalid_child_path");
                    const base = child.name.replace(/-(wal|shm)$/u, "");
                    if (!files.some((f) => f.name === base && f.isFile())) throw new Error("invalid_child_path");
                    await checkPi(path.join(agent, base));
                }
                const rooms = path.join(agent, "rooms");
                const children = await readdir(rooms, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== "ENOENT") throw error;
                    return [];
                });
                for (const room of children) {
                    if (!room.isDirectory()) throw new Error("invalid_room_directory");
                    for (const revision of await readdir(path.join(rooms, room.name), { withFileTypes: true })) {
                        if (!revision.isDirectory()) throw new Error("invalid_revision_directory");
                        for (const name of conversationFileNames)
                            await checkPi(path.join(rooms, room.name, revision.name, name));
                    }
                }
            }
            if (factorySchema) {
                for (const parent of parents) projectParent(parent);
                // :5 recognizes these IDs before parsing any share/revoke/help effect. Preserve the original receipts.
                db.exec(`INSERT OR IGNORE INTO room_controls(agent_id,event_id,room_id,revision,kind,reply,delivered)
                    SELECT agent_id,event_id,'',0,'help',NULL,1 FROM delegation_commands UNION SELECT agent_id,event_id,'',0,'help',NULL,1 FROM factory_dm_class WHERE kind='command';
                    INSERT OR IGNORE INTO messages(agent_id,event_id,body,delivered) SELECT agent_id,event_id,'',1 FROM factory_dm_class WHERE kind='command';
                    INSERT OR IGNORE INTO factory_released SELECT agent FROM factory_parents;
                    DROP TRIGGER IF EXISTS require_factory_writer; DROP TRIGGER IF EXISTS require_factory_creator;`);
            }
            if (factoryOnly) {
                db.exec("COMMIT");
                return;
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

/** The service's own writer lock: these commands run only while the service is stopped. */
async function offline<T>(folder: string, work: (db: DatabaseSync) => Promise<T> | T): Promise<T> {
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
            return await work(db);
        } finally {
            db.close();
        }
    } finally {
        await release();
    }
}

/** An agent's matrix.json, inside its checked directory; never a link or other file type. */
function matrixFile(folder: string, agentId: unknown): string {
    if (typeof agentId !== "string" || !/^[a-z0-9-]+$/i.test(agentId)) throw new Error("invalid_agent_directory");
    if (!lstatSync(path.join(folder, agentId), { throwIfNoEntry: false })?.isDirectory())
        throw new Error("invalid_agent_directory");
    const file = path.join(folder, agentId, "matrix.json");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error("unsafe_matrix_json");
    return file;
}

/**
 * The files these commands write must stay readable by the service user: never run them as root (a root-owned 0600
 * matrix.json would stop an earlier binary running as `node` with EACCES).
 */
function refuseRoot(): void {
    if (process.getuid?.() === 0) throw new Error("sync_handoff_requires_service_user");
}

function savedCursors(db: DatabaseSync): { agent_id: unknown; token: unknown }[] {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matrix_sync'").get()) return [];
    return db.prepare("SELECT agent_id,token FROM matrix_sync").all() as { agent_id: unknown; token: unknown }[];
}

const handoffSchema = `CREATE TABLE IF NOT EXISTS sync_handoff (
    agent_id TEXT PRIMARY KEY, exported_token TEXT NOT NULL, export_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','done')))`;

/** The export's mark in matrix.json: an extra field the earlier binary's storage keeps when it rewrites the file. */
export const exportMark = "elementAgentsExport";

function handoffTable(db: DatabaseSync): void {
    db.exec(handoffSchema);
    // The last delegation row at the export: every later one was created by the earlier binary.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sync_handoff') WHERE name='delegation_mark'").get())
        db.exec("ALTER TABLE sync_handoff ADD COLUMN delegation_mark INTEGER NOT NULL DEFAULT 0");
}

function hasDelegations(db: DatabaseSync): boolean {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delegations'").get();
}

/**
 * Before running an earlier binary, which reads the sync cursor only from matrix.json. Refused while any delegation
 * waits for the owner: a switch must never carry a pending owner decision. For each cursor saved in agents.sqlite
 * (with the owner and room cursors of the same batch), record a pending handoff with the exported cursor, the export
 * ID and the last delegation row, and write the cursor and the export ID to matrix.json by atomic replacement, read
 * back, in one transaction: a failed write leaves no handoff. Offline, under the service's lock, never as root.
 */
export async function syncExport(folder: string): Promise<number> {
    refuseRoot();
    return offline(folder, (db) => {
        handoffTable(db);
        const exportId = randomUUID();
        db.exec("BEGIN IMMEDIATE");
        try {
            if (
                hasDelegations(db) &&
                db.prepare("SELECT 1 FROM delegations WHERE state='awaiting_owner' LIMIT 1").get()
            )
                throw new Error("sync_export_awaiting_owner");
            const mark = hasDelegations(db)
                ? Number(db.prepare("SELECT coalesce(max(rowid),0) AS n FROM delegations").get()?.n ?? 0)
                : 0;
            let written = 0;
            for (const row of savedCursors(db)) {
                if (typeof row.token !== "string") continue;
                const file = matrixFile(folder, row.agent_id);
                let data: Record<string, unknown> | undefined;
                try {
                    data = readMatrixFile(file);
                } catch {
                    // An unreadable copy is replaced whole.
                }
                db.prepare(
                    `INSERT INTO sync_handoff (agent_id,exported_token,export_id,state,delegation_mark)
                    VALUES (?,?,?,'pending',?) ON CONFLICT(agent_id) DO UPDATE SET exported_token=excluded.exported_token,
                    export_id=excluded.export_id,state='pending',delegation_mark=excluded.delegation_mark`,
                ).run(String(row.agent_id), row.token, exportId, mark);
                writeMatrixFile(file, {
                    ...matrixFileDefaults(),
                    ...data,
                    syncToken: row.token,
                    [exportMark]: exportId,
                });
                const back = readMatrixFile(file);
                if (back?.syncToken !== row.token || back[exportMark] !== exportId)
                    throw new Error("sync_export_unverified");
                written += 1;
            }
            db.exec("COMMIT");
            return written;
        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    });
}

/**
 * What an import did. `blocked`: a delegation the earlier binary left waiting for the owner; `unverified`:
 * matrix.json without this export's mark (unreadable, replaced, or from another copy). Both keep their handoff
 * pending and change nothing for that agent.
 */
export interface SyncImport {
    imported: number;
    kept: number;
    discontinuous: number;
    blocked: number;
    unverified: number;
}

/**
 * Close the pending handoffs it can prove, in one transaction, with no clock. For each pending handoff:
 * - matrix.json must carry this export's mark, or the handoff stays pending (`unverified`);
 * - a delegation created after the export and waiting for the owner keeps it pending (`blocked`): its decision may
 *   be in a batch this binary would treat as history;
 * - otherwise a cursor equal to the exported one is kept, a different one (the earlier binary advanced it) replaces
 *   the cursor in agents.sqlite, and the handoff is closed. An owner cursor that differs from the resulting cursor
 *   (the earlier binary saves it first) counts as `discontinuous`: the DM treats its next batch as history, and with
 *   no delegation waiting for the owner there is no decision to lose.
 * Room boundaries (`room_grants.sync_token`) are set once per revision and need no check. Returns undefined when
 * there was never an export.
 */
export function importHandoffs(folder: string, db: DatabaseSync): SyncImport | undefined {
    handoffTable(db);
    const handoffs = db
        .prepare("SELECT agent_id,exported_token,export_id,state,delegation_mark FROM sync_handoff")
        .all();
    if (!handoffs.length) return undefined;
    const result: SyncImport = { imported: 0, kept: 0, discontinuous: 0, blocked: 0, unverified: 0 };
    db.exec("BEGIN IMMEDIATE");
    try {
        for (const row of handoffs) {
            if (row.state !== "pending") continue;
            const agent = String(row.agent_id);
            let data: Record<string, unknown> | undefined;
            try {
                data = readMatrixFile(matrixFile(folder, agent));
            } catch (error) {
                if (!(error instanceof Error) || error.message !== "matrix_json_unreadable") throw error;
            }
            if (data?.[exportMark] !== row.export_id) {
                result.unverified += 1;
                continue;
            }
            if (
                hasDelegations(db) &&
                db
                    .prepare(
                        "SELECT 1 FROM delegations WHERE agent_id=? AND state='awaiting_owner' AND rowid>? LIMIT 1",
                    )
                    .get(agent, Number(row.delegation_mark ?? 0))
            ) {
                result.blocked += 1;
                continue;
            }
            const token = data.syncToken;
            let cursor = row.exported_token;
            if (typeof token === "string" && token !== row.exported_token) {
                db.prepare(
                    `INSERT INTO matrix_sync (agent_id,token,saved_at) VALUES (?,?,?)
                    ON CONFLICT(agent_id) DO UPDATE SET token=excluded.token,saved_at=excluded.saved_at`,
                ).run(agent, token, Date.now());
                result.imported += 1;
                cursor = token;
            } else result.kept += 1;
            const owner = db.prepare("SELECT cursor FROM owner_sync WHERE agent_id=?").get(agent);
            if (owner && owner.cursor !== cursor) result.discontinuous += 1;
            db.prepare("UPDATE sync_handoff SET state='done' WHERE agent_id=? AND state='pending'").run(agent);
        }
        db.exec("COMMIT");
        return result;
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}

/** The fixed lines for handoffs an import left pending; empty when it closed them all. */
export function handoffRefusals(result: SyncImport | undefined): string[] {
    return [
        ...(result?.blocked ? ["sync_import_blocked awaiting_owner"] : []),
        ...(result?.unverified ? ["sync_import_unverified"] : []),
    ];
}

/**
 * After an earlier binary ran, before this one starts (the service also does it at startup, under its lock): close
 * the pending handoffs. Refused when no export was ever made, for example on a store restored from a backup, and when
 * a handoff stays pending (`blocked` or `unverified`). Repeating it after the handoffs are closed changes nothing.
 * Offline, under the service's lock, never as root.
 */
export async function syncImport(folder: string): Promise<SyncImport> {
    refuseRoot();
    return offline(folder, (db) => {
        const result = importHandoffs(folder, db);
        if (!result) throw new Error("sync_import_without_export");
        const refusals = handoffRefusals(result);
        if (refusals.length) {
            console.log(JSON.stringify(result));
            throw new Error(refusals[0].replace(" ", "_"));
        }
        return result;
    });
}

/**
 * The operator's way out of `sync_import_blocked awaiting_owner` with the service stopped (the owner's
 * `!clawdia cancelar` needs the service running): cancel every delegation the earlier binary left waiting for the
 * owner after a pending export, and settle its request notice if it was never sent. Its approval never runs.
 * Offline, under the service's lock, never as root. Returns how many were cancelled.
 */
export async function cancelAwaiting(folder: string): Promise<number> {
    refuseRoot();
    return offline(folder, (db) => {
        handoffTable(db);
        if (!hasDelegations(db)) return 0;
        db.exec("BEGIN IMMEDIATE");
        try {
            const rows = db
                .prepare(
                    `SELECT d.agent_id,d.id FROM delegations d JOIN sync_handoff h ON h.agent_id=d.agent_id
                    WHERE h.state='pending' AND d.state='awaiting_owner' AND d.rowid>h.delegation_mark`,
                )
                .all();
            for (const row of rows) {
                db.prepare(
                    "UPDATE delegations SET state='aborted' WHERE agent_id=? AND id=? AND state='awaiting_owner'",
                ).run(row.agent_id, row.id);
                // Its request notice was never sent: the owner is not asked about a cancelled delegation.
                db.prepare(
                    "UPDATE owner_notices SET delivered=1 WHERE agent_id=? AND delegation_id=? AND kind='request' AND delivered=0",
                ).run(row.agent_id, row.id);
            }
            db.exec("COMMIT");
            return rows.length;
        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    });
}

/** Observe all open DM reservations over one sampling interval, then classify the current database rows. */
async function observedCounts(folder: string): Promise<ReturnType<typeof recoveryCounts>> {
    const samples = new Map<string, NonNullable<ReturnType<typeof turnSample>>>();
    const db = new DatabaseSync(path.join(folder, "agents.sqlite"), { readOnly: true });
    try {
        for (const { agent_id: agent, event_id: event } of db
            .prepare("SELECT agent_id,event_id FROM messages WHERE delivered=-2")
            .iterate()) {
            if (typeof agent !== "string" || typeof event !== "string") continue;
            const first = turnSample(folder, agent, event);
            if (first) samples.set(event, first);
        }
    } finally {
        db.close();
    }
    if (samples.size) await delay(pulseInterval + 100);
    return readCounts(folder, (agent, event) => {
        const first = samples.get(event);
        const last = first && turnSample(folder, agent, event);
        return !!last && last.generation === first.generation && last.count > first.count;
    });
}

/** Read counts only, without initializing, migrating or replaying either store. */
export function recoveryCounts(folder: string): { scope: string; classification: string; total: number }[] {
    return readCounts(folder);
}

function readCounts(
    folder: string,
    observed?: (agent: string, event: string) => boolean,
): ReturnType<typeof recoveryCounts> {
    const db = new DatabaseSync(path.join(folder, "agents.sqlite"), { readOnly: true });
    try {
        const factory = db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='factory_recovery_counts'")
            .get();
        if (
            !factory &&
            db
                .prepare(
                    "SELECT 1 FROM sqlite_master WHERE name IN ('delegations','factory_parents','child_work','owner_notices')",
                )
                .get()
        )
            throw new Error("factory_schema_unknown");
        const classified = db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_dm_class'")
            .get();
        // A fence is not a heartbeat. The writer's per-event executing map is process-local,
        // and a joined child or a stale Pi task does not prove that the parent is executing.
        // The reservation names the Pi file that ran the turn; rows from before that record used pi.sqlite.
        const recorded = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='turn_pi_files'").get();
        db.function("has_dm_result", (agent, event, body, file) => {
            if (
                typeof agent !== "string" ||
                !/^[a-z0-9-]+$/iu.test(agent) ||
                typeof event !== "string" ||
                typeof body !== "string" ||
                typeof file !== "string" ||
                !(conversationFileNames as readonly string[]).includes(file)
            )
                return 0;
            const directory = path.join(folder, agent);
            if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return 0;
            return Number(finalPiAnswer(recordedConversationFile(directory, file), event, body) !== undefined);
        });
        // A room turn's receipt lives in its revision's recorded file, with the same prompt the room submitted.
        db.function("has_room_result", (agent, event, room, revision, sender, body, file) => {
            if (
                typeof agent !== "string" ||
                !/^[a-z0-9-]+$/iu.test(agent) ||
                typeof event !== "string" ||
                typeof room !== "string" ||
                typeof revision !== "number" ||
                !Number.isSafeInteger(revision) ||
                typeof sender !== "string" ||
                typeof body !== "string" ||
                typeof file !== "string" ||
                !(conversationFileNames as readonly string[]).includes(file)
            )
                return 0;
            const directory = roomRevisionFolder(path.join(folder, agent, "rooms"), room, revision);
            if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return 0;
            const prompt = roomTurnPrompt({ sender, body });
            return Number(finalPiAnswer(recordedConversationFile(directory, file), event, prompt) !== undefined);
        });
        const roomFile = recorded
            ? "coalesce((SELECT file FROM turn_pi_files p WHERE p.agent_id=t.agent_id AND p.event_id=t.event_id),'pi.sqlite')"
            : "'pi.sqlite'";
        const piFile = recorded
            ? "coalesce((SELECT file FROM turn_pi_files p WHERE p.agent_id=m.agent_id AND p.event_id=m.event_id),'pi.sqlite')"
            : "'pi.sqlite'";
        db.function("is_executing", (agent, event) =>
            Number(typeof agent === "string" && typeof event === "string" && !!observed?.(agent, event)),
        );
        const failedApproval = factory
            ? `EXISTS (SELECT 1 FROM delegations d WHERE d.agent_id=m.agent_id
            AND d.approval_event_id=m.event_id AND d.state='failed' AND d.refusal='execution_lost')`
            : "0";
        return db
            .prepare(`WITH dm AS MATERIALIZED (
                SELECT agent_id,event_id,CASE
                    WHEN ${failedApproval} THEN 'execution_lost'
                    WHEN has_dm_result(agent_id,event_id,body,${piFile}) THEN 'result_recorded'
                    WHEN is_executing(agent_id,event_id) THEN 'executing'
                    ELSE 'execution_unconfirmed' END AS classification FROM messages m WHERE delivered=-2
            ), counts AS (
                SELECT scope,classification,total FROM turn_recovery_counts WHERE classification!='execution_lost'
                UNION ALL SELECT 'dm','execution_lost',count(*) FROM messages WHERE delivered=-4
                UNION ALL SELECT 'dm',classification,count(*) FROM dm GROUP BY classification
                UNION ALL SELECT 'room',classification,count(*) FROM (SELECT CASE
                    WHEN t.state IN ('executing','execution_lost') AND t.answer IS NULL
                        AND has_room_result(t.agent_id,t.event_id,t.room_id,t.revision,t.sender,t.body,${roomFile}) THEN 'result_recorded'
                    WHEN t.state='executing' THEN 'execution_unconfirmed' ELSE 'execution_lost' END AS classification
                    FROM room_turns t WHERE t.state IN ('executing','legacy_lost','execution_lost')) GROUP BY classification
                UNION ALL SELECT 'artifact',CASE dm.classification WHEN 'executing' THEN 'execution_unconfirmed' ELSE coalesce(dm.classification,'execution_lost') END,count(*) FROM artifacts f
                    LEFT JOIN messages m ON m.agent_id=f.agent_id AND m.event_id=f.event_id
                    LEFT JOIN dm ON dm.agent_id=f.agent_id AND dm.event_id=f.event_id
                    WHERE f.delivered=0 AND (m.delivered IS NULL OR m.delivered NOT IN (0,-3)) GROUP BY dm.classification
                ${classified ? "UNION ALL SELECT 'factory_dm','unresolved_ciphertext',count(*) FROM factory_ignored_dm i WHERE NOT EXISTS(SELECT 1 FROM factory_dm_class c WHERE c.agent_id=i.agent_id AND c.event_id=i.event_id)" : ""}
                ${
                    factory
                        ? `UNION ALL SELECT scope,classification,total FROM factory_recovery_counts WHERE scope!='child' OR classification!='execution_lost'
                    UNION ALL SELECT 'child',CASE d.state WHEN 'running' THEN 'execution_unconfirmed' ELSE 'execution_lost' END,count(*)
                    FROM delegations d LEFT JOIN child_work w ON w.agent=d.agent_id AND w.id=d.id
                    WHERE (d.state='running' AND coalesce(w.phase,'unknown')!='reserved') OR (d.state='failed' AND d.refusal='execution_lost') GROUP BY d.state`
                        : ""
                }
            ) SELECT scope,classification,sum(total) AS total FROM counts WHERE total>0 GROUP BY scope,classification ORDER BY scope,classification`)
            .all() as { scope: string; classification: string; total: number }[];
    } finally {
        db.close();
    }
}

async function main(): Promise<void> {
    try {
        const [command, folder, ...extra] = process.argv.slice(2);
        if (!folder || extra.length) throw new Error("invalid_arguments");
        if (command === "status") console.log(JSON.stringify(await observedCounts(folder)));
        else if (command === "factory-off") await downgradeTurns(folder, true);
        else if (command === "downgrade") await downgradeTurns(folder);
        else if (command === "sync-export") console.log(JSON.stringify({ exported: await syncExport(folder) }));
        else if (command === "sync-import") console.log(JSON.stringify(await syncImport(folder)));
        else if (command === "cancel-awaiting")
            console.log(JSON.stringify({ cancelled: await cancelAwaiting(folder) }));
        else throw new Error("invalid_command");
    } catch (error) {
        // The handoff commands name their fixed refusal; nothing else is ever printed.
        const code = error instanceof Error ? error.message : "";
        console.error(
            /^(sync_import_without_export|sync_import_blocked_awaiting_owner|sync_import_unverified|sync_export_awaiting_owner|sync_handoff_requires_service_user|sync_export_unverified)$/u.test(
                code,
            )
                ? `Turn recovery operation refused: ${code}`
                : "Turn recovery operation refused",
        );
        process.exitCode = 1;
    }
}
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) void main();
