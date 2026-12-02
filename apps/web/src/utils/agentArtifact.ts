/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { type MatrixClient, type MatrixEvent, MsgType } from "matrix-js-sdk/src/matrix";
import { type FileContent, type MediaEventContent } from "matrix-js-sdk/src/types";

import { MatrixClientPeg } from "../MatrixClientPeg";
import DMRoomMap from "./DMRoomMap";
import { MediaEventHelper } from "./MediaEventHelper";

/**
 * Agent artifacts: self-contained HTML files an Element Agents agent writes in a direct message, marked by a
 * key in the event content. They are sent as `text/plain` named `<name>.html.txt`, so that a client without the
 * viewer, or a download, never runs them in an ordinary browser tab; the key is what identifies them.
 */

/** The content key an agent adds to an artifact's `m.file` event. */
export const AGENT_ARTIFACT_KEY = "org.voltdatalab.agent_artifact";

/** The artifact versions and kinds this client knows how to show. */
const SUPPORTED_VERSION = 1;
const SUPPORTED_KIND = "html";

/** The longest name kept for display; the agent's own paths are at most 64 characters. */
const MAX_NAME_LENGTH = 64;

/** What the key says about an artifact. */
export interface AgentArtifactInfo {
    v: typeof SUPPORTED_VERSION;
    kind: typeof SUPPORTED_KIND;
    /** The file name the agent wrote, if it gave one; for display only. */
    name?: string;
}

/** Read the artifact key from event content; `undefined` unless it is one this client can show. */
export function parseAgentArtifact(content: object): AgentArtifactInfo | undefined {
    const value = (content as Record<string, unknown>)[AGENT_ARTIFACT_KEY];
    if (typeof value !== "object" || value === null) return;

    const { v, kind, name } = value as Record<string, unknown>;
    if (v !== SUPPORTED_VERSION || kind !== SUPPORTED_KIND) return;

    const cleanName = typeof name === "string" ? name.trim().slice(0, MAX_NAME_LENGTH) : "";
    return { v: SUPPORTED_VERSION, kind: SUPPORTED_KIND, ...(cleanName ? { name: cleanName } : {}) };
}

/**
 * Whether this event is an agent artifact the viewer may open: an eligible `m.file` with a valid artifact key,
 * sent in a direct message by the other party of that DM, and nobody else in the room. Artifacts only exist in
 * DMs for now, so this is the agent the DM was created with; anyone else could post a convincing fake.
 */
export function isAgentArtifactEvent(
    mxEvent: MatrixEvent,
    client: MatrixClient | null = MatrixClientPeg.get(),
    dmRoomMap: DMRoomMap | undefined = DMRoomMap.shared(),
): boolean {
    if (!MediaEventHelper.isEligible(mxEvent)) return false;

    const content = mxEvent.getContent<MediaEventContent & FileContent>();
    if (content.msgtype !== MsgType.File || !parseAgentArtifact(content)) return false;

    const roomId = mxEvent.getRoomId();
    if (!roomId || !client || !dmRoomMap) return false;

    const peer = dmRoomMap.getUserIdForRoomId(roomId);
    if (!peer || peer === client.getUserId() || mxEvent.getSender() !== peer) return false;

    // A DM someone else has since joined, or been invited to, is not one-to-one any more.
    const room = client.getRoom(roomId);
    return !!room && room.getInvitedAndJoinedMemberCount() <= 2;
}

/**
 * The artifact's name for display: the one in the key, or else the file name without the `.txt` it is sent
 * with.
 */
export function agentArtifactName(mxEvent: MatrixEvent): string | undefined {
    const content = mxEvent.getContent<MediaEventContent & FileContent>();
    const fromKey = parseAgentArtifact(content)?.name;
    if (fromKey) return fromKey;

    const fileName = content.filename || content.body;
    return typeof fileName === "string" && fileName ? fileName.replace(/\.txt$/i, "") : undefined;
}
