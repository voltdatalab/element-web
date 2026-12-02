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
 * not open in WebKit, and never on an Apple phone or tablet, whatever the browser or its engine. See
 * docs/usercontent.md.
 */
export type ArtifactEngine = "blink" | "gecko" | "other";

/**
 * Which engine runs this page, from what the engine exposes rather than from what its user agent string claims.
 * It fails closed: an engine is accepted only on two independent signals of its own and nothing of another's,
 * and anything ambiguous or contradictory is `other`.
 *
 * - Blink: User-Agent Client Hints whose brands name Chromium and nothing of WebKit, Safari or Apple (WebKit has
 *   `navigator.userAgentData` behind an internal setting, so the hints alone are not enough), and
 *   `navigator.deviceMemory`, which only Chromium-based browsers implement
 *   (https://developer.mozilla.org/docs/Web/API/Navigator/deviceMemory#browser_compatibility).
 * - Gecko: `window.mozInnerScreenX` (https://developer.mozilla.org/docs/Web/API/Window/mozInnerScreenX) and the
 *   prefixed `-moz-appearance`, which only Gecko keeps.
 * - Either is refused next to a signal of another engine: Gecko's, or WebKit's own `GestureEvent`, `window.safari`
 *   or `webkitConvertPointFromNodeToPage`.
 * - iOS and iPadOS are always `other`, including an iPad asking for desktop sites, which reports `MacIntel` with a
 *   touch screen. This goes by the platform, whatever the engine: Apple allows engines other than WebKit there in
 *   the EU (https://developer.apple.com/support/alternative-browser-engines/), and none has been checked.
 *
 * Self-contained, so that the security gate can run it in each browser as it is.
 */
export function artifactEngine(win: Window = window): ArtifactEngine {
    const nav = win.navigator as Navigator & {
        userAgentData?: { brands?: unknown; platform?: unknown };
        deviceMemory?: unknown;
    };
    const userAgent = typeof nav.userAgent === "string" ? nav.userAgent : "";
    const platform = typeof nav.platform === "string" ? nav.platform : "";
    const touchPoints = typeof nav.maxTouchPoints === "number" ? nav.maxTouchPoints : 0;

    const appleMobile =
        /^(iPhone|iPad|iPod)/.test(platform) ||
        (platform === "MacIntel" && touchPoints > 1) ||
        /\b(iPhone|iPad|iPod)\b/.test(userAgent) ||
        nav.userAgentData?.platform === "iOS" ||
        nav.userAgentData?.platform === "iPadOS";
    if (appleMobile) return "other";

    const brands = Array.isArray(nav.userAgentData?.brands) ? (nav.userAgentData.brands as unknown[]) : [];
    const brandNames = brands.map((entry) =>
        typeof entry === "object" && entry !== null && typeof (entry as { brand?: unknown }).brand === "string"
            ? (entry as { brand: string }).brand
            : "",
    );
    const blinkHints =
        brandNames.length > 0 &&
        brandNames.every((name) => name !== "") &&
        brandNames.includes("Chromium") &&
        !brandNames.some((name) => /webkit|safari|apple/i.test(name));
    const blinkNative = typeof nav.deviceMemory === "number";

    const css = (win as Window & { CSS?: typeof CSS }).CSS;
    const supports = (property: string, value: string): boolean =>
        typeof css?.supports === "function" && css.supports(property, value);
    const geckoWindow = "mozInnerScreenX" in win;
    const geckoCss = supports("-moz-appearance", "none");

    const webkit = "GestureEvent" in win || "safari" in win || "webkitConvertPointFromNodeToPage" in win;
    // Gecko has no client hints at all: their mere presence, even empty, is another engine's.
    const anyBlink = blinkHints || blinkNative || nav.userAgentData !== undefined;
    const anyGecko = geckoWindow || geckoCss;

    if (webkit) return "other";
    if (blinkHints && blinkNative && !anyGecko) return "blink";
    if (geckoWindow && geckoCss && !anyBlink) return "gecko";
    return "other";
}

/** Whether agent artifacts may open in this browser. */
export function canShowAgentArtifacts(win: Window = window): boolean {
    return artifactEngine(win) !== "other";
}
