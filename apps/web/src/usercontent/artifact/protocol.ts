/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/**
 * The protocol between the app and the agent artifact usercontent iframe. The iframe posts `ready` to its
 * parent with one end of a MessageChannel; everything else travels over that channel. The artifact itself
 * runs in a further iframe that never gets the channel, so it cannot talk to the app at all. Neither side
 * trusts the other: each message is parsed before use.
 */

/**
 * How the app embeds this target. No `allow-same-origin`, so the iframe has an opaque origin, and nothing else
 * either: no popups, forms, modals or navigation of the app.
 */
export const ARTIFACT_IFRAME_SANDBOX = "allow-scripts";

/**
 * Query the app adds to the target's address to let the artifact run scripts (`feature_agent_artifacts_scripts`).
 * Without it, which is the default, the artifact is static HTML and CSS.
 */
export const ARTIFACT_SCRIPTS_QUERY = "?scripts=1";

/** Whether the target's address asks for scripts. Anything but exactly `scripts=1` means no. */
export function artifactScriptsRequested(search: string): boolean {
    return new URLSearchParams(search).get("scripts") === "1";
}

/** The colour scheme the artifact's theme tokens follow. */
export type ArtifactTheme = "light" | "dark";

/**
 * Cap on the artifact, in UTF-16 code units. The agent writes at most 64 KiB of UTF-8, which never decodes
 * to more code units than it has bytes.
 */
export const MAX_ARTIFACT_HTML_LENGTH = 64 * 1024;

/** Messages the app sends to the iframe: the artifact, once. */
export type ArtifactHostMessage = { type: "load"; html: string; theme: ArtifactTheme };

/** Messages the iframe sends to the app. */
export type ArtifactUsercontentMessage =
    /** Listening. Carries the app's end of the channel in `event.ports`. */
    | { type: "ready" }
    /** The artifact's frame has loaded. */
    | { type: "loaded" }
    /** For the log, not the reader. */
    | { type: "error"; message: string };

/** Cap on an error message from the iframe. */
export const MAX_ERROR_MESSAGE_LENGTH = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function isArtifactTheme(value: unknown): value is ArtifactTheme {
    return value === "light" || value === "dark";
}

/** Parse a message received by the iframe; `undefined` if malformed. */
export function parseArtifactHostMessage(data: unknown): ArtifactHostMessage | undefined {
    if (!isRecord(data) || data.type !== "load") return;
    if (typeof data.html !== "string" || data.html.length > MAX_ARTIFACT_HTML_LENGTH) return;
    if (!isArtifactTheme(data.theme)) return;

    return { type: "load", html: data.html, theme: data.theme };
}

/** Parse a message received by the app; `undefined` if malformed. Only known fields are copied out. */
export function parseArtifactUsercontentMessage(data: unknown): ArtifactUsercontentMessage | undefined {
    if (!isRecord(data)) return;

    switch (data.type) {
        case "ready":
            return { type: "ready" };
        case "loaded":
            return { type: "loaded" };
        case "error":
            if (typeof data.message !== "string") return;
            return { type: "error", message: data.message.slice(0, MAX_ERROR_MESSAGE_LENGTH) };
    }
}
