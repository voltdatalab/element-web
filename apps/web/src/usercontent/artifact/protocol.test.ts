/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { describe, expect, it } from "vitest";

import {
    ARTIFACT_SCRIPTS_QUERY,
    artifactScriptsRequested,
    MAX_ARTIFACT_HTML_LENGTH,
    MAX_ERROR_MESSAGE_LENGTH,
    parseArtifactHostMessage,
    parseArtifactUsercontentMessage,
} from "./protocol";

describe("artifact protocol", () => {
    describe("parseArtifactHostMessage", () => {
        it("accepts an artifact with a theme", () => {
            expect(parseArtifactHostMessage({ type: "load", html: "<p>Oi</p>", theme: "dark", extra: 1 })).toEqual({
                type: "load",
                html: "<p>Oi</p>",
                theme: "dark",
            });
        });

        it.each([
            ["not an object", "load"],
            ["null", null],
            ["an unknown type", { type: "navigate", html: "", theme: "light" }],
            ["HTML that is not a string", { type: "load", html: 42, theme: "light" }],
            ["HTML over the cap", { type: "load", html: "x".repeat(MAX_ARTIFACT_HTML_LENGTH + 1), theme: "light" }],
            ["an unknown theme", { type: "load", html: "", theme: "sepia" }],
            ["no theme", { type: "load", html: "" }],
        ])("rejects %s", (_, data) => {
            expect(parseArtifactHostMessage(data)).toBeUndefined();
        });

        it("accepts HTML right at the cap", () => {
            const html = "x".repeat(MAX_ARTIFACT_HTML_LENGTH);
            expect(parseArtifactHostMessage({ type: "load", html, theme: "light" })?.html).toBe(html);
        });
    });

    describe("parseArtifactUsercontentMessage", () => {
        it("copies out only the known fields", () => {
            expect(parseArtifactUsercontentMessage({ type: "ready", port: "x" })).toEqual({ type: "ready" });
            expect(parseArtifactUsercontentMessage({ type: "loaded", html: "<p>" })).toEqual({ type: "loaded" });
        });

        it("truncates a long error message", () => {
            const message = parseArtifactUsercontentMessage({ type: "error", message: "e".repeat(1000) });
            expect(message).toEqual({ type: "error", message: "e".repeat(MAX_ERROR_MESSAGE_LENGTH) });
        });

        it.each([
            ["not an object", "ready"],
            ["an unknown type", { type: "approve" }],
            ["the app's own message", { type: "load", html: "", theme: "light" }],
            ["an error without a message", { type: "error" }],
        ])("rejects %s", (_, data) => {
            expect(parseArtifactUsercontentMessage(data)).toBeUndefined();
        });
    });
    describe("artifactScriptsRequested", () => {
        it("is on only for exactly scripts=1", () => {
            expect(artifactScriptsRequested(ARTIFACT_SCRIPTS_QUERY)).toBe(true);
            expect(artifactScriptsRequested("?theme=dark&scripts=1")).toBe(true);
            for (const search of ["", "?", "?scripts", "?scripts=0", "?scripts=true", "?scripts=1x", "?Scripts=1"]) {
                expect(artifactScriptsRequested(search)).toBe(false);
            }
        });
    });
});
