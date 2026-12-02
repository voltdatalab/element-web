/*
 * Copyright 2026 Element Creations Ltd.
 *
 * SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
 * Please see LICENSE files in the repository root for full details.
 */

// @vitest-environment happy-dom

import { EventType, MatrixEvent } from "matrix-js-sdk/src/matrix";
import { logger } from "matrix-js-sdk/src/logger";
import { createRef, type RefObject } from "react";
import { FileBodyViewInfoIcon, FileBodyViewState } from "@element-hq/web-shared-components";
import { vi, describe, it, expect, beforeEach } from "vitest";

import Modal from "../../Modal";
import { TimelineRenderingType } from "../../contexts/RoomContext";
import { type MediaEventHelper } from "../../utils/MediaEventHelper";
import { FileBodyViewModel } from "./FileBodyViewModel";
import ErrorDialog from "../../components/views/dialogs/ErrorDialog";
import { openDocumentViewer } from "../../utils/documentViewer";
import { confirmAgentArtifactDownload } from "../../utils/confirmAgentArtifactDownload";

const mockDownload = vi.fn();

vi.mock("../../utils/FileDownloader", () => ({
    FileDownloader: vi.fn().mockImplementation(function () {
        return {
            download: mockDownload,
        };
    }),
}));

vi.mock("../../utils/documentViewer", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../utils/documentViewer")>()),
    openDocumentViewer: vi.fn(),
}));

vi.mock("../../utils/agentArtifact", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../utils/agentArtifact")>()),
    // The DM checks are covered in agentArtifact.test.ts; here the key alone decides.
    isAgentArtifactEvent: (mxEvent: MatrixEvent) => "org.voltdatalab.agent_artifact" in mxEvent.getContent(),
}));

vi.mock("../../utils/confirmAgentArtifactDownload", () => ({
    confirmAgentArtifactDownload: vi.fn(),
}));

vi.mock("../../customisations/Media", () => ({
    mediaFromContent: vi.fn((content: { file?: unknown; url?: string }) => ({
        isEncrypted: !!content.file,
        srcHttp: content.url ?? null,
    })),
}));

