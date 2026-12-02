/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { EventType, MatrixEvent, MsgType } from "matrix-js-sdk/src/matrix";

import {
    type DocumentViewerLabs,
    documentMediaForEvent,
    documentViewerForEvent,
    enabledDocumentViewerLabs,
    openDocumentViewer,
} from "./documentViewer";
import SettingsStore from "../settings/SettingsStore";
import { SettingLevel } from "../settings/SettingLevel";
import { AGENT_ARTIFACT_KEY } from "./agentArtifact";
import { type MediaEventHelper } from "./MediaEventHelper";
import defaultDispatcher from "../dispatcher/dispatcher";
import { Action } from "../dispatcher/actions";

function mkFileEvent(body: string, info?: Record<string, unknown>): MatrixEvent {
    return new MatrixEvent({
        room_id: "!room:example.org",
        sender: "@user:example.org",
        type: EventType.RoomMessage,
        content: { body, msgtype: MsgType.File, url: `mxc://example.org/${body}`, info },
    });
}

const ALL_LABS: DocumentViewerLabs = { documentPreviews: true, agentArtifacts: true };

vi.mock("./agentArtifact", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./agentArtifact")>()),
    // The DM checks are covered in agentArtifact.test.ts; here only the key decides.
    isAgentArtifactEvent: (mxEvent: MatrixEvent) => AGENT_ARTIFACT_KEY in mxEvent.getContent(),
}));

function mkArtifactEvent(): MatrixEvent {
    return new MatrixEvent({
        room_id: "!dm:example.org",
        sender: "@agent:example.org",
        type: EventType.RoomMessage,
        content: {
            body: "painel.html.txt",
            msgtype: MsgType.File,
            url: "mxc://example.org/painel",
            info: { mimetype: "text/plain", size: 100 },
            [AGENT_ARTIFACT_KEY]: { v: 1, kind: "html", name: "painel.html" },
        },
    });
}

describe("documentViewerForEvent", () => {
    it("offers nothing for a file no viewer can open", () => {
        expect(documentViewerForEvent(mkFileEvent("notes.txt", { mimetype: "text/plain" }), ALL_LABS)).toBeUndefined();
    });

    it("picks the artifact viewer for an agent artifact, only with its lab on", () => {
        expect(documentViewerForEvent(mkArtifactEvent(), ALL_LABS)?.openLabel()).toBe("Open artifact");
        expect(
            documentViewerForEvent(mkArtifactEvent(), { documentPreviews: true, agentArtifacts: false }),
        ).toBeUndefined();
    });

    it("opens no document viewer with the document previews lab off", () => {
        const pdf = mkFileEvent("spec.pdf", { mimetype: "application/pdf" });
        expect(documentViewerForEvent(pdf, { documentPreviews: false, agentArtifacts: true })).toBeUndefined();
    });

    it("reads the labs from the settings by default", async () => {
        const pdf = mkFileEvent("spec.pdf", { mimetype: "application/pdf" });
        expect(enabledDocumentViewerLabs()).toEqual({ documentPreviews: false, agentArtifacts: false });
        expect(documentViewerForEvent(pdf)).toBeUndefined();

        await SettingsStore.setValue("feature_pdf_viewer", null, SettingLevel.DEVICE, true);
        await SettingsStore.setValue("feature_agent_artifacts", null, SettingLevel.DEVICE, true);
        try {
            expect(enabledDocumentViewerLabs()).toEqual(ALL_LABS);
            expect(documentViewerForEvent(pdf)?.openLabel()).toBe("Open PDF");
        } finally {
            await SettingsStore.setValue("feature_pdf_viewer", null, SettingLevel.DEVICE, null);
            await SettingsStore.setValue("feature_agent_artifacts", null, SettingLevel.DEVICE, null);
        }
    });

    it("picks the PDF viewer for a PDF", () => {
        const mxEvent = mkFileEvent("spec.pdf", { mimetype: "application/pdf" });

        const viewer = documentViewerForEvent(mxEvent, ALL_LABS);

        expect(viewer?.openLabel()).toBe("Open PDF");
        expect(viewer?.Component).toBeDefined();
    });

    it("picks the Markdown viewer for a Markdown file", () => {
        const mxEvent = mkFileEvent("README.md", { mimetype: "text/markdown" });

        const viewer = documentViewerForEvent(mxEvent, ALL_LABS);

        expect(viewer?.openLabel()).toBe("Open Markdown");
        expect(viewer?.Component).toBeDefined();
    });
});

/** A MediaEventHelper that does not need a logged-in client behind it. */
function mkHelper(blob = new Blob(["%PDF-1.7\n"], { type: "application/pdf" })): MediaEventHelper {
    return {
        media: { srcMxc: "mxc://example.org/spec.pdf" },
        fileName: "spec.pdf",
        sourceBlob: { value: Promise.resolve(blob) },
    } as unknown as MediaEventHelper;
}

describe("documentMediaForEvent", () => {
    it("returns nothing for a file no viewer can open", () => {
        expect(documentMediaForEvent(mkFileEvent("notes.txt", { mimetype: "text/plain" }))).toBeUndefined();
    });

    it("names an artifact after the file the agent wrote, not the .txt it is sent as", () => {
        const media = documentMediaForEvent(mkArtifactEvent(), mkHelper(), ALL_LABS);
        expect(media).toMatchObject({ uri: "mxc://example.org/spec.pdf", name: "painel.html", size: 100 });
    });

    it("keys on the MXC URI and defers to the helper for the bytes", async () => {
        const blob = new Blob(["%PDF-1.7\n"], { type: "application/pdf" });
        const media = documentMediaForEvent(
            mkFileEvent("spec.pdf", { mimetype: "application/pdf" }),
            mkHelper(blob),
            ALL_LABS,
        );

        expect(media).toMatchObject({ uri: "mxc://example.org/spec.pdf", name: "spec.pdf" });
        // The helper decrypts behind `sourceBlob`, so the viewer gets plaintext either way.
        await expect(media!.blob()).resolves.toBe(blob);
    });

    it("passes on the declared size so a viewer can refuse a file before downloading it", () => {
        const media = documentMediaForEvent(
            mkFileEvent("spec.pdf", { mimetype: "application/pdf", size: 1234 }),
            mkHelper(),
            ALL_LABS,
        );

        expect(media?.size).toBe(1234);
    });

    it.each([undefined, "1234", -1, Number.NaN, Number.POSITIVE_INFINITY])(
        "leaves the size unset when the sender declared %s",
        (size) => {
            const media = documentMediaForEvent(
                mkFileEvent("spec.pdf", { mimetype: "application/pdf", size }),
                mkHelper(),
                ALL_LABS,
            );

            expect(media?.size).toBeUndefined();
        },
    );
});

describe("openDocumentViewer", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("dispatches the open action for the event", () => {
        const dispatch = vi.spyOn(defaultDispatcher, "dispatch").mockImplementation(() => {});
        const mxEvent = mkFileEvent("README.md", { mimetype: "text/markdown" });

        openDocumentViewer(mxEvent);

        expect(dispatch).toHaveBeenCalledWith({ action: Action.OpenDocumentViewer, event: mxEvent });
    });
});
