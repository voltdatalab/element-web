/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/**
 * Runs inside the artifact's own frame, before any of the artifact's markup or scripts.
 *
 * The Content-Security-Policy keeps the artifact off the network, but it does not cover WebRTC: an
 * `RTCPeerConnection` with an ICE server reaches it over UDP whatever the policy says. So this removes the
 * WebRTC constructors from the frame, and stops the artifact from opening a nested frame, which would come
 * with a fresh set of them. A nested frame cannot be blocked by the policy either, since `frame-src` does not
 * apply to `srcdoc` documents. Nor does the policy cover name lookups and connections some engines make ahead
 * of time for `<link>` and for links, so those are taken out too.
 *
 * This is serialised with `Function.prototype.toString` and inlined into the frame, so it must not refer to
 * anything outside itself. Everything it calls after start-up is captured first, so that an artifact
 * replacing a built-in later cannot switch it off.
 */
export function installChildGuard(win: Window & typeof globalThis): void {
    // Built-ins are taken off their prototypes on purpose and only ever called through the captured
    // `Reflect.apply`, with the right `this`: that is what keeps an artifact from swapping them out later.
    /* oxlint-disable typescript/unbound-method */
    const { Object: WinObject, Reflect: WinReflect } = win;
    const defineProperty = WinObject.defineProperty;
    const getDescriptor = WinObject.getOwnPropertyDescriptor;
    const apply = WinReflect.apply;

    // Browsers define these as accessors on the prototype; a DOM that keeps them on the instance instead
    // (as some test environments do) is read directly.
    const getter = (prototype: object, name: string): ((this: unknown) => unknown) =>
        getDescriptor(prototype, name)?.get ??
        function (this: unknown): unknown {
            return (this as Record<string, unknown>)[name];
        };

    // Neither writable nor configurable, so the artifact cannot put them back.
    const lock = (target: object, name: string, value: unknown): void => {
        try {
            defineProperty(target, name, { value, writable: false, configurable: false, enumerable: false });
        } catch {
            // Already locked by the browser; nothing to undo.
        }
    };

    // WebRTC: every constructor and helper whose name says so, prefixed ones included. Plain index loops
    // throughout, so that no transpiler helper ends up referenced from outside this function.
    const globalNames = WinObject.getOwnPropertyNames(win);
    for (let index = 0; index < globalNames.length; index++) {
        if (globalNames[index].includes("RTC")) lock(win, globalNames[index], undefined);
    }

    // Nested frames, and `<link>`. Anything that would load a document is removed as soon as it is inserted,
    // before the document it would load can run: MutationObserver callbacks run before the next task, and a
    // frame's document only ever loads in a later one. Some engines resolve, or even connect to, the host of a
    // `<link rel="dns-prefetch">` or `"preconnect"` whatever the policy says, and an artifact needs no `<link>`.
    const BLOCKED_SELECTOR = "iframe, frame, frameset, object, embed, portal, fencedframe, link";
    // Links are inert, for the same reason: an engine may resolve or connect to a link's host before the policy
    // refuses the navigation. Only in-page targets and script URLs keep their `href`, and `ping` always goes. An
    // in-page `#fragment` is written out as `about:srcdoc#fragment`: a frame's `srcdoc` document resolves URLs
    // against its parent's address, so a bare fragment would navigate away to the target page.
    const LINK_SELECTOR = "a, area";
    const ELEMENT_NODE = 1;
    const nodeType = getter(win.Node.prototype, "nodeType");
    const recordType = getter(win.MutationRecord.prototype, "type");
    const recordTarget = getter(win.MutationRecord.prototype, "target");
    const addedNodes = getter(win.MutationRecord.prototype, "addedNodes");
    const nodeListLength = getter(win.NodeList.prototype, "length");
    const { matches, querySelectorAll, remove, getAttributeNames, getAttribute, removeAttribute, setAttribute } =
        win.Element.prototype;
    const { slice, trim, toLowerCase, lastIndexOf } = win.String.prototype;
    const IN_PAGE = "about:srcdoc#";

    /** What a link may point at: `null` for anywhere outside the page. */
    const linkTarget = (value: string): string | null => {
        const trimmed: string = apply(trim, value, []);
        const url: string = apply(toLowerCase, trimmed, []);
        if (apply(slice, url, [0, 1]) === "#") return `about:srcdoc${trimmed}`;
        if (apply(slice, url, [0, IN_PAGE.length]) === IN_PAGE || apply(slice, url, [0, 11]) === "javascript:") {
            return value;
        }
        return null;
    };

    // Attribute names come qualified (`xlink:href`), and get and remove take them that way.
    const disarmLink = (link: Element): void => {
        const names: string[] = apply(getAttributeNames, link, []);
        for (let index = 0; index < names.length; index++) {
            const name = names[index];
            const colon: number = apply(lastIndexOf, name, [":"]);
            const localName = apply(slice, name, [colon + 1]);
            const value = apply(getAttribute, link, [name]) ?? "";
            const target = localName === "href" ? linkTarget(value) : value;
            if (localName === "ping" || target === null) {
                apply(removeAttribute, link, [name]);
            } else if (target !== value) {
                apply(setAttribute, link, [name, target]);
            }
        }
    };

    const forEachMatch = (root: Node, selector: string, action: (element: Element) => void): void => {
        const found = apply(querySelectorAll, root, [selector]) as NodeList;
        const count = apply(nodeListLength, found, []) as number;
        for (let index = 0; index < count; index++) {
            action(found[index] as Element);
        }
    };

    const removeElement = (element: Element): void => {
        apply(remove, element, []);
    };

    // Inserting a fragment reports its children, never the fragment, so added nodes are elements or text.
    const purge = (node: Node): void => {
        if (apply(nodeType, node, []) !== ELEMENT_NODE) return;

        if (apply(matches, node, [BLOCKED_SELECTOR])) {
            apply(remove, node, []);
            return;
        }
        if (apply(matches, node, [LINK_SELECTOR])) disarmLink(node as Element);

        forEachMatch(node, BLOCKED_SELECTOR, removeElement);
        forEachMatch(node, LINK_SELECTOR, disarmLink);
    };

    const observer = new win.MutationObserver((records) => {
        for (let index = 0; index < records.length; index++) {
            const record = records[index];
            // One odd node must not leave the rest of the batch unchecked.
            try {
                if (apply(recordType, record, []) === "attributes") {
                    purge(apply(recordTarget, record, []) as Node);
                    continue;
                }
            } catch {
                // Nothing to disarm on a node that cannot be inspected.
            }

            const nodes = apply(addedNodes, record, []) as NodeList;
            const count = apply(nodeListLength, nodes, []) as number;
            for (let nodeIndex = 0; nodeIndex < count; nodeIndex++) {
                try {
                    purge(nodes[nodeIndex]);
                } catch {
                    // As above.
                }
            }
        }
    });
    observer.observe(win.document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["href", "ping"],
    });

    // A shadow root is out of the observer's sight, and so is markup written over the document. Everything
    // that creates either is switched off; the markup this frame starts with has none left by then.
    const refuse = function (): never {
        throw new win.DOMException("Not available in an artifact", "NotSupportedError");
    };
    lock(win.Element.prototype, "attachShadow", refuse);
    lock(win.Element.prototype, "setHTMLUnsafe", refuse);
    lock(win.ShadowRoot.prototype, "setHTMLUnsafe", refuse);
    lock(win.Document, "parseHTMLUnsafe", refuse);
    lock(win.Document.prototype, "write", refuse);
    lock(win.Document.prototype, "writeln", refuse);
    lock(win.Document.prototype, "open", refuse);
    /* oxlint-enable typescript/unbound-method */
}
