/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";
import type { AgentStore } from "./store.ts";
import type { Delegation, DelegationReply } from "./delegationTypes.ts";

/** `!clawdia aprovar <id>` and `!clawdia cancelar <id>`, with the eight-character delegation id. */
const COMMAND = /^!clawdia (aprovar|cancelar) ([a-f0-9]{8})\s*$/;

/**
 * The owner's delegation commands in the DM, installed only while delegation is on. Each command is applied once
 * per Matrix event, together with the DM message that answers it; the regular DM queue delivers that message.
 */
export class DelegationCommands {
    private readonly agentId: string;
    private readonly store: Pick<AgentStore, "delegationCommand">;
    private readonly factoryHash: string;
    private readonly abort: () => Promise<void>;

    /**
     * `factoryHash` is the hash of the factory loaded at startup: an approval only applies to a delegation recorded
     * under it. `abort` stops the orchestrator's running turn, and with it any child that turn is waiting for.
     */
    public constructor(
        agentId: string,
        store: Pick<AgentStore, "delegationCommand">,
        factoryHash: string,
        abort: () => Promise<void>,
    ) {
        this.agentId = agentId;
        this.store = store;
        this.factoryHash = factoryHash;
        this.abort = abort;
    }

    /** Apply a command from the owner in the DM. False when the text is not a delegation command. */
    public handle(eventId: string, body: string): boolean {
        const match = COMMAND.exec(body);
        if (!match) return false;
        const id = match[2];
        const kind = match[1] === "aprovar" ? "approve" : "cancel";
        const result = this.store.delegationCommand(this.agentId, eventId, kind, id, this.factoryHash, (reply) =>
            kind === "approve" && reply === "applied"
                ? {
                      body: `O dono aprovou a delegação ${id}. Chame delegate de novo com os mesmos argumentos para executá-la.`,
                      answer: null,
                  }
                : { body, answer: replyText(kind, reply, id) },
        );
        // Only a running delegation has a child in flight; aborting the DM turn aborts that child too.
        if (kind === "cancel" && result.outcome === "applied" && result.previous === "running") {
            void this.abort().catch(() => console.error("Delegation abort failed", this.agentId));
        }
        return true;
    }
}

/** The fixed DM answer to an owner command. */
function replyText(kind: "approve" | "cancel", reply: DelegationReply, id: string): string {
    if (reply === "approval_closed") return `A delegação ${id} foi cancelada antes de ser executada.`;
    if (reply === "factory_changed")
        return `A delegação ${id} foi pedida sob outra versão da factory e não pode ser aprovada.`;
    if (kind === "approve") return `A delegação ${id} não está aguardando aprovação.`;
    return reply === "applied"
        ? `Delegação ${id} cancelada.`
        : `A delegação ${id} não pode ser cancelada: não existe ou já terminou.`;
}

/** One approval notice: a service `m.notice` sent once per origin event and delegation. */
export interface ApprovalNotice {
    readonly delegationId: string;
    /** Matrix transaction id, so a retried delivery never shows the notice twice. */
    readonly transaction: string;
    readonly body: string;
}

/** Transaction id of the notice for one delegation of one origin event; distinct from the answer's. */
export function noticeTransaction(eventId: string, delegationId: string): string {
    return createHash("sha256").update(`delegation-notice\u0000${eventId}\u0000${delegationId}`).digest("hex");
}

/** Longest objective shown in a notice after escaping, in characters; a longer one ends with an ellipsis. */
const MAX_SHOWN = 300;

/**
 * Make model-written text inert in a plain-text notice, visibly: Markdown and HTML characters and quotes get a
 * backslash, and mention, room, command and link markers are bracketed (`[@]`, `[#]`, `[!]`, `[:]//`, `www[.]`).
 * The cut to `MAX_SHOWN` happens after escaping and never splits an escape, so the closing quote stays a quote.
 */
function neutralize(text: string): string {
    const characters = [...text];
    let shown = "";
    let size = 0;
    for (let index = 0; index < characters.length;) {
        let piece: string;
        let used = 1;
        const character = characters[index];
        if (characters.slice(index, index + 3).join("") === "://") {
            piece = "[:]//";
            used = 3;
        } else if (
            /^www\.$/i.test(characters.slice(index, index + 4).join("")) &&
            !/\w/.test(characters[index - 1] ?? "")
        ) {
            piece = `${characters.slice(index, index + 3).join("")}[.]`;
            used = 4;
        } else if (/[\\`*_~|<>[\]()"]/.test(character)) piece = `\\${character}`;
        else if (/[@#!]/.test(character)) piece = `[${character}]`;
        else piece = character;
        const length = [...piece].length;
        if (size + length > MAX_SHOWN) return `${shown}…`;
        shown += piece;
        size += length;
        index += used;
    }
    return shown;
}

/** One line: who, where, which arguments, the quoted objective and only the sizes of inputs and evidence. */
function noticeBody(row: Delegation): string {
    return (
        `Delegação ${row.id} aguarda sua aprovação. Papel: ${row.role}. Estação: ${row.station}. ` +
        `Argumentos (sha256): ${row.args_sha256.slice(0, 8)}. Objetivo: "${neutralize(row.preview)}". ` +
        `Entradas: ${row.inputs_chars} caracteres. Evidência esperada: ${row.evidence_chars} caracteres. ` +
        `Para aprovar, envie !clawdia aprovar ${row.id}; para cancelar, !clawdia cancelar ${row.id}.`
    );
}

/** The service's notices for each delegation a turn left waiting for the owner, read when the turn is delivered. */
export function approvalNotices(
    store: Pick<AgentStore, "awaitingDelegations">,
    agentId: string,
    eventId: string,
): ApprovalNotice[] {
    return store.awaitingDelegations(agentId, eventId).map((row) => ({
        delegationId: row.id,
        transaction: noticeTransaction(eventId, row.id),
        body: noticeBody(row),
    }));
}

/** The two Matrix calls the notice delivery needs; `AgentManager` passes its bot. */
export interface NoticeClient {
    encryptRoomEvent(roomId: string, eventType: string, content: Record<string, unknown>): Promise<unknown>;
    doRequest(method: string, endpoint: string, query: null, body: unknown): Promise<unknown>;
}

/**
 * Send each notice as its own encrypted `m.notice` replying to the origin event, in order, after the answer. A failed
 * send stops here; the caller keeps the message undelivered, and the retry reuses each notice's transaction id, so the
 * homeserver shows every notice once.
 */
export async function sendApprovalNotices(
    client: NoticeClient,
    roomId: string,
    eventId: string,
    notices: readonly ApprovalNotice[],
): Promise<void> {
    for (const notice of notices) {
        const event = await client.encryptRoomEvent(roomId, "m.room.message", {
            "msgtype": "m.notice",
            "body": notice.body,
            // Empty intentional mentions: the notice never pings anyone, whatever the objective says.
            "m.mentions": {},
            "m.relates_to": { "m.in_reply_to": { event_id: eventId } },
        });
        await client.doRequest(
            "PUT",
            `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.encrypted/${notice.transaction}`,
            null,
            event,
        );
    }
}
