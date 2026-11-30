/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";
import path from "node:path";

/** Directory holding the Pi files of one room revision, under an agent's `rooms` folder. */
export function roomRevisionFolder(rooms: string, roomId: string, revision: number): string {
    return path.join(rooms, createHash("sha256").update(roomId).digest("hex"), String(revision));
}

/** Pi input of a room turn; recovery and status match its receipt by this exact text. */
export function roomTurnPrompt(turn: { sender: string; body: string }): string {
    return `Solicitante Matrix: ${turn.sender}\nMensagem na sala autorizada:\n${turn.body}`;
}
