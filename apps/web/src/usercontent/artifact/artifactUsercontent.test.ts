/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    artifactContentSecurityPolicy,
    artifactFrameSandbox,
    buildArtifactDocument,
    sanitizeArtifactHtml,
    startArtifactUsercontent,
} from "./artifactUsercontent";
import { type ArtifactUsercontentMessage } from "./protocol";

const ORIGIN = "https://element.example";

/** The test environment's channel would deliver asynchronously; this one is inspected directly. */
class MockMessageChannel {
    public static instances: MockMessageChannel[] = [];
    public readonly port1 = {
        postMessage: vi.fn(),
        close: vi.fn(),
        onmessage: null as ((e: MessageEvent) => void) | null,
    };
    public readonly port2 = { name: "app end" };

    public constructor() {
        MockMessageChannel.instances.push(this);
    }
}

interface FakeIframe {
    win: Window;
    parent: { postMessage: ReturnType<typeof vi.fn> };
    receive: (data: unknown) => void;
    posted: () => ArtifactUsercontentMessage[];
    listeners: Map<string, () => void>;
}

function fakeIframe({ embedded = true, search = "" }: { embedded?: boolean; search?: string } = {}): FakeIframe {
    document.head.replaceChildren();
    document.body.replaceChildren();

    const parent = { postMessage: vi.fn() };
    const listeners = new Map<string, () => void>();
    const win = {
        document,
        location: { origin: ORIGIN, search },
        parent: undefined as unknown,
        addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    };
    win.parent = embedded ? parent : win;

    const channel = (): MockMessageChannel => MockMessageChannel.instances.at(-1)!;

    return {
        win: win as unknown as Window,
        parent,
        receive: (data) => channel().port1.onmessage?.({ data } as MessageEvent),
        posted: () => channel().port1.postMessage.mock.calls.map(([message]) => message),
        listeners,
    };
}

const STATIC_POLICY = artifactContentSecurityPolicy(false);
const SCRIPTS_POLICY = artifactContentSecurityPolicy(true);

const policyMeta = (): HTMLMetaElement | null =>
    document.head.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]');

