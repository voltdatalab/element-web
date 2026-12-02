/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { installChildGuard } from "./childGuard";
import {
    type ArtifactHostMessage,
    type ArtifactUsercontentMessage,
    artifactScriptsRequested,
    parseArtifactHostMessage,
} from "./protocol";
import { themeStylesheet } from "./themeTokens";

/**
 * Runs in the agent artifact usercontent iframe. The app sends the artifact's HTML over postMessage (see
 * `protocol.ts`), and this page shows it in a frame of its own. That frame has no channel to the app, and
 * the policy below keeps it off the network. One iframe shows one artifact.
 *
 * Artifacts are static by default: HTML, CSS and SVG, with no script at all. Only when the app loads this page
 * with `?scripts=1` (the `feature_agent_artifacts_scripts` lab) may the artifact run scripts, and that mode has
 * known leaks (see `docs/usercontent.md`). The mode is fixed when the page starts, before anything else happens.
 */

/**
 * Applied from script once the bundle has loaded, and before the artifact's frame exists: a `srcdoc` frame
 * inherits its parent's policy when it is created, so this policy is the artifact's too.
 *
 * Without scripts, `script-src 'none'`: this page's own script has already run when the policy goes in, and
 * nothing in this document or the artifact's may run after it (`'self'` would not do, since it means nothing
 * for an opaque origin and WebKit refuses the page's own scripts under it). With scripts, inline scripts are
 * allowed for the artifact, the only thing that has any. `frame-src` keeps the artifact's frame from navigating
 * anywhere, though it does not stop `srcdoc` (see `childGuard.ts`).
 */
export function artifactContentSecurityPolicy(scripts: boolean): string {
    return [
        "default-src 'none'",
        scripts ? "script-src 'unsafe-inline'" : "script-src 'none'",
        "style-src 'unsafe-inline'",
        "img-src data: blob:",
        "font-src data:",
        "media-src data:",
        "connect-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
        "frame-src 'none'",
    ].join("; ");
}

/**
 * The artifact's frame gets no capability at all without scripts, and only scripts with them: never same
 * origin, forms, popups, modals or navigation of the page around it.
 */
export function artifactFrameSandbox(scripts: boolean): string {
    return scripts ? "allow-scripts" : "";
}

/** Powerful features the artifact's frame has no use for, refused outright. */
export const ARTIFACT_FRAME_PERMISSIONS = [
    "camera",
    "microphone",
    "geolocation",
    "display-capture",
    "clipboard-read",
    "clipboard-write",
    "payment",
    "publickey-credentials-get",
    "usb",
    "serial",
    "hid",
    "bluetooth",
]
    .map((feature) => `${feature} 'none'`)
    .join("; ");

/** Elements that would load a document of their own, and `<link>`; see `childGuard.ts`. */
const BLOCKED_SELECTOR = "iframe, frame, frameset, object, embed, portal, fencedframe, link";

/** `base-uri 'none'` already ignores it; taken out so that no relative URL ever resolves elsewhere. */
const BASE_SELECTOR = "base";

/**
 * A refresh is a navigation, and Chromium resolves and connects to the host of a navigation before the policy
 * refuses it. Only the markup's own can be taken out: one inserted by script is acted on as it is inserted.
 */
const isRefresh = (element: Element): boolean => element.getAttribute("http-equiv")?.trim().toLowerCase() === "refresh";

/**
 * Links are inert; only in-page targets and script URLs keep their `href`. A frame's `srcdoc` document resolves
 * URLs against its parent's address, so a bare `#fragment` would navigate the frame to the target page, which
 * the policy refuses; it is written out as `about:srcdoc#fragment`, which stays in the page. See `childGuard.ts`.
 */
