/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/**
 * The browser engines agent artifacts have been checked against, and only those.
 *
 * The security gate (`apps/web/playwright/artifact-gate/`) proves its results in Blink and Gecko. It cannot in
 * WebKit: Playwright's WebKit makes no DNS prefetch, while Safari does on macOS and, since version 26, on iOS and
 * iPadOS, so a control that shows the channel is missing there. Until one runs against real Safari, artifacts do
 * not open in WebKit, which is every browser on iOS and iPadOS too, whatever its name. See docs/usercontent.md.
 */
export type ArtifactEngine = "blink" | "gecko" | "other";

/**
 * Which engine runs this page, from what the engine exposes rather than from what its user agent string claims,
 * and failing closed: anything that is not positively Blink or Gecko is `other`.
 *
 * Self-contained, so that the security gate can run it in each browser as it is.
 */
export function artifactEngine(win: Window = window): ArtifactEngine {
    const nav = win.navigator as Navigator & { userAgentData?: { brands?: unknown } };
    // User-Agent Client Hints are implemented by Blink alone; WebKit (every iOS browser included) and Gecko have
    // none. They are only exposed to secure contexts, which Element always is outside development.
    if (nav.userAgentData && Array.isArray(nav.userAgentData.brands)) return "blink";

    // Gecko alone keeps these: a window property and its prefixed `appearance`.
    const css = (win as Window & { CSS?: typeof CSS }).CSS;
    if ("mozInnerScreenX" in win && typeof css?.supports === "function" && css.supports("-moz-appearance", "none")) {
        return "gecko";
    }

    return "other";
}

/** Whether agent artifacts may open in this browser. */
export function canShowAgentArtifacts(win: Window = window): boolean {
    return artifactEngine(win) !== "other";
}