describe("FileBodyViewModel", () => {
    const mkMediaEvent = (
        content: Partial<{
            body: string;
            msgtype: string;
            url: string;
            file: Record<string, unknown>;
            info: Record<string, unknown>;
        }>,
    ): MatrixEvent =>
        new MatrixEvent({
            room_id: "!room:server",
            sender: "@user:server",
            type: EventType.RoomMessage,
            content: {
                body: "alt",
                msgtype: "m.file",
                url: "https://server/file",
                ...content,
            },
        });

    const mkMediaEventHelper = ({
        encrypted,
        blob = new Blob(["content"], { type: "text/plain" }),
        fileName = "file.txt",
    }: {
        encrypted: boolean;
        blob?: Blob;
        fileName?: string;
    }): MediaEventHelper =>
        ({
            media: { isEncrypted: encrypted },
            sourceBlob: { value: Promise.resolve(blob) },
            fileName,
        }) as unknown as MediaEventHelper;

    const createVm = (overrides: Partial<ConstructorParameters<typeof FileBodyViewModel>[0]> = {}): FileBodyViewModel =>
        new FileBodyViewModel({
            mxEvent: mkMediaEvent({}),
            mediaEventHelper: mkMediaEventHelper({ encrypted: false }),
            showFileInfo: false,
            forExport: false,
            timelineRenderingType: TimelineRenderingType.File,
            refIFrame: createRef<HTMLIFrameElement>() as RefObject<HTMLIFrameElement>,
            refLink: createRef<HTMLAnchorElement>() as RefObject<HTMLAnchorElement>,
            documentPreviewsEnabled: false,
            ...overrides,
        });

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("shows unencrypted download snapshot in file rendering type", () => {
        const vm = createVm();
        expect(vm.getSnapshot()).toMatchObject({
            state: FileBodyViewState.UNENCRYPTED,
            showInfo: false,
            showDownload: true,
            downloadHref: "https://server/file",
        });
    });

    it.each([
        { msgtype: "m.file", expectedIcon: FileBodyViewInfoIcon.ATTACHMENT },
        { msgtype: "m.audio", expectedIcon: FileBodyViewInfoIcon.AUDIO },
        { msgtype: "m.video", expectedIcon: FileBodyViewInfoIcon.VIDEO },
    ])("shows generic placeholder info for $msgtype", ({ msgtype, expectedIcon }) => {
        const vm = createVm({
            mxEvent: mkMediaEvent({ msgtype }),
            showFileInfo: true,
        });

        expect(vm.getSnapshot()).toMatchObject({
            state: FileBodyViewState.UNENCRYPTED,
            showInfo: true,
            infoLabel: "alt",
            infoIcon: expectedIcon,
            showDownload: false,
        });
    });

    it("shows export snapshot with export href", () => {
        const vm = createVm({
            forExport: true,
            showFileInfo: true,
            mxEvent: mkMediaEvent({ url: "https://server/export-file" }),
        });

        expect(vm.getSnapshot()).toMatchObject({
            state: FileBodyViewState.EXPORT,
            showInfo: true,
            infoLabel: "alt",
            infoHref: "https://server/export-file",
        });
    });

    it("downloads unencrypted placeholder content on info click", async () => {
        const blob = new Blob(["placeholder"], { type: "text/plain" });
        const vm = createVm({
            showFileInfo: true,
            mediaEventHelper: mkMediaEventHelper({ encrypted: false, blob, fileName: "placeholder.txt" }),
        });

        await vm.onInfoClick();

        expect(mockDownload).toHaveBeenCalledWith({
            blob,
            name: "placeholder.txt",
        });
    });

    it("decrypts encrypted content and downloads on iframe load", async () => {
        const blob = new Blob(["encrypted"], { type: "application/octet-stream" });
        const vm = createVm({
            mediaEventHelper: mkMediaEventHelper({ encrypted: true, blob, fileName: "encrypted.bin" }),
            mxEvent: mkMediaEvent({ file: { url: "mxc://server/file" } }),
        });

        await vm.onDownloadClick();

        expect(vm.getSnapshot().state).toBe(FileBodyViewState.ENCRYPTED);

        vm.onDownloadIframeLoad();

        expect(mockDownload).toHaveBeenCalledWith(
            expect.objectContaining({
                blob,
                name: "encrypted.bin",
                autoDownload: true,
                opts: expect.objectContaining({
                    textContent: expect.any(String),
                }),
            }),
        );
    });

    it("downloads unencrypted source as blob in onDownloadLinkClick", async () => {
        const blob = new Blob(["direct-download"], { type: "text/plain" });
        const vm = createVm({
            mediaEventHelper: mkMediaEventHelper({ encrypted: false, blob, fileName: "direct.txt" }),
            mxEvent: mkMediaEvent({ msgtype: "m.file", url: "https://server/direct.txt" }),
        });

        const click = vi.spyOn(HTMLAnchorElement.prototype, "click");
        vi.spyOn(URL, "createObjectURL");
        const event = {
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        } as any;

        vm.onDownloadLinkClick(event);
        await Promise.resolve();

        expect(event.preventDefault).toHaveBeenCalled();
        expect(event.stopPropagation).toHaveBeenCalled();
        expect(URL.createObjectURL).toHaveBeenCalledWith(blob);
        expect(click).toHaveBeenCalled();
    });

    it("shows decrypt error dialog when decrypt fails", async () => {
        const vm = createVm({
            mediaEventHelper: {
                media: { isEncrypted: true },
                sourceBlob: { value: Promise.reject(new Error("decrypt failed")) },
                fileName: "broken.bin",
            } as unknown as MediaEventHelper,
            mxEvent: mkMediaEvent({ file: { url: "mxc://server/file" } }),
        });
        const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
        const dialogSpy = vi.spyOn(Modal, "createDialog").mockReturnValue({ close: vi.fn() } as any);

        await vm.onDownloadClick();

        expect(warnSpy).toHaveBeenCalled();
        expect(dialogSpy).toHaveBeenCalledWith(
            ErrorDialog,
            expect.objectContaining({
                title: "Error",
                description: expect.stringMatching(/decrypt/i),
            }),
        );
        expect(vm.getSnapshot().state).toBe(FileBodyViewState.DECRYPTION_PENDING);
    });

    it("resets decrypted state when mxEvent changes", async () => {
        const vm = createVm({
            mediaEventHelper: mkMediaEventHelper({ encrypted: true }),
            mxEvent: mkMediaEvent({ file: { url: "mxc://server/file-a" } }),
        });

        await vm.onDownloadClick();
        expect(vm.getSnapshot().state).toBe(FileBodyViewState.ENCRYPTED);

        vm.setProps({
            mxEvent: mkMediaEvent({ body: "new", file: { url: "mxc://server/file-b" } }),
        });

        expect(vm.getSnapshot()).toMatchObject({
            state: FileBodyViewState.DECRYPTION_PENDING,
        });
    });

    it("keeps decrypted state when non-event props change", async () => {
        const vm = createVm({
            mediaEventHelper: mkMediaEventHelper({ encrypted: true }),
            mxEvent: mkMediaEvent({ file: { url: "mxc://server/file-a" } }),
        });

        await vm.onDownloadClick();
        expect(vm.getSnapshot().state).toBe(FileBodyViewState.ENCRYPTED);

        vm.setProps({
            timelineRenderingType: TimelineRenderingType.Thread,
        });

        expect(vm.getSnapshot()).toMatchObject({
            state: FileBodyViewState.ENCRYPTED,
            showDownload: false,
        });
    });

    it("uses filename-like downloadTitle in encrypted mode when showFileInfo is false", () => {
        const vm = createVm({
            showFileInfo: false,
            mediaEventHelper: mkMediaEventHelper({ encrypted: true }),
            mxEvent: mkMediaEvent({ body: "my-file.pdf", file: { url: "mxc://server/file" } }),
        });

        expect(vm.getSnapshot()).toMatchObject({
            state: FileBodyViewState.DECRYPTION_PENDING,
            downloadTitle: "my-file.pdf",
        });
    });

    it("hides download in thread rendering even when showFileInfo is false", () => {
        const vm = createVm({
            showFileInfo: false,
            timelineRenderingType: TimelineRenderingType.Thread,
        });

        expect(vm.getSnapshot()).toMatchObject({
            state: FileBodyViewState.UNENCRYPTED,
            showDownload: false,
        });
    });

    it("returns INVALID snapshot when content URL is missing", () => {
        const vm = createVm({
            mxEvent: mkMediaEvent({ url: undefined }),
            showFileInfo: true,
        });

        expect(vm.getSnapshot()).toMatchObject({
            state: FileBodyViewState.INVALID,
            showInfo: true,
            infoLabel: "alt",
            infoIcon: FileBodyViewInfoIcon.ATTACHMENT,
        });
    });

    it("does not download on info click when showFileInfo is false", async () => {
        const vm = createVm({ showFileInfo: false });

        await vm.onInfoClick();

        expect(mockDownload).not.toHaveBeenCalled();
    });

    it("keeps unencrypted snapshot when download is clicked without mediaEventHelper", async () => {
        const vm = createVm({
            mediaEventHelper: undefined,
            mxEvent: mkMediaEvent({ file: { url: "mxc://server/file" } }),
        });

        await vm.onDownloadClick();

        expect(vm.getSnapshot().state).toBe(FileBodyViewState.UNENCRYPTED);
    });

    describe("open in viewer", () => {
        const pdf = { info: { mimetype: "application/pdf" } };

        /** The lab flag is read by the view and handed in, so a test just sets it directly. */
        const createPdfVm = (
            overrides: Partial<ConstructorParameters<typeof FileBodyViewModel>[0]> = {},
        ): FileBodyViewModel => createVm({ documentPreviewsEnabled: true, ...overrides });

        it("does not offer the viewer while the lab is off", () => {
            const vm = createPdfVm({
                documentPreviewsEnabled: false,
                mxEvent: mkMediaEvent(pdf),
                showFileInfo: true,
                timelineRenderingType: TimelineRenderingType.Room,
            });

            expect(vm.getSnapshot().showOpen).toBe(false);
            expect(vm.getSnapshot().showInlineDownload).toBe(false);
        });

        it("offers the viewer for a PDF shown as a file in the timeline", () => {
            const vm = createPdfVm({
                mxEvent: mkMediaEvent(pdf),
                showFileInfo: true,
                timelineRenderingType: TimelineRenderingType.Room,
            });

            expect(vm.getSnapshot()).toMatchObject({ showOpen: true, openLabel: "Open PDF" });
        });

        it("offers the viewer for an encrypted PDF, which decrypts on open", () => {
            const vm = createPdfVm({
                mxEvent: mkMediaEvent({ ...pdf, file: { url: "mxc://server/file" } }),
                mediaEventHelper: mkMediaEventHelper({ encrypted: true }),
                showFileInfo: true,
                timelineRenderingType: TimelineRenderingType.Room,
            });

            expect(vm.getSnapshot()).toMatchObject({
                state: FileBodyViewState.DECRYPTION_PENDING,
                showOpen: true,
            });
        });

        it.each([
            ["a non-PDF mimetype", { info: { mimetype: "text/plain" } }],
            ["no mimetype at all", {}],
        ])("does not offer the viewer for %s", (_label, content) => {
            const vm = createPdfVm({
                mxEvent: mkMediaEvent(content),
                showFileInfo: true,
                timelineRenderingType: TimelineRenderingType.Room,
            });

            expect(vm.getSnapshot().showOpen).toBe(false);
        });

        it("does not offer the viewer in the download-only panels", () => {
            const vm = createPdfVm({ mxEvent: mkMediaEvent(pdf), showFileInfo: false });

            expect(vm.getSnapshot().showOpen).toBe(false);
        });

        it("does not offer the viewer in an export", () => {
            const vm = createPdfVm({ mxEvent: mkMediaEvent(pdf), showFileInfo: true, forExport: true });

            expect(vm.getSnapshot().showOpen).toBeUndefined();
        });

        it("does not offer the viewer without a media helper to fetch the bytes", () => {
            const vm = createPdfVm({ mxEvent: mkMediaEvent(pdf), mediaEventHelper: undefined, showFileInfo: true });

            expect(vm.getSnapshot().showOpen).toBe(false);
        });

        it("opens the viewer for its own event on click", () => {
            const mxEvent = mkMediaEvent(pdf);
            const vm = createPdfVm({ mxEvent, showFileInfo: true, timelineRenderingType: TimelineRenderingType.Room });

            vm.onOpenClick();

            expect(openDocumentViewer).toHaveBeenCalledWith(mxEvent);
        });

        describe("for Markdown", () => {
            const markdown = { body: "README.md", info: { mimetype: "text/markdown" } };

            it("offers the Markdown viewer while the lab is on", () => {
                const vm = createVm({
                    documentPreviewsEnabled: true,
                    mxEvent: mkMediaEvent(markdown),
                    showFileInfo: true,
                    timelineRenderingType: TimelineRenderingType.Room,
                });

                expect(vm.getSnapshot()).toMatchObject({ showOpen: true, openLabel: "Open Markdown" });
            });

            it("does not offer the Markdown viewer while the lab is off", () => {
                const vm = createVm({
                    documentPreviewsEnabled: false,
                    mxEvent: mkMediaEvent(markdown),
                    showFileInfo: true,
                    timelineRenderingType: TimelineRenderingType.Room,
                });

                expect(vm.getSnapshot().showOpen).toBe(false);
            });

            it("opens the Markdown viewer for its own event on click", () => {
                const mxEvent = mkMediaEvent(markdown);
                const vm = createVm({
                    documentPreviewsEnabled: true,
                    mxEvent,
                    showFileInfo: true,
                    timelineRenderingType: TimelineRenderingType.Room,
                });

                vm.onOpenClick();

                expect(openDocumentViewer).toHaveBeenCalledWith(mxEvent);
            });
        });
    });
    describe("agent artifacts", () => {
        const artifact = {
            body: "painel.html.txt",
            info: { mimetype: "text/plain" },
            ["org.voltdatalab.agent_artifact"]: { v: 1, kind: "html", name: "painel.html" },
        } as Parameters<typeof mkMediaEvent>[0];

        const createArtifactVm = (
            overrides: Partial<ConstructorParameters<typeof FileBodyViewModel>[0]> = {},
        ): FileBodyViewModel =>
            createVm({
                documentPreviewsEnabled: true,
                agentArtifactsEnabled: true,
                mxEvent: mkMediaEvent(artifact),
                showFileInfo: true,
                timelineRenderingType: TimelineRenderingType.Room,
                ...overrides,
            });

        it("does not offer the artifact viewer while its lab is off, whatever the document lab says", () => {
            const vm = createArtifactVm({ agentArtifactsEnabled: false });

            expect(vm.getSnapshot().showOpen).toBe(false);
        });

        it("offers the artifact viewer with its lab on, even with the document lab off", () => {
            const vm = createArtifactVm({ documentPreviewsEnabled: false });

            expect(vm.getSnapshot()).toMatchObject({ showOpen: true, openLabel: "Open artifact" });
        });

        it("asks before downloading, and downloads only when the user agrees", async () => {
            const vm = createArtifactVm();

            vi.mocked(confirmAgentArtifactDownload).mockResolvedValueOnce(false);
            await vm.onInfoClick();
            expect(confirmAgentArtifactDownload).toHaveBeenCalledOnce();
            expect(mockDownload).not.toHaveBeenCalled();

            vi.mocked(confirmAgentArtifactDownload).mockResolvedValueOnce(true);
            await vm.onInfoClick();
            expect(mockDownload).toHaveBeenCalledOnce();
        });

        it("asks before decrypting an encrypted artifact for download", async () => {
            const mediaEventHelper = mkMediaEventHelper({ encrypted: true });
            const vm = createArtifactVm({
                mediaEventHelper,
                mxEvent: mkMediaEvent({ ...artifact, file: { url: "mxc://server/painel" } }),
            });

            vi.mocked(confirmAgentArtifactDownload).mockResolvedValueOnce(false);
            await vm.onDownloadClick();
            expect(vm.getSnapshot().state).toBe(FileBodyViewState.DECRYPTION_PENDING);

            vi.mocked(confirmAgentArtifactDownload).mockResolvedValueOnce(true);
            await vm.onDownloadClick();
            expect(vm.getSnapshot().state).toBe(FileBodyViewState.ENCRYPTED);
        });

        it("offers the plain download without a link, so it cannot be saved around the confirmation", () => {
            const vm = createArtifactVm({ showFileInfo: false, timelineRenderingType: TimelineRenderingType.File });

            expect(vm.getSnapshot()).toMatchObject({ state: FileBodyViewState.UNENCRYPTED, downloadWithoutLink: true });
            expect(vm.getSnapshot().downloadHref).toBeUndefined();
        });

        it("keeps the plain download link while the lab is off", () => {
            const vm = createArtifactVm({
                agentArtifactsEnabled: false,
                showFileInfo: false,
                timelineRenderingType: TimelineRenderingType.File,
            });

            expect(vm.getSnapshot()).toMatchObject({ downloadHref: "https://server/file" });
            expect(vm.getSnapshot().downloadWithoutLink).toBeUndefined();
        });

        it("asks before following the plain download link", async () => {
            const vm = createArtifactVm({ showFileInfo: false, timelineRenderingType: TimelineRenderingType.File });
            const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
            const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as any;

            vi.mocked(confirmAgentArtifactDownload).mockResolvedValueOnce(false);
            vm.onDownloadLinkClick(event);
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(event.preventDefault).toHaveBeenCalled();
            expect(click).not.toHaveBeenCalled();

            vi.mocked(confirmAgentArtifactDownload).mockResolvedValueOnce(true);
            vm.onDownloadLinkClick(event);
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(click).toHaveBeenCalledOnce();
        });

        it("downloads without asking while the lab is off", async () => {
            const vm = createArtifactVm({ agentArtifactsEnabled: false });

            await vm.onInfoClick();

            expect(confirmAgentArtifactDownload).not.toHaveBeenCalled();
            expect(mockDownload).toHaveBeenCalledOnce();
        });
    });
});
