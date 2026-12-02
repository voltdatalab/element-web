/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import React, { type JSX, useEffect, useRef, useState } from "react";
import { logger } from "matrix-js-sdk/src/logger";
import { ArtifactViewerView, type ArtifactViewerStatus } from "@element-hq/web-shared-components";

import { type DocumentViewerProps } from "../../../utils/documentViewer";
import {
    ARTIFACT_IFRAME_SANDBOX,
    ARTIFACT_SCRIPTS_QUERY,
    type ArtifactHostMessage,
    type ArtifactTheme,
    MAX_ARTIFACT_HTML_LENGTH,
    parseArtifactUsercontentMessage,
} from "../../../usercontent/artifact/protocol";
import { useTheme } from "../../../hooks/useTheme";
import { useSettingValue } from "../../../hooks/useSettings";
import { getCustomTheme } from "../../../theme";
import { _t } from "../../../languageHandler";
import { canShowAgentArtifacts } from "../../../utils/agentArtifactEngine";

const loggerArtifact = logger.getChild("ArtifactViewer");

/** Served relative to the app; see the webpack config. */
export const ARTIFACT_USERCONTENT_URL = "usercontent/artifact/";

/** The target's address: static artifacts, unless the scripts lab asks for scripts. */
export function artifactUsercontentUrl(scripts: boolean): string {
    return scripts ? `${ARTIFACT_USERCONTENT_URL}${ARTIFACT_SCRIPTS_QUERY}` : ARTIFACT_USERCONTENT_URL;
}

/** The agent writes at most 64 KiB; anything bigger did not come from it. */
export const MAX_ARTIFACT_BYTES = 64 * 1024;

/** Whether Element is showing a light or a dark theme, for the artifact's theme tokens. */
export function artifactThemeFor(effectiveTheme: string): ArtifactTheme {
    if (effectiveTheme.startsWith("custom-")) {
        try {
            return getCustomTheme(effectiveTheme.slice("custom-".length)).is_dark ? "dark" : "light";
        } catch {
            return "light";
        }
    }
    return effectiveTheme.startsWith("dark") ? "dark" : "light";
}

/**
 * Shows an agent's HTML artifact in the right panel. The artifact runs in the `usercontent/artifact/` iframe,
 * inside a frame of its own with no scripts (unless the scripts lab is on), no network and no way to talk back (see `src/usercontent/artifact/` and
 * `docs/usercontent.md`); this side fetches, decrypts and checks the attachment, hands it over once, and puts
 * a notice above it that the artifact cannot reach.
 */
export function ArtifactViewer({ media, mxEvent }: DocumentViewerProps): JSX.Element {
    const iframeRef = useRef<HTMLIFrameElement>(null);
    const [status, setStatus] = useState<ArtifactViewerStatus>("loading");
    const theme = artifactThemeFor(useTheme().effectiveTheme);
    // Off unless both labs are on: the setting's controller forces it off without `feature_agent_artifacts`.
    const scripts = useSettingValue("feature_agent_artifacts_scripts");
    // Only in engines the security gate has proved; elsewhere the attachment is never fetched or shown here.
    const [supported] = useState(() => canShowAgentArtifacts());
    const agentName = mxEvent?.sender?.name ?? mxEvent?.getSender() ?? "";

    useEffect(() => {
        const iframe = iframeRef.current;
        if (!supported || !iframe) return;

        setStatus("loading");

        let disposed = false;
        let port: MessagePort | undefined;

        const fail = (error: unknown): void => {
            if (disposed) return;

            loggerArtifact.error("Unable to show artifact", error);
            setStatus("error");
        };

        const loadArtifact = async (): Promise<void> => {
            // The declared size is the sender's claim, but a claim big enough to refuse saves the download.
            if (media.size !== undefined && media.size > MAX_ARTIFACT_BYTES) {
                throw new Error("Artifact is too large");
            }

            const blob = await media.blob();
            if (blob.size === 0) throw new Error("Artifact is empty");
            if (blob.size > MAX_ARTIFACT_BYTES) throw new Error("Artifact is too large");

            // The agent writes UTF-8; anything else was not written by it.
            const html = new TextDecoder("utf-8", { fatal: true }).decode(await blob.arrayBuffer());
            if (html.includes("\0") || html.length > MAX_ARTIFACT_HTML_LENGTH) {
                throw new Error("Artifact is not an HTML file");
            }

            if (disposed) return;

            const message: ArtifactHostMessage = { type: "load", html, theme };
            port?.postMessage(message);
        };

        const onPortMessage = (event: MessageEvent): void => {
            if (disposed) return;

            const message = parseArtifactUsercontentMessage(event.data);
            if (!message) return;

            switch (message.type) {
                case "ready":
                    break;
                case "loaded":
                    setStatus("ready");
                    break;
                case "error":
                    fail(new Error(message.message));
                    break;
            }
        };

        // The iframe posts `ready` to this window with its end of a MessageChannel; nothing else is accepted here.
        const onWindowMessage = (event: MessageEvent): void => {
            // Only our iframe, and only with the "null" origin a sandboxed iframe has. The artifact itself is
            // in a frame further down, so it can post to this window but never as our iframe.
            if (disposed || event.source !== iframe.contentWindow || event.origin !== "null") return;

            const received = event.ports[0];
            if (parseArtifactUsercontentMessage(event.data)?.type !== "ready" || !received) return;

            // A second `ready` means the iframe reloaded itself; it does not get the artifact again.
            if (port) return;
            port = received;
            received.onmessage = onPortMessage;
            void loadArtifact().catch(fail);
        };

        // Listen before setting `src` so `ready` cannot be missed.
        window.addEventListener("message", onWindowMessage);
        iframe.src = artifactUsercontentUrl(scripts);

        return () => {
            disposed = true;
            window.removeEventListener("message", onWindowMessage);
            port?.close();
        };
    }, [media, theme, scripts, supported]);

    if (!supported) {
        return <ArtifactViewerView status="ready" agentName={agentName} unsupported />;
    }

    return (
        <ArtifactViewerView status={status} agentName={agentName}>
            {/* Keyed so that a new artifact, theme or mode gets a fresh iframe. `src` is set by the effect above. */}
            <iframe
                key={`${media.uri}:${theme}:${scripts}`}
                ref={iframeRef}
                className="mx_ArtifactViewer_iframe"
                data-testid="artifact-iframe"
                sandbox={ARTIFACT_IFRAME_SANDBOX}
                title={media.name ?? _t("artifact_viewer|title")}
            />
        </ArtifactViewerView>
    );
}
