/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import { EventType, type MatrixClient, MatrixEvent, MsgType, type Room } from "matrix-js-sdk/src/matrix";

import { AGENT_ARTIFACT_KEY, agentArtifactName, isAgentArtifactEvent, parseAgentArtifact } from "./agentArtifact";
import type DMRoomMap from "./DMRoomMap";

const ROOM_ID = "!dm:example.org";
const OWNER = "@owner:example.org";
const AGENT = "@agent:example.org";

function mkArtifactEvent({
    sender = AGENT,
    key = { v: 1, kind: "html", name: "painel.html" } as unknown,
    msgtype = MsgType.File,
    body = "painel.html.txt",
}: { sender?: string; key?: unknown; msgtype?: string; body?: string } = {}): MatrixEvent {
    return new MatrixEvent({
        room_id: ROOM_ID,
        sender,
        type: EventType.RoomMessage,
        content: {
            body,
            msgtype,
            file: { url: "mxc://example.org/painel" },
            info: { mimetype: "text/plain", size: 120 },
            ...(key === null ? {} : { [AGENT_ARTIFACT_KEY]: key }),
        },
    });
}

function mkClient(memberCount = 2): MatrixClient {
    const room = { getInvitedAndJoinedMemberCount: () => memberCount } as unknown as Room;
    return {
        getUserId: () => OWNER,
        getRoom: (roomId: string) => (roomId === ROOM_ID ? room : null),
    } as unknown as MatrixClient;
}

function mkDmRoomMap(peer: string | null = AGENT): DMRoomMap {
    return {
        getUserIdForRoomId: (roomId: string) => (roomId === ROOM_ID ? (peer ?? undefined) : undefined),
    } as unknown as DMRoomMap;
}

describe("parseAgentArtifact", () => {
    it("accepts a known version and kind, keeping a trimmed name", () => {
        expect(parseAgentArtifact({ [AGENT_ARTIFACT_KEY]: { v: 1, kind: "html", name: " painel.html " } })).toEqual({
            v: 1,
            kind: "html",
            name: "painel.html",
        });
        expect(parseAgentArtifact({ [AGENT_ARTIFACT_KEY]: { v: 1, kind: "html" } })).toEqual({ v: 1, kind: "html" });
    });

    it("caps the name", () => {
        const name = "x".repeat(200);
        expect(parseAgentArtifact({ [AGENT_ARTIFACT_KEY]: { v: 1, kind: "html", name } })?.name).toHaveLength(64);
    });

    it.each([
        ["no key", {}],
        ["a key that is not an object", { [AGENT_ARTIFACT_KEY]: "html" }],
        ["a null key", { [AGENT_ARTIFACT_KEY]: null }],
        ["an unknown version", { [AGENT_ARTIFACT_KEY]: { v: 2, kind: "html" } }],
        ["a version as a string", { [AGENT_ARTIFACT_KEY]: { v: "1", kind: "html" } }],
        ["another kind", { [AGENT_ARTIFACT_KEY]: { v: 1, kind: "app" } }],
        ["no kind", { [AGENT_ARTIFACT_KEY]: { v: 1 } }],
    ])("rejects %s", (_label, content) => {
        expect(parseAgentArtifact(content)).toBeUndefined();
    });
});

describe("isAgentArtifactEvent", () => {
    it("accepts an artifact from the other party of the DM", () => {
        expect(isAgentArtifactEvent(mkArtifactEvent(), mkClient(), mkDmRoomMap())).toBe(true);
    });

    it.each([
        ["the key is missing", { key: null }],
        ["the version is unknown", { key: { v: 9, kind: "html" } }],
        ["the kind is different", { key: { v: 1, kind: "svg" } }],
        ["it is not a file", { msgtype: MsgType.Image }],
        ["someone else sent it", { sender: "@intruso:example.org" }],
        ["the owner sent it", { sender: OWNER }],
    ])("rejects it when %s", (_label, overrides) => {
        expect(isAgentArtifactEvent(mkArtifactEvent(overrides), mkClient(), mkDmRoomMap())).toBe(false);
    });

    it("rejects it outside a DM", () => {
        expect(isAgentArtifactEvent(mkArtifactEvent(), mkClient(), mkDmRoomMap(null))).toBe(false);
    });

    it("rejects it once the DM has a third member", () => {
        expect(isAgentArtifactEvent(mkArtifactEvent(), mkClient(3), mkDmRoomMap())).toBe(false);
    });

    it("rejects it without a client, a DM map or the room", () => {
        expect(isAgentArtifactEvent(mkArtifactEvent(), null, mkDmRoomMap())).toBe(false);
        expect(isAgentArtifactEvent(mkArtifactEvent(), mkClient(), undefined)).toBe(false);
        const noRoom = { ...mkClient(), getUserId: () => OWNER, getRoom: () => null } as unknown as MatrixClient;
        expect(isAgentArtifactEvent(mkArtifactEvent(), noRoom, mkDmRoomMap())).toBe(false);
    });

    it("rejects a DM mapped to the owner", () => {
        expect(isAgentArtifactEvent(mkArtifactEvent({ sender: OWNER }), mkClient(), mkDmRoomMap(OWNER))).toBe(false);
    });

    it("rejects a redacted artifact", () => {
        const event = mkArtifactEvent();
        event.makeRedacted(new MatrixEvent({ type: EventType.RoomRedaction, redacts: event.getId(), sender: AGENT }), {
            getVersion: () => "11",
        } as unknown as Room);
        expect(isAgentArtifactEvent(event, mkClient(), mkDmRoomMap())).toBe(false);
    });
});

describe("agentArtifactName", () => {
    it("prefers the name in the key", () => {
        expect(agentArtifactName(mkArtifactEvent())).toBe("painel.html");
    });

    it("falls back to the file name without the .txt it is sent with", () => {
        expect(agentArtifactName(mkArtifactEvent({ key: { v: 1, kind: "html" } }))).toBe("painel.html");
        expect(agentArtifactName(mkArtifactEvent({ key: { v: 1, kind: "html" }, body: "notas.HTML.TXT" }))).toBe(
            "notas.HTML",
        );
    });
});
