/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "test-utils-rtl";
import { EventType, MatrixEvent, MsgType } from "matrix-js-sdk/src/matrix";

import {
    ArtifactViewer,
    ARTIFACT_USERCONTENT_URL,
    MAX_ARTIFACT_BYTES,
    artifactThemeFor,
    artifactUsercontentUrl,
} from "./ArtifactViewer";
import { type DocumentMedia } from "../../../@types/document-viewer";
import {
    ARTIFACT_IFRAME_SANDBOX,
    type ArtifactHostMessage,
    type ArtifactUsercontentMessage,
} from "../../../usercontent/artifact/protocol";
import SettingsStore from "../../../settings/SettingsStore";
import { canShowAgentArtifacts } from "../../../utils/agentArtifactEngine";
import { SettingLevel } from "../../../settings/SettingLevel";

vi.mock("../../../utils/agentArtifactEngine", () => ({ canShowAgentArtifacts: vi.fn(() => true) }));

const HTML = '<!doctype html><h1 style="color: var(--ea-destaque)">Painel</h1>';

function media(body: BlobPart = HTML, size?: number): DocumentMedia {
    return {
        uri: "mxc://example.org/painel",
        name: "painel.html",
        size,
        blob: vi.fn(async () => new Blob([body], { type: "text/plain" })),
    };
}

function mkEvent(): MatrixEvent {
    return new MatrixEvent({
        room_id: "!dm:example.org",
        sender: "@clawdia:example.org",
        type: EventType.RoomMessage,
        content: { body: "painel.html.txt", msgtype: MsgType.File, url: "mxc://example.org/painel" },
    });
}

interface FakeIframe {
    window: object;
    port: {
        postMessage: ReturnType<typeof vi.fn>;
        onmessage: ((event: MessageEvent) => void) | null;
        close: ReturnType<typeof vi.fn>;
    };
}

/** Give the iframe a window, since nothing loads it under test. */
function attachIframe(): FakeIframe {
    const iframe: FakeIframe = { window: {}, port: { postMessage: vi.fn(), onmessage: null, close: vi.fn() } };
    Object.defineProperty(screen.getByTestId("artifact-iframe"), "contentWindow", {
        configurable: true,
        value: iframe.window,
    });
    return iframe;
}

/** Deliver a window message as if `source` had posted it. A sandboxed iframe's origin serializes as "null". */
function receive(data: unknown, source: unknown, { origin = "null", ports = [] as unknown[] } = {}): void {
    const event = new MessageEvent("message", { data, source: source as Window, origin });
    Object.defineProperty(event, "ports", { value: ports });
    act(() => {
        window.dispatchEvent(event);
    });
}

function ready(iframe: FakeIframe, source: unknown = iframe.window, origin = "null"): void {
    receive({ type: "ready" } satisfies ArtifactUsercontentMessage, source, { origin, ports: [iframe.port] });
}

function fromIframe(iframe: FakeIframe, data: unknown): void {
    act(() => {
        iframe.port.onmessage?.(new MessageEvent("message", { data }));
    });
}

function sent(iframe: FakeIframe): ArtifactHostMessage[] {
    return iframe.port.postMessage.mock.calls.map(([message]) => message as ArtifactHostMessage);
}

/** Let the attachment be read and checked. */
const settle = (): Promise<void> => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

