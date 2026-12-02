/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";
import type { SharedMessage } from "./roomSharingTypes.ts";
import type { AgentStore } from "./store.ts";
import type { Delegation, DelegationCommandKind, DelegationReply } from "./delegationTypes.ts";
import { commandWarning, type SecretKind } from "./secretBarrier.ts";

/** Owner decisions and the independent legacy cancellation use the full eight-character ID. */
const COMMAND = /^!clawdia (aprovar|recusar|cancelar) ([a-f0-9]{8})(?![\s\S])/;

/** A command-shaped message belongs to the service even if it is not valid command syntax. */
export function looksLikeDecision(body: string): boolean {
    return /^\s*!\s*clawdia\s*(?:aprovar|recusar|cancelar)\b/iu.test(body);
}

/** Both representations of a Matrix replacement are inspected only to block it, never to execute it. */
export function isDecisionEdit(content: SharedMessage["content"]): boolean {
    if (content["m.relates_to"]?.rel_type !== "m.replace") return false;
    const inner = content["m.new_content"]?.body;
    return (
        (typeof inner === "string" && looksLikeDecision(inner)) ||
        (typeof content.body === "string" && looksLikeDecision(content.body.replace(/^\s*\*\s*/u, "")))
    );
}

/**
 * The owner's delegation commands in the DM, installed only while delegation is on. Each command is applied once
 * per Matrix event, together with its acknowledgement and, on approval, the continuation turn.
 */
export class DelegationCommands {
    private readonly agentId: string;
    private readonly store: Pick<AgentStore, "delegationCommand">;
    private readonly factoryHash: string;
    private readonly abort: (id: string) => Promise<void>;

    /**
     * `factoryHash` is the hash of the factory loaded at startup: an approval only applies to a delegation recorded
     * under it. `abort` targets only this delegation.
     */
    public constructor(
        agentId: string,
        store: Pick<AgentStore, "delegationCommand">,
        factoryHash: string,
        abort: (id: string) => Promise<void>,
    ) {
        this.agentId = agentId;
        this.store = store;
        this.factoryHash = factoryHash;
        this.abort = abort;
    }

    /** Apply a command from the owner in the DM. False when the text is not a delegation command. */
    public handle(eventId: string, body: string, privateAudience = true): boolean {
        const match = privateAudience ? COMMAND.exec(body) : null;
        if (!match && !looksLikeDecision(body)) return false;
        const id = match?.[2] ?? "";
        const kind = !match
            ? "invalid"
            : match[1] === "aprovar"
              ? "approve"
              : match[1] === "recusar"
                ? "deny"
                : "cancel";
        const result = this.store.delegationCommand(this.agentId, eventId, kind, id, this.factoryHash, (reply) =>
            kind === "approve" && reply === "applied"
                ? {
                      body: `O dono aprovou a delegação ${id}.`,
                      answer: null,
                  }
                : {
                      body: "",
                      answer: kind === "invalid" ? invalidReply(body, privateAudience) : replyText(kind, reply, id),
                  },
        );
        // Only a running delegation has a child in flight; stop only that child.
        if (kind === "cancel" && result.outcome === "applied" && result.previous === "running") {
            void this.abort(id).catch(() => console.error("Delegation abort failed", this.agentId));
        }
        return true;
    }

    /**
     * A decision that carries a secret: never parsed nor applied. Recorded once per event as an invalid command
     * whose fixed reply is the barrier's warning, through the same table, deduplication and reply queue.
     */
    public blockSecret(eventId: string, kinds: readonly SecretKind[]): void {
        this.store.delegationCommand(
            this.agentId,
            eventId,
            "invalid",
            "",
            this.factoryHash,
            () => ({ body: "", answer: commandWarning(kinds) }),
            kinds,
        );
    }
}

/** Explain the input error without echoing it or consulting any pending requests. */
function invalidReply(body: string, privateAudience: boolean): string {
    if (!privateAudience) return "Nenhuma decisão aplicada. Envie um novo comando na DM privada do dono com o bot.";
    if (/^!clawdia (?:aprovar|recusar|cancelar) [^\s]+$/u.test(body) && !/[\s]$/.test(body)) {
        return "Nenhuma decisão aplicada. ID inválido: copie os oito caracteres hexadecimais minúsculos do aviso.";
    }
    return "Nenhuma decisão aplicada. Sintaxe: !clawdia aprovar <id> ou !clawdia recusar <id>. Só o dono decide.";
}

/** The fixed DM answer to an owner command. */
function replyText(kind: DelegationCommandKind, reply: DelegationReply, id: string): string {
    if (reply === "approval_closed") return `A delegação ${id} foi cancelada antes de ser executada.`;
    if (reply === "factory_changed")
        return `A delegação ${id} foi pedida sob outra versão da factory e não pode ser aprovada.`;
    if (reply === "rejected")
        return "Nenhuma decisão aplicada. ID inválido ou pedido já decidido. Confira o ID exato no aviso.";
    return kind === "deny" ? `Delegação ${id} recusada.` : `Delegação ${id} cancelada.`;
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

/** Render manifest labels as a short plain-text action, never a brief or a legacy objective preview. */
export function noticeBody(row: Pick<Delegation, "id" | "role" | "station">, action?: string): string {
    const line = action
        ?.replaceAll(/[^\p{L}\p{M}\p{N} .,;-]+/gu, " ")
        .replaceAll(/\s+/g, " ")
        .trim();
    const label = line ? [...line].slice(0, 102).join("").trimEnd() : `executar a estação ${row.station}`;
    return (
        `Delegação ${row.id}. Papel: ${row.role}. Estação: ${row.station}. Ação: ${label}${label.endsWith(".") ? "" : "."} ` +
        `Só o dono decide. Envie !clawdia aprovar ${row.id} ou !clawdia recusar ${row.id}.`
    );
}

/** The two Matrix calls the notice delivery needs; `AgentManager` passes its bot. */
export interface NoticeClient {
    encryptRoomEvent(roomId: string, eventType: string, content: Record<string, unknown>): Promise<unknown>;
    doRequest(method: string, endpoint: string, query: null, body: unknown): Promise<unknown>;
}

/**
 * Send each notice as its own encrypted `m.notice` replying to the origin event, in order. A failed
 * send stops here; the caller keeps the message undelivered, and the retry reuses each notice's transaction id, so the
 * homeserver shows every notice once.
 */
export async function sendApprovalNotices(
    client: NoticeClient,
    roomId: string,
    eventId: string | null,
    notices: readonly ApprovalNotice[],
): Promise<void> {
    for (const notice of notices) {
        const event = await client.encryptRoomEvent(roomId, "m.room.message", {
            "msgtype": "m.notice",
            "body": notice.body,
            // Empty intentional mentions: the notice never pings anyone, whatever the objective says.
            "m.mentions": {},
            ...(eventId ? { "m.relates_to": { "m.in_reply_to": { event_id: eventId } } } : {}),
        });
        await client.doRequest(
            "PUT",
            `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.encrypted/${notice.transaction}`,
            null,
            event,
        );
    }
}
