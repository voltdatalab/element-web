/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { describe, expect, it } from "vitest";

import { artifactEngine, canShowAgentArtifacts } from "./agentArtifactEngine";

interface FakeWindowOptions {
    brands?: unknown;
    uaPlatform?: string;
    deviceMemory?: unknown;
    gecko?: boolean;
    /** WebKit's own globals. */
    webkit?: boolean;
    userAgent?: string;
    platform?: string;
    maxTouchPoints?: number;
}

/** A window with just what the detection reads. */
function fakeWindow({
    brands,
    uaPlatform,
    deviceMemory,
    gecko = false,
    webkit = false,
    userAgent = "",
    platform = "Linux x86_64",
    maxTouchPoints = 0,
}: FakeWindowOptions): Window {
    const navigator: Record<string, unknown> = { userAgent, platform, maxTouchPoints };
    if (brands !== undefined) navigator.userAgentData = { brands, platform: uaPlatform ?? "Linux" };
    if (deviceMemory !== undefined) navigator.deviceMemory = deviceMemory;
    return {
        navigator,
        CSS: { supports: (property: string) => gecko && property === "-moz-appearance" },
        ...(gecko ? { mozInnerScreenX: 0 } : {}),
        ...(webkit ? { GestureEvent: function () {}, safari: {}, webkitConvertPointFromNodeToPage: () => null } : {}),
    } as unknown as Window;
}

const CHROME_BRANDS = [
    { brand: "Not:A-Brand", version: "8" },
    { brand: "Chromium", version: "156" },
    { brand: "Google Chrome", version: "156" },
];
const CHROME = { brands: CHROME_BRANDS, deviceMemory: 8 };

const CHROME_UA =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0 Safari/537.36";
const IOS_CHROME_UA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/156.0 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_UA =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";

const engine = (options: FakeWindowOptions): string => artifactEngine(fakeWindow(options));

describe("artifactEngine", () => {
    it("knows Blink by Chromium's client hints together with deviceMemory", () => {
        expect(engine({ ...CHROME, userAgent: CHROME_UA })).toBe("blink");
        // Edge and plain Chromium name Chromium too.
        expect(engine({ ...CHROME, brands: [{ brand: "Microsoft Edge" }, { brand: "Chromium" }] })).toBe("blink");
        expect(canShowAgentArtifacts(fakeWindow({ ...CHROME, userAgent: CHROME_UA }))).toBe(true);
    });

    it("knows Gecko by both of its own traits", () => {
        expect(
            engine({
                gecko: true,
                userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0",
            }),
        ).toBe("gecko");
    });

    describe("refuses WebKit, even with client hints turned on", () => {
        it.each([
            ["no brands", { brands: [], deviceMemory: 8 }],
            ["an AppleWebKit brand", { brands: [{ brand: "AppleWebKit" }, { brand: "Chromium" }], deviceMemory: 8 }],
            ["a Safari brand", { brands: [{ brand: "Chromium" }, { brand: "Safari" }], deviceMemory: 8 }],
            ["a spoofed Chromium brand, without deviceMemory", { brands: [{ brand: "Chromium" }] }],
            ["a spoofed Chromium brand and deviceMemory, next to WebKit's own globals", { ...CHROME, webkit: true }],
            ["only WebKit's globals", { webkit: true }],
        ])("with %s", (_label, options) => {
            expect(engine({ userAgent: CHROME_UA, ...options })).toBe("other");
        });
    });

    describe("refuses iOS and iPadOS whatever the browser says", () => {
        it.each([
            ["Chrome on iPhone", { ...CHROME, userAgent: IOS_CHROME_UA, platform: "iPhone" }],
            ["an iPhone user agent on another platform", { ...CHROME, userAgent: IOS_CHROME_UA }],
            ["an iPad", { ...CHROME, platform: "iPad" }],
            [
                "an iPad asking for desktop sites",
                { ...CHROME, userAgent: IPAD_DESKTOP_UA, platform: "MacIntel", maxTouchPoints: 5 },
            ],
            ["client hints saying iOS", { ...CHROME, uaPlatform: "iOS" }],
            ["client hints saying iPadOS", { ...CHROME, uaPlatform: "iPadOS" }],
        ])("for %s", (_label, options) => {
            expect(engine(options)).toBe("other");
        });

        it("still accepts a Mac, which has no touch screen", () => {
            expect(engine({ ...CHROME, userAgent: CHROME_UA, platform: "MacIntel", maxTouchPoints: 0 })).toBe("blink");
        });
    });

    describe("refuses a single signal or a contradiction", () => {
        it.each([
            ["Chromium hints alone", { brands: CHROME_BRANDS }],
            ["deviceMemory alone", { deviceMemory: 8 }],
            ["deviceMemory that is not a number", { brands: CHROME_BRANDS, deviceMemory: "8" }],
            ["brands without Chromium", { brands: [{ brand: "Google Chrome" }], deviceMemory: 8 }],
            ["a malformed brand", { brands: [{ brand: "Chromium" }, { name: "x" }], deviceMemory: 8 }],
            ["brands that are not a list", { brands: "Chromium", deviceMemory: 8 }],
            ["Blink and Gecko together", { ...CHROME, gecko: true }],
            ["Gecko with client hints", { gecko: true, brands: [] }],
            ["Gecko with deviceMemory", { gecko: true, deviceMemory: 8 }],
            ["nothing at all", {}],
        ])("such as %s", (_label, options) => {
            expect(engine(options)).toBe("other");
        });

        it("such as one Gecko trait without the other", () => {
            const partlyGecko = { ...fakeWindow({ gecko: true }), CSS: { supports: () => false } } as unknown as Window;
            expect(artifactEngine(partlyGecko)).toBe("other");
            expect(artifactEngine({ navigator: {} } as unknown as Window)).toBe("other");
        });
    });
});