describe("ArtifactViewer", () => {
    afterEach(async () => {
        vi.restoreAllMocks();
        await SettingsStore.setValue("theme", null, SettingLevel.DEVICE, null);
        await SettingsStore.setValue("feature_agent_artifacts", null, SettingLevel.DEVICE, null);
        await SettingsStore.setValue("feature_agent_artifacts_scripts", null, SettingLevel.DEVICE, null);
    });

    it("shows nothing of the artifact in a browser it cannot open in yet", async () => {
        vi.mocked(canShowAgentArtifacts).mockReturnValueOnce(false);
        const artifact = media();

        render(<ArtifactViewer media={artifact} mxEvent={mkEvent()} />);
        await settle();

        expect(screen.getByRole("status")).toHaveTextContent("Artifact preview is not available in this browser yet.");
        expect(screen.queryByTestId("artifact-iframe")).not.toBeInTheDocument();
        expect(artifact.blob).not.toHaveBeenCalled();
        expect(screen.getByRole("note")).toBeInTheDocument();
    });

    describe("scripts", () => {
        const iframeSrc = (): string | null => screen.getByTestId("artifact-iframe").getAttribute("src");

        it("asks the target for scripts only with both labs on", async () => {
            await SettingsStore.setValue("feature_agent_artifacts", null, SettingLevel.DEVICE, true);
            await SettingsStore.setValue("feature_agent_artifacts_scripts", null, SettingLevel.DEVICE, true);

            render(<ArtifactViewer media={media()} mxEvent={mkEvent()} />);

            expect(iframeSrc()).toBe(`${ARTIFACT_USERCONTENT_URL}?scripts=1`);
            expect(artifactUsercontentUrl(true)).toBe("usercontent/artifact/?scripts=1");
        });

        it("keeps the artifact static while the artifacts lab itself is off", async () => {
            await SettingsStore.setValue("feature_agent_artifacts_scripts", null, SettingLevel.DEVICE, true);

            expect(SettingsStore.getValue("feature_agent_artifacts_scripts")).toBe(false);
            render(<ArtifactViewer media={media()} mxEvent={mkEvent()} />);

            expect(iframeSrc()).toBe(ARTIFACT_USERCONTENT_URL);
        });

        it("keeps the artifact static by default", async () => {
            await SettingsStore.setValue("feature_agent_artifacts", null, SettingLevel.DEVICE, true);

            render(<ArtifactViewer media={media()} mxEvent={mkEvent()} />);

            expect(iframeSrc()).toBe(ARTIFACT_USERCONTENT_URL);
        });
    });

    it("embeds the usercontent target with scripts only, and the notice outside it", () => {
        render(<ArtifactViewer media={media()} mxEvent={mkEvent()} />);

        const iframe = screen.getByTestId("artifact-iframe");
        expect(iframe.getAttribute("sandbox")).toBe(ARTIFACT_IFRAME_SANDBOX);
        expect(ARTIFACT_IFRAME_SANDBOX).toBe("allow-scripts");
        expect(iframe.getAttribute("src")).toBe(ARTIFACT_USERCONTENT_URL);
        expect(iframe.getAttribute("title")).toBe("painel.html");
        const notice = screen.getByRole("note");
        expect(notice).toHaveTextContent("Artifact generated by the agent @clawdia:example.org. Unverified content.");
        expect(notice.contains(iframe)).toBe(false);
        expect(screen.getByRole("status")).toBeInTheDocument();
    });

    it("hands the artifact over once, to its own iframe, and shows it when loaded", async () => {
        const artifact = media();
        render(<ArtifactViewer media={artifact} mxEvent={mkEvent()} />);
        const iframe = attachIframe();

        ready(iframe);
        await waitFor(() => expect(sent(iframe)).toEqual([{ type: "load", html: HTML, theme: "light" }]));

        // A second `ready` means the iframe reloaded itself; it does not get the artifact again.
        ready(iframe, iframe.window);
        await settle();
        expect(sent(iframe)).toHaveLength(1);
        expect(artifact.blob).toHaveBeenCalledOnce();

        fromIframe(iframe, { type: "loaded" } satisfies ArtifactUsercontentMessage);
        expect(screen.queryByRole("status")).not.toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it.each([
        ["another window", (iframe: FakeIframe) => ready(iframe, {})],
        ["a real origin", (iframe: FakeIframe) => ready(iframe, iframe.window, "https://evil.example")],
        [
            "a message that is not `ready`",
            (iframe: FakeIframe) => receive({ type: "loaded" }, iframe.window, { ports: [iframe.port] }),
        ],
        ["a `ready` without a port", (iframe: FakeIframe) => receive({ type: "ready" }, iframe.window)],
    ])("ignores %s", async (_label, post) => {
        const artifact = media();
        render(<ArtifactViewer media={artifact} mxEvent={mkEvent()} />);
        const iframe = attachIframe();

        post(iframe);
        await settle();

        expect(artifact.blob).not.toHaveBeenCalled();
        expect(sent(iframe)).toEqual([]);
    });

    it("ignores messages over the channel that do not fit the protocol", async () => {
        render(<ArtifactViewer media={media()} mxEvent={mkEvent()} />);
        const iframe = attachIframe();
        ready(iframe);
        await settle();

        fromIframe(iframe, { type: "approve" });
        fromIframe(iframe, "loaded");

        expect(screen.getByRole("status")).toBeInTheDocument();
    });

    it("shows an error when the iframe reports one", async () => {
        render(<ArtifactViewer media={media()} mxEvent={mkEvent()} />);
        const iframe = attachIframe();
        ready(iframe);
        await settle();

        fromIframe(iframe, { type: "error", message: "boom" } satisfies ArtifactUsercontentMessage);

        expect(screen.getByRole("alert")).toHaveTextContent("Unable to load this file.");
    });

    it.each([
        ["claims to be too large", media(HTML, MAX_ARTIFACT_BYTES + 1)],
        ["is too large", media("x".repeat(MAX_ARTIFACT_BYTES + 1))],
        ["is empty", media("")],
        ["is not UTF-8", media(new Uint8Array([0x3c, 0x70, 0x3e, 0xff, 0xfe]))],
        ["contains NUL", media("<p>\0</p>")],
    ])("refuses an artifact that %s", async (_label, artifact) => {
        render(<ArtifactViewer media={artifact} mxEvent={mkEvent()} />);
        const iframe = attachIframe();

        ready(iframe);

        expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load this file.");
        expect(sent(iframe)).toEqual([]);
    });

    it("sends the dark tokens with a dark theme", async () => {
        await SettingsStore.setValue("theme", null, SettingLevel.DEVICE, "dark");
        render(<ArtifactViewer media={media()} mxEvent={mkEvent()} />);
        const iframe = attachIframe();

        ready(iframe);

        await waitFor(() => expect(sent(iframe)).toEqual([{ type: "load", html: HTML, theme: "dark" }]));
    });

    it("closes the channel when unmounted", async () => {
        const { unmount } = render(<ArtifactViewer media={media()} mxEvent={mkEvent()} />);
        const iframe = attachIframe();
        ready(iframe);
        await settle();

        unmount();

        expect(iframe.port.close).toHaveBeenCalled();
    });

    describe("artifactThemeFor", () => {
        it.each([
            ["light", "light"],
            ["light-high-contrast", "light"],
            ["dark", "dark"],
            ["custom-unknown", "light"],
        ])("maps %s to %s", (theme, expected) => {
            expect(artifactThemeFor(theme)).toBe(expected);
        });

        it("follows a custom theme's own darkness", async () => {
            vi.spyOn(SettingsStore, "getValue").mockImplementation(((name: string) =>
                name === "custom_themes"
                    ? [{ name: "Noite", is_dark: true }]
                    : undefined) as unknown as typeof SettingsStore.getValue);
            expect(artifactThemeFor("custom-Noite")).toBe("dark");
        });
    });
});