const LINK_SELECTOR = "a, area";
const KEPT_HREF = /^\s*(about:srcdoc#|javascript:)/i;
const FRAGMENT_HREF = /^\s*#/;

/** What a link may point at: `null` for anywhere outside the page. */
function linkTarget(value: string): string | null {
    if (FRAGMENT_HREF.test(value)) return `about:srcdoc${value.trim()}`;
    return KEPT_HREF.test(value) ? value : null;
}

/** Attributes that make the parser turn a `<template>` into a shadow root. */
const SHADOW_ROOT_ATTRIBUTES = ["shadowrootmode", "shadowroot", "shadowrootclonable", "shadowrootdelegatesfocus"];

export function installContentSecurityPolicy(document: Document, scripts: boolean): void {
    const meta = document.createElement("meta");
    meta.httpEquiv = "Content-Security-Policy";
    meta.content = artifactContentSecurityPolicy(scripts);
    document.head.append(meta);
}

function disarm(root: ParentNode): void {
    for (const element of Array.from(root.querySelectorAll(`${BLOCKED_SELECTOR}, ${BASE_SELECTOR}`))) {
        element.remove();
    }

    for (const meta of Array.from(root.querySelectorAll("meta[http-equiv]"))) {
        if (isRefresh(meta)) meta.remove();
    }

    for (const link of Array.from(root.querySelectorAll(LINK_SELECTOR))) {
        for (const name of link.getAttributeNames()) {
            const localName = name.slice(name.lastIndexOf(":") + 1);
            const value = link.getAttribute(name)!;
            const target = localName === "href" ? linkTarget(value) : value;
            if (localName === "ping" || target === null) {
                link.removeAttribute(name);
            } else if (target !== value) {
                link.setAttribute(name, target);
            }
        }
    }

    for (const template of Array.from(root.querySelectorAll("template"))) {
        for (const attribute of SHADOW_ROOT_ATTRIBUTES) template.removeAttribute(attribute);
        disarm(template.content);
    }
}

/**
 * The artifact's markup without nested frames, `<link>`s, `<base>`, refreshes, outbound link targets or
 * declarative shadow roots. This holds with or without scripts: none of these needs one to reach the network.
 * With scripts, the frame's guard does the same as markup is inserted, but could not see into a shadow root
 * once parsed. Parsing here is inert: this page's policy forbids every load, and parsed scripts never run.
 */
export function sanitizeArtifactHtml(html: string, parser: DOMParser = new DOMParser()): string {
    const parsed = parser.parseFromString(html, "text/html");
    disarm(parsed);
    return parsed.documentElement.outerHTML;
}

/**
 * The `srcdoc` for the artifact's frame: DNS prefetching off, the policy again (in case a browser does not
 * carry it over) and the theme tokens, all ahead of the artifact's own markup. With scripts, the guard goes
 * there too; if it fails, the frame stops parsing before the artifact's markup is reached.
 */
export function buildArtifactDocument(html: string, theme: ArtifactHostMessage["theme"], scripts: boolean): string {
    const guard = scripts
        ? `<script>try { (${installChildGuard.toString()})(window); } catch (error) { window.stop(); throw error; }</script>`
        : "";
    return (
        "<!doctype html>" +
        // Turned off before anything could ask for it, after which a page cannot turn it back on.
        '<meta http-equiv="x-dns-prefetch-control" content="off">' +
        `<meta http-equiv="Content-Security-Policy" content="${artifactContentSecurityPolicy(scripts)}">` +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        `<style>${themeStylesheet(theme)}</style>` +
        guard +
        sanitizeArtifactHtml(html)
    );
}

function createArtifactFrame(document: Document, message: ArtifactHostMessage, scripts: boolean): HTMLIFrameElement {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", artifactFrameSandbox(scripts));
    frame.setAttribute("allow", ARTIFACT_FRAME_PERMISSIONS);
    frame.referrerPolicy = "no-referrer";
    frame.title = "Artifact";
    Object.assign(frame.style, { display: "block", width: "100%", height: "100%", border: "0" });
    frame.srcdoc = buildArtifactDocument(message.html, message.theme, scripts);
    return frame;
}

export interface ArtifactUsercontentOptions {
    /** Defaults to the global window. */
    win?: Window;
}

/** Lock the iframe down, then wait for the app to send an artifact. */
export function startArtifactUsercontent({ win = window }: ArtifactUsercontentOptions = {}): void {
    // Decided once, from the address the app gave this page, before anything else.
    const scripts = artifactScriptsRequested(win.location.search);
    installContentSecurityPolicy(win.document, scripts);

    // Opened directly rather than embedded.
    if (win.parent === win) return;

    const { documentElement, body } = win.document;
    Object.assign(documentElement.style, { height: "100%" });
    Object.assign(body.style, { height: "100%", margin: "0", overflow: "hidden" });

    // A private channel: the app gets one end, and everything after `ready` travels over it.
    const { port1: port, port2 } = new MessageChannel();
    const post = (message: ArtifactUsercontentMessage): void => port.postMessage(message);

    let started = false;

    port.onmessage = (event: MessageEvent): void => {
        const message = parseArtifactHostMessage(event.data);
        // One artifact per iframe: a second `load` is ignored, even after a failed first one.
        if (!message || started) return;
        started = true;

        try {
            const frame = createArtifactFrame(win.document, message, scripts);
            frame.addEventListener("load", () => post({ type: "loaded" }), { once: true });
            body.append(frame);
        } catch (error) {
            post({
                type: "error",
                message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
            });
        }
    };

    // The app tears the iframe down when it is done.
    win.addEventListener("pagehide", () => port.close());

    // Only the origin this page was served by may receive the port.
    const ready: ArtifactUsercontentMessage = { type: "ready" };
    win.parent.postMessage(ready, win.location.origin, [port2]);
}
