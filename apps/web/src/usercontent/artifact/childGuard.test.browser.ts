/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { afterEach, describe, expect, it } from "vitest";

import { installChildGuard } from "./childGuard";

type GuardedWindow = Window & typeof globalThis & Record<string, unknown>;

/** A same-origin frame of its own, so that locking its built-ins leaves the test page alone. */
function guardedWindow(): GuardedWindow {
    const frame = document.createElement("iframe");
    // Same origin, so the test can reach into it; scripts, so the guard can run there.
    frame.sandbox.add("allow-same-origin", "allow-scripts");
    document.body.append(frame);
    const win = frame.contentWindow as GuardedWindow;
    win.document.body.textContent = "";

    // As the artifact's frame runs it: serialised, so it must not depend on anything outside itself.
    (win as unknown as { eval: (source: string) => void }).eval(`(${installChildGuard.toString()})(window);`);
    return win;
}

const flushMutations = (): Promise<void> => Promise.resolve();

describe("installChildGuard", () => {
    afterEach(() => {
        document.body.replaceChildren();
    });

    it("removes WebRTC for good", () => {
        const win = guardedWindow();

        expect(win.RTCPeerConnection).toBeUndefined();
        expect(win.RTCDataChannel).toBeUndefined();
        expect(win.RTCSessionDescription).toBeUndefined();

        expect(() => {
            win.RTCPeerConnection = ((): void => {}) as never;
        }).toThrow(TypeError);
        expect(() => Object.defineProperty(win, "RTCPeerConnection", { value: (): void => {} })).toThrow(TypeError);
        expect(win.RTCPeerConnection).toBeUndefined();
    });

    it("removes a nested frame before the next task", async () => {
        const win = guardedWindow();
        const { document: doc } = win;

        // The rule reads this as React's createElement; the sandbox is set on the next line.
        // oxlint-disable-next-line react/iframe-missing-sandbox
        const frame = doc.createElement("iframe");
        frame.sandbox.add("allow-scripts");
        frame.srcdoc = "<script>parent.leaked = true</script>";
        doc.body.appendChild(frame);
        doc.body.insertAdjacentHTML("beforeend", "<div><object data='x'></object><p>fica</p></div>");
        const fragment = doc.createDocumentFragment();
        fragment.append(doc.createElement("embed"));
        doc.body.append(fragment);
        await flushMutations();

        expect(doc.querySelectorAll("iframe, object, embed")).toHaveLength(0);
        expect(doc.body.textContent).toBe("fica");
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(win.leaked).toBeUndefined();
    });

    it("removes <link>s and makes links inert as they are inserted or changed", async () => {
        const win = guardedWindow();
        const { document: doc } = win;

        const link = doc.createElement("link");
        link.rel = "preconnect";
        link.href = "https://x.example";
        doc.head.append(link);
        doc.body.innerHTML =
            '<a id="out" href="https://x.example/a" ping="https://x.example/p">fora</a><a id="in" href="#s">dentro</a>' +
            '<svg><a id="svg" href="https://x.example/svg"><text>t</text></a></svg><a id="late">depois</a>';
        await flushMutations();
        doc.getElementById("late")!.setAttribute("href", "https://x.example/late");
        doc.getElementById("in")!.setAttribute("ping", "https://x.example/p");
        await flushMutations();

        expect(doc.querySelectorAll("link")).toHaveLength(0);
        expect(doc.getElementById("out")!.getAttributeNames()).toEqual(["id"]);
        expect(doc.getElementById("svg")!.getAttributeNames()).toEqual(["id"]);
        expect(doc.getElementById("late")!.hasAttribute("href")).toBe(false);
        expect(doc.getElementById("in")!.getAttributeNames()).toEqual(["id", "href"]);
    });

    it("keeps working after the artifact replaces the built-ins it used", async () => {
        const win = guardedWindow();
        const { document: doc } = win;

        win.Element.prototype.remove = (): void => {};
        win.Element.prototype.querySelectorAll = (() => []) as never;
        win.Element.prototype.matches = ((): boolean => false) as never;
        win.Element.prototype.removeAttribute = (): void => {};
        win.String.prototype.slice = (): string => "#";
        Object.defineProperty(win.MutationRecord.prototype, "addedNodes", { get: () => [] });
        Object.defineProperty(win.NodeList.prototype, "length", { get: () => 0 });

        doc.body.innerHTML = '<section><iframe></iframe></section><a id="out" href="https://x.example">fora</a>';
        // The rule reads this as React's createElement; the sandbox is set on the next line.
        // oxlint-disable-next-line react/iframe-missing-sandbox
        const frame = doc.createElement("iframe");
        frame.sandbox.add("allow-scripts");
        doc.body.appendChild(frame);
        await flushMutations();

        expect(doc.getElementsByTagName("iframe")).toHaveLength(0);
        expect(doc.getElementById("out")!.getAttributeNames()).toEqual(["id"]);
    });

    it("refuses to create shadow roots or write markup over the document", () => {
        const win = guardedWindow();
        const { document: doc } = win;

        expect(() => doc.body.attachShadow({ mode: "closed" })).toThrow("Not available in an artifact");
        expect(() => doc.write("<iframe>")).toThrow("Not available in an artifact");
        expect(() => doc.open()).toThrow("Not available in an artifact");
        expect(() => {
            win.Element.prototype.attachShadow = (() => null) as never;
        }).toThrow(TypeError);
        expect(() => doc.body.attachShadow({ mode: "open" })).toThrow("Not available in an artifact");
    });
});
