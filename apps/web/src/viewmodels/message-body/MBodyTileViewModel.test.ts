/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventType, MatrixEvent, MsgType } from "matrix-js-sdk/src/matrix";

import { MBodyTileViewModel } from "./MBodyTileViewModel";
import { type MediaEventHelper } from "../../utils/MediaEventHelper";
import { confirmAgentArtifactDownload } from "../../utils/confirmAgentArtifactDownload";
import { openDocumentViewer } from "../../utils/documentViewer";

const mockDownload = vi.fn();
vi.mock("../../utils/FileDownloader", () => ({
    FileDownloader: vi.fn().mockImplementation(function () {
        return { download: mockDownload };
    }),
}));

vi.mock("../../utils/agentArtifact", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../utils/agentArtifact")>()),
    // The DM checks are covered in agentArtifact.test.ts; here the key alone decides.
    isAgentArtifactEvent: (mxEvent: MatrixEvent) => "org.voltdatalab.agent_artifact" in mxEvent.getContent(),
}));

vi.mock("../../utils/confirmAgentArtifactDownload", () => ({
    confirmAgentArtifactDownload: vi.fn(),
}));

vi.mock("../../utils/documentViewer", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../utils/documentViewer")>()),
    openDocumentViewer: vi.fn(),
}));

function mkArtifactEvent(): MatrixEvent {
    return new MatrixEvent({
        room_id: "!dm:example.org",
        sender: "@agent:example.org",
        event_id: "$painel",
        type: EventType.RoomMessage,
        content: {
            body: "painel.html.txt",
            msgtype: MsgType.File,
            url: "mxc://example.org/painel",
            info: { mimetype: "text/plain", size: 120 },
            ["org.voltdatalab.agent_artifact"]: { v: 1, kind: "html", name: "painel.html" },
        },
    });
}

const blob = new Blob(["<p>painel</p>"]);
const helper = {
    fileName: "painel.html.txt",
    sourceBlob: { value: Promise.resolve(blob) },
} as unknown as MediaEventHelper;

const buttons = (vm: MBodyTileViewModel): { label: string; onClick: () => unknown }[] =>
    vm.getSnapshot().entries[0].buttons as unknown as { label: string; onClick: () => unknown }[];

describe("MBodyTileViewModel with agent artifacts", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("offers only the download while the artifacts lab is off", () => {
        const vm = new MBodyTileViewModel(mkArtifactEvent(), helper, true, false);

        expect(buttons(vm).map((button) => button.label)).toEqual(["Download"]);
    });

    it("offers to open the artifact once the lab is turned on", () => {
        const mxEvent = mkArtifactEvent();
        const vm = new MBodyTileViewModel(mxEvent, helper, false, false);

        vm.setAgentArtifactsEnabled(true);

        expect(buttons(vm).map((button) => button.label)).toEqual(["Open artifact", "Download"]);
        buttons(vm)[0].onClick();
        expect(openDocumentViewer).toHaveBeenCalledWith(mxEvent);

        // Turning the other lab off leaves the artifact's own lab alone.
        vm.setDocumentPreviewsEnabled(false);
        expect(buttons(vm).map((button) => button.label)).toEqual(["Open artifact", "Download"]);
    });

    it("asks before downloading with the lab on, and downloads only when the user agrees", async () => {
        const vm = new MBodyTileViewModel(mkArtifactEvent(), helper, false, true);
        const download = buttons(vm)[1];

        vi.mocked(confirmAgentArtifactDownload).mockResolvedValueOnce(false);
        await download.onClick();
        expect(mockDownload).not.toHaveBeenCalled();

        vi.mocked(confirmAgentArtifactDownload).mockResolvedValueOnce(true);
        await download.onClick();
        expect(mockDownload).toHaveBeenCalledWith({ blob, name: "painel.html.txt" });
    });

    it("downloads without asking while the lab is off", async () => {
        const vm = new MBodyTileViewModel(mkArtifactEvent(), helper, true, false);

        await buttons(vm)[0].onClick();

        expect(confirmAgentArtifactDownload).not.toHaveBeenCalled();
        expect(mockDownload).toHaveBeenCalledOnce();
    });
});
