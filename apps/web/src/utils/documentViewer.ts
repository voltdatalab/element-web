/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { type ComponentType, lazy } from "react";
import { type MatrixEvent } from "matrix-js-sdk/src/matrix";
import { type MediaEventContent } from "matrix-js-sdk/src/types";

import { type DocumentMedia } from "../@types/document-viewer";
import { _t } from "../languageHandler";
import { MediaEventHelper } from "./MediaEventHelper";
import { isPdfEvent } from "./pdfViewer";
import { isMarkdownEvent } from "./markdownViewer";
import { agentArtifactName, isAgentArtifactEvent } from "./agentArtifact";
import SettingsStore from "../settings/SettingsStore";
import defaultDispatcher from "../dispatcher/dispatcher";
import { Action } from "../dispatcher/actions";
import { type OpenDocumentViewerPayload } from "../dispatcher/payloads/OpenDocumentViewerPayload";

/** The props every document viewer component takes. */
export interface DocumentViewerProps {
    media: DocumentMedia;
    /** The event the attachment came with, for viewers that show who sent it. */
    mxEvent?: MatrixEvent;
}

/** The labs the viewers sit behind, and whether each is on. */
export interface DocumentViewerLabs {
    /** `feature_pdf_viewer`: the PDF and Markdown viewers. */
    documentPreviews: boolean;
    /** `feature_agent_artifacts`: the agent artifact viewer. */
    agentArtifacts: boolean;
}

/** The labs as the settings have them now. */
export function enabledDocumentViewerLabs(): DocumentViewerLabs {
    return {
        documentPreviews: SettingsStore.getValue("feature_pdf_viewer"),
        agentArtifacts: SettingsStore.getValue("feature_agent_artifacts"),
    };
}

/** A viewer for one kind of attachment, shown in the right panel. */
export interface DocumentViewer {
    /** The lab this viewer sits behind; it opens nothing while that is off. */
    lab: keyof DocumentViewerLabs;
    /** Whether this viewer can open the event's attachment. */
    matches: (mxEvent: MatrixEvent) => boolean;
    /** The name to show for the attachment, when the viewer knows better than the file name. */
    displayName?: (mxEvent: MatrixEvent) => string | undefined;
    /** Label for the timeline action that opens the viewer, in the current language. */
    openLabel: () => string;
    /**
     * Renders the attachment. Loaded on first use, so that a viewer's dependencies stay out of the
     * bundle until someone opens a file it handles.
     */
    Component: ComponentType<DocumentViewerProps>;
}

/** Code split a viewer component, typed against the props every viewer takes. */
function lazyViewer(load: () => Promise<ComponentType<DocumentViewerProps>>): ComponentType<DocumentViewerProps> {
    return lazy(() => load().then((Component) => ({ default: Component })));
}

/**
 * The viewers, in the order they are tried: the first whose `matches` accepts an event opens it.
 * Supporting another format is a matter of adding an entry here.
 */
const DOCUMENT_VIEWERS: readonly DocumentViewer[] = [
    // First: an artifact is sent as plain text, and must never fall through to a viewer that would treat it
    // as a document.
    {
        lab: "agentArtifacts",
        matches: isAgentArtifactEvent,
        displayName: agentArtifactName,
        openLabel: () => _t("artifact_viewer|open"),
        Component: lazyViewer(() =>
            import("../components/views/right_panel/ArtifactViewer").then((module) => module.ArtifactViewer),
        ),
    },
    {
        lab: "documentPreviews",
        matches: isPdfEvent,
        openLabel: () => _t("pdf_viewer|open"),
        Component: lazyViewer(() =>
            import("../components/views/right_panel/PdfViewer").then((module) => module.PdfViewer),
        ),
    },
    {
        lab: "documentPreviews",
        matches: isMarkdownEvent,
        openLabel: () => _t("markdown_viewer|open"),
        Component: lazyViewer(() =>
            import("../components/views/right_panel/MarkdownViewer").then((module) => module.MarkdownViewer),
        ),
    },
];

/**
 * The viewer, if any, that can open this event's attachment with the given labs on. An event a viewer behind
 * a lab that is off would match opens in no other viewer.
 */
export function documentViewerForEvent(
    mxEvent: MatrixEvent,
    labs: DocumentViewerLabs = enabledDocumentViewerLabs(),
): DocumentViewer | undefined {
    const viewer = DOCUMENT_VIEWERS.find((candidate) => candidate.matches(mxEvent));
    return viewer && labs[viewer.lab] ? viewer : undefined;
}

/**
 * Adapt an event's media to the handle a viewer wants, if some viewer can open it. `sourceBlob`
 * decrypts transparently, so the viewer never has to know whether the room is encrypted.
 */
export function documentMediaForEvent(
    mxEvent: MatrixEvent,
    helper?: MediaEventHelper,
    labs?: DocumentViewerLabs,
): DocumentMedia | undefined {
    const viewer = documentViewerForEvent(mxEvent, labs);
    if (!viewer) return;

    const mediaEventHelper = helper ?? new MediaEventHelper(mxEvent);
    const size = mxEvent.getContent<MediaEventContent>().info?.size;

    return {
        uri: mediaEventHelper.media.srcMxc,
        name: viewer.displayName?.(mxEvent) ?? mediaEventHelper.fileName,
        size: typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : undefined,
        blob: () => mediaEventHelper.sourceBlob.value,
    };
}

/**
 * Open the given event's attachment in the right panel of the room it belongs to. The card picks the
 * viewer with {@link documentViewerForEvent}.
 *
 * Dispatched rather than calling RightPanelStore directly: this module is reached from the message
 * body view models, and the store leads back round to the message bodies via SDKContextClass.
 */
export function openDocumentViewer(mxEvent: MatrixEvent): void {
    defaultDispatcher.dispatch<OpenDocumentViewerPayload>({
        action: Action.OpenDocumentViewer,
        event: mxEvent,
    });
}
