/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { describe, expect, it } from "vitest";

import { artifactEngine, canShowAgentArtifacts } from "./agentArtifactEngine";

/** A window with just what the detection reads. */
function fakeWindow({
    userAgentData,
    gecko = false,
    userAgent = "",
}: {
    userAgentData?: unknown;
    gecko?: boolean;
    userAgent?: string;
}): Window {
    return {
        navigator: { userAgent, ...(userAgentData === undefined ? {} : { userAgentData }) },
        CSS: { supports: (property: string) => gecko && property === "-moz-appearance" },
        ...(gecko ? { mozInnerScreenX: 0 } : {}),
    } as unknown as Window;
}

const CHROME_UA =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0 Safari/537.36";
const SAFARI_UA =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";
const IOS_CHROME_UA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/150.0 Mobile/15E148 Safari/604.1";

describe("artifactEngine", () => {
    it("knows Blink by its client hints", () => {
        const win = fakeWindow({
            userAgentData: { brands: [{ brand: "Chromium", version: "150" }] },
            userAgent: CHROME_UA,
        });
        expect(artifactEngine(win)).toBe("blink");
        expect(canShowAgentArtifacts(win)).toBe(true);
    });

    it("knows Gecko by what only Gecko keeps", () => {
        const win = fakeWindow({
            gecko: true,
            userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0",
        });
        expect(artifactEngine(win)).toBe("gecko");
        expect(canShowAgentArtifacts(win)).toBe(true);
    });

    it.each([
        ["Safari", SAFARI_UA],
        ["Chrome on iOS, which is WebKit", IOS_CHROME_UA],
        // A WebKit browser claiming to be Chrome still has no client hints.
        ["WebKit with a Chrome user agent", CHROME_UA],
    ])("refuses %s", (_label, userAgent) => {
        const win = fakeWindow({ userAgent });
        expect(artifactEngine(win)).toBe("other");
        expect(canShowAgentArtifacts(win)).toBe(false);
    });

    it("fails closed on half the evidence", () => {
        // Client hints without brands, or one Gecko trait without the other, are not enough.
        expect(artifactEngine(fakeWindow({ userAgentData: {} }))).toBe("other");
        const partlyGecko = { ...fakeWindow({ gecko: true }), CSS: { supports: () => false } } as unknown as Window;
        expect(artifactEngine(partlyGecko)).toBe("other");
        expect(artifactEngine({ navigator: {} } as unknown as Window)).toBe("other");
    });
});
