/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import React from "react";
import {
    _t,
    attachmentIcon,
    type MediaPreviewEntryButton,
    type MediaPreviewGroupSnapshot,
} from "@element-hq/web-shared-components";
import { MediaPreviewGroupViewModel } from "./MediaPreviewGroupViewModel";
import { type MatrixEvent } from "matrix-js-sdk/src/matrix";
import { type MediaEventHelper } from "../../utils/MediaEventHelper";
import { DownloadIcon, ExpandIcon } from "@vector-im/compound-design-tokens/assets/web/icons";
import { type MediaEventContent } from "matrix-js-sdk/src/types";
import { FileDownloader } from "../../utils/FileDownloader";
import { fileSize } from "../../utils/FileUtils";
import { type DocumentViewerLabs, documentViewerForEvent, openDocumentViewer } from "../../utils/documentViewer";
import { isAgentArtifactEvent } from "../../utils/agentArtifact";
import { confirmAgentArtifactDownload } from "../../utils/confirmAgentArtifactDownload";

export class MBodyTileViewModel extends MediaPreviewGroupViewModel {
    private readonly mxEvent: MatrixEvent;
    private readonly mediaEventHelper: MediaEventHelper;
    private labs: DocumentViewerLabs;

    public constructor(
        mxEvent: MatrixEvent,
        mediaEventHelper: MediaEventHelper,
        documentPreviewsEnabled = false,
        agentArtifactsEnabled = false,
    ) {
        const labs = { documentPreviews: documentPreviewsEnabled, agentArtifacts: agentArtifactsEnabled };
        super(MBodyTileViewModel.buildSnapshot(mxEvent, mediaEventHelper, labs));
        this.mxEvent = mxEvent;
        this.mediaEventHelper = mediaEventHelper;
        this.labs = labs;
    }

    /**
     * Re-derive the tile for a new value of the document previews lab. The setting can be toggled while
     * the tile is already on screen, so the entry has to be rebuilt rather than only built on construction.
     *
     * @param documentPreviewsEnabled Whether the document previews lab is currently enabled.
     */
    public setDocumentPreviewsEnabled(documentPreviewsEnabled: boolean): void {
        this.setLabs({ ...this.labs, documentPreviews: documentPreviewsEnabled });
    }

    /**
     * Re-derive the tile for a new value of the agent artifacts lab, which can also be toggled while the tile is
     * on screen.
     *
     * @param agentArtifactsEnabled Whether the agent artifacts lab is currently enabled.
     */
    public setAgentArtifactsEnabled(agentArtifactsEnabled: boolean): void {
        this.setLabs({ ...this.labs, agentArtifacts: agentArtifactsEnabled });
    }

    private setLabs(labs: DocumentViewerLabs): void {
        this.labs = labs;
        this.setProps(MBodyTileViewModel.buildSnapshot(this.mxEvent, this.mediaEventHelper, labs));
    }

    private static buildSnapshot(
        mxEvent: MatrixEvent,
        mediaEventHelper: MediaEventHelper,
        labs: DocumentViewerLabs,
    ): MediaPreviewGroupSnapshot {
        const downloader = new FileDownloader();
        const content = mxEvent.getContent<MediaEventContent>();
        const size = content.info?.size;
        // Behind the same labs as the legacy file body's viewers.
        const viewer = documentViewerForEvent(mxEvent, labs);
        // With the artifacts lab on, an artifact is code the user is about to take out of the viewer's sandbox.
        const confirmDownload = labs.agentArtifacts && isAgentArtifactEvent(mxEvent);
        // includes the download buttonn if mediaEventHelper is not undefined
        const buttons: MediaPreviewEntryButton[] | undefined = mediaEventHelper && [
            ...(viewer
                ? [{ label: viewer.openLabel(), icon: <ExpandIcon />, onClick: () => openDocumentViewer(mxEvent) }]
                : []),
            {
                label: _t("action|download"),
                icon: <DownloadIcon />,
                onClick: async () => {
                    if (confirmDownload && !(await confirmAgentArtifactDownload())) return;
                    await downloader.download({
                        blob: await mediaEventHelper.sourceBlob.value, // decrypts transparently if E2EE
                        name: mediaEventHelper.fileName || _t("common|attachment"),
                    });
                },
            },
        ];

        return {
            entries: [
                {
                    id: mxEvent.getId()!,
                    type: "text",
                    header: mediaEventHelper.fileName,
                    body: size === undefined ? _t("timeline|m.file|size_unknown") : fileSize(size),
                    buttons,
                    ...attachmentIcon(content.info?.mimetype),
                },
            ],
        } satisfies MediaPreviewGroupSnapshot;
    }
}