describe("artifact usercontent", () => {
    beforeEach(() => {
        MockMessageChannel.instances = [];
        vi.stubGlobal("MessageChannel", MockMessageChannel);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    describe("policy", () => {
        const directives = (policy: string): string[] => policy.split(";").map((directive) => directive.trim());
        const offline = [
            "default-src 'none'",
            "style-src 'unsafe-inline'",
            "img-src data: blob:",
            "connect-src 'none'",
            "form-action 'none'",
            "base-uri 'none'",
            "frame-src 'none'",
        ];

        it("keeps a static artifact off the network and forbids every script", () => {
            expect(directives(STATIC_POLICY)).toEqual(expect.arrayContaining([...offline, "script-src 'none'"]));
            expect(STATIC_POLICY).not.toMatch(/script-src[^;]*unsafe/);
        });

        it("allows inline scripts only in the scripts mode", () => {
            expect(directives(SCRIPTS_POLICY)).toEqual(
                expect.arrayContaining([...offline, "script-src 'unsafe-inline'"]),
            );
        });

        it.each([STATIC_POLICY, SCRIPTS_POLICY])("names no remote source: %s", (policy) => {
            // 'self' means nothing for an opaque origin, and no remote source belongs here.
            expect(policy).not.toMatch(/'self'|https?:|\*/);
        });

        it("gives a static artifact's frame no capability, and the scripts mode scripts only", () => {
            expect(artifactFrameSandbox(false)).toBe("");
            expect(artifactFrameSandbox(true)).toBe("allow-scripts");
        });
    });

    describe("startup", () => {
        it("locks the iframe down before saying it is ready", () => {
            const iframe = fakeIframe();
            iframe.parent.postMessage.mockImplementation(() => {
                expect(policyMeta()?.content).toBe(STATIC_POLICY);
            });

            startArtifactUsercontent({ win: iframe.win });

            // `ready` carries the app's end of the channel, addressed to the app's origin and nobody else's.
            expect(iframe.parent.postMessage).toHaveBeenCalledExactlyOnceWith({ type: "ready" }, ORIGIN, [
                MockMessageChannel.instances[0].port2,
            ]);
            expect(document.querySelector("iframe")).toBeNull();
        });

        it.each([
            ["", STATIC_POLICY],
            ["?scripts=0", STATIC_POLICY],
            ["?scripts=true", STATIC_POLICY],
            ["?scripts=1", SCRIPTS_POLICY],
        ])("takes the mode from its address %j", (search, policy) => {
            startArtifactUsercontent({ win: fakeIframe({ search }).win });

            expect(document.head.querySelectorAll('meta[http-equiv="Content-Security-Policy"]')).toHaveLength(1);
            expect(policyMeta()?.content).toBe(policy);
        });

        it("does nothing but lock down when opened directly", () => {
            const iframe = fakeIframe({ embedded: false });

            startArtifactUsercontent({ win: iframe.win });

            expect(policyMeta()).not.toBeNull();
            expect(iframe.parent.postMessage).not.toHaveBeenCalled();
            expect(MockMessageChannel.instances).toEqual([]);
        });

        it("closes the channel as the page goes", () => {
            const iframe = fakeIframe();
            startArtifactUsercontent({ win: iframe.win });

            iframe.listeners.get("pagehide")!();

            expect(MockMessageChannel.instances[0].port1.close).toHaveBeenCalled();
        });
    });

    describe("loading", () => {
        it.each([
            ["", false],
            ["?scripts=1", true],
        ])("puts the artifact in a frame of its own, created after the policy (%j)", (search, scripts) => {
            const iframe = fakeIframe({ search });
            startArtifactUsercontent({ win: iframe.win });
            const append = vi.spyOn(document.body, "append").mockImplementation(function (this: HTMLElement, ...nodes) {
                // The frame inherits the policy only if it is already in place.
                expect(policyMeta()?.content).toBe(artifactContentSecurityPolicy(scripts));
                HTMLElement.prototype.append.apply(this, nodes);
            });

            iframe.receive({ type: "load", html: "<p>Olá</p>", theme: "dark" });

            expect(append).toHaveBeenCalledOnce();
            const frame = document.querySelector("iframe")!;
            expect(frame.getAttribute("sandbox")).toBe(scripts ? "allow-scripts" : "");
            expect(frame.getAttribute("src")).toBeNull();
            expect(frame.referrerPolicy).toBe("no-referrer");
            expect(frame.getAttribute("allow")).toContain("camera 'none'");
            expect(frame.srcdoc).toBe(buildArtifactDocument("<p>Olá</p>", "dark", scripts));
        });

        it("tells the app when the artifact's frame has loaded", () => {
            const iframe = fakeIframe();
            startArtifactUsercontent({ win: iframe.win });
            iframe.receive({ type: "load", html: "<p>Olá</p>", theme: "light" });

            document.querySelector("iframe")!.dispatchEvent(new Event("load"));

            expect(iframe.posted()).toEqual([{ type: "loaded" }]);
        });

        it("shows one artifact per iframe", () => {
            const iframe = fakeIframe();
            startArtifactUsercontent({ win: iframe.win });

            iframe.receive({ type: "load", html: "<p>first</p>", theme: "light" });
            iframe.receive({ type: "load", html: "<p>second</p>", theme: "light" });

            expect(document.querySelectorAll("iframe")).toHaveLength(1);
            expect(document.querySelector("iframe")!.srcdoc).toContain("first");
        });

        it("ignores messages that do not fit the protocol", () => {
            const iframe = fakeIframe();
            startArtifactUsercontent({ win: iframe.win });

            iframe.receive({ type: "load", html: 42, theme: "light" });
            iframe.receive({ type: "load", html: "<p>", theme: "neon" });
            iframe.receive("load");

            expect(document.querySelector("iframe")).toBeNull();
            expect(iframe.posted()).toEqual([]);
        });
    });

    describe("buildArtifactDocument", () => {
        it("puts the policy and the theme ahead of a static artifact, with no script of its own", () => {
            const html = '<html lang="pt-BR"><body><h1 id="title">Painel</h1></body></html>';
            const built = buildArtifactDocument(html, "light", false);

            const policyAt = built.indexOf(`content="${STATIC_POLICY}"`);
            expect(policyAt).toBeGreaterThan(0);
            expect(built.indexOf('<h1 id="title">Painel</h1>')).toBeGreaterThan(built.indexOf("color-scheme: light"));
            expect(built).not.toContain("<script");
            expect(built).not.toContain(SCRIPTS_POLICY);
        });

        it("puts the policy, the theme and the guard ahead of an artifact with scripts", () => {
            const html = '<html lang="pt-BR"><body><h1 id="title">Painel</h1><script>draw()</script></body></html>';
            const built = buildArtifactDocument(html, "dark", true);

            expect(built.startsWith('<!doctype html><meta http-equiv="x-dns-prefetch-control" content="off">')).toBe(
                true,
            );
            const policyAt = built.indexOf(`content="${SCRIPTS_POLICY}"`);
            const themeAt = built.indexOf("color-scheme: dark");
            const guardAt = built.indexOf("installChildGuard");
            const artifactAt = built.indexOf('<h1 id="title">Painel</h1>');
            expect(policyAt).toBeGreaterThan(0);
            expect(themeAt).toBeGreaterThan(policyAt);
            expect(guardAt).toBeGreaterThan(themeAt);
            expect(artifactAt).toBeGreaterThan(guardAt);
            expect(built).toContain("<script>draw()</script>");
            expect(built).toContain("--ea-fundo: #101317");
        });

        it("uses the light tokens for the light theme", () => {
            const built = buildArtifactDocument("<p>x</p>", "light", false);
            expect(built).toContain("color-scheme: light");
            expect(built).toContain("--ea-fundo: #ffffff");
        });

        it("stops before the artifact if the guard fails", () => {
            expect(buildArtifactDocument("<p>x</p>", "light", true)).toContain(
                "catch (error) { window.stop(); throw error; }",
            );
        });
    });

    describe("sanitizeArtifactHtml", () => {
        it("removes elements that would load a document of their own", () => {
            const html =
                '<p>antes</p><iframe srcdoc="<script>x()</script>"></iframe><object data="x"></object>' +
                '<embed src="x"><svg><foreignObject><iframe src="javascript:x()"></iframe></foreignObject></svg><p>depois</p>';

            const sanitized = sanitizeArtifactHtml(html);

            expect(sanitized).not.toMatch(/<iframe|<object|<embed/);
            expect(sanitized).toContain("<p>antes</p>");
            expect(sanitized).toContain("<p>depois</p>");
        });

        it("reaches into templates and turns declarative shadow roots into plain templates", () => {
            const html =
                '<div><template shadowrootmode="closed"><b>sombra</b><iframe srcdoc="x"></iframe></template></div>';

            const sanitized = sanitizeArtifactHtml(html);

            expect(sanitized).not.toContain("shadowrootmode");
            expect(sanitized).not.toContain("<iframe");
            expect(sanitized).toContain("<b>sombra</b>");
        });

        it("removes <link>s and makes links inert, keeping in-page ones", () => {
            const html =
                '<link rel="dns-prefetch" href="//x.example"><link rel="preconnect" href="https://x.example">' +
                '<a id="out" href="https://x.example/a" ping="https://x.example/p">fora</a>' +
                '<a id="in" href="#secao">dentro</a><a id="js" href="javascript:void(0)">js</a>' +
                '<map><area id="area" href="https://x.example/area"></map>' +
                '<svg><a id="svg" xlink:href="https://x.example/svg" href="https://x.example/svg2"><text>t</text></a></svg>' +
                '<template><a id="tpl" href="https://x.example/tpl">t</a></template>';

            const sanitized = new DOMParser().parseFromString(sanitizeArtifactHtml(html), "text/html");

            expect(sanitized.querySelectorAll("link")).toHaveLength(0);
            expect(sanitized.getElementById("out")!.getAttributeNames()).toEqual(["id"]);
            expect(sanitized.getElementById("in")!.getAttribute("href")).toBe("about:srcdoc#secao");
            expect(sanitized.getElementById("js")!.getAttribute("href")).toBe("javascript:void(0)");
            expect(sanitized.getElementById("area")!.hasAttribute("href")).toBe(false);
            expect(sanitized.getElementById("svg")!.getAttributeNames()).toEqual(["id"]);
            const template = sanitized.querySelector("template")!;
            expect(template.content.getElementById("tpl")!.hasAttribute("href")).toBe(false);
        });

        it("keeps in-page links in the page: a bare fragment would resolve against the parent's address", () => {
            const html =
                '<a id="a" href="#fim">a</a><a id="b" href=" #Fim ">b</a><a id="c" href="about:srcdoc#fim">c</a>' +
                '<a id="d" href="about:blank#fim">d</a><svg><a id="e" href="#fim"><text>e</text></a></svg>';

            const sanitized = new DOMParser().parseFromString(sanitizeArtifactHtml(html), "text/html");
            const href = (id: string): string | null => sanitized.getElementById(id)!.getAttribute("href");

            expect(href("a")).toBe("about:srcdoc#fim");
            expect(href("b")).toBe("about:srcdoc#Fim");
            expect(href("c")).toBe("about:srcdoc#fim");
            expect(href("d")).toBeNull();
            expect(href("e")).toBe("about:srcdoc#fim");
        });

        it("removes <base>", () => {
            const sanitized = sanitizeArtifactHtml('<base href="https://x.example/"><img src="a.png" alt="">');

            expect(sanitized).not.toContain("<base");
            expect(sanitized).toContain('src="a.png"');
        });

        it("removes refreshes, which navigate", () => {
            const html =
                '<meta http-equiv="Refresh" content="0; url=https://x.example"><meta name="viewport" content="x">';

            const sanitized = sanitizeArtifactHtml(html);

            expect(sanitized).not.toMatch(/refresh/i);
            expect(sanitized).toContain('name="viewport"');
        });

        it("keeps scripts and styles", () => {
            const html = "<style>h1 { color: var(--ea-destaque) }</style><script>let n = 1 < 2;</script>";
            expect(sanitizeArtifactHtml(html)).toContain(html.slice(0, 41));
            expect(sanitizeArtifactHtml(html)).toContain("<script>let n = 1 < 2;</script>");
        });
    });
});
