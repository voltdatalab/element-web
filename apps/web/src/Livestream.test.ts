/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import fetchMock from "@fetch-mock/vitest";
import { type ClientWidgetApi } from "matrix-widget-api";
import { stubClient } from "test-utils";

import SdkConfig from "./SdkConfig";
import { startJitsiAudioLivestream } from "./Livestream";
import { OpenIdRequester } from "./OpenIdGate";

describe("Livestream", () => {
    // This Element gives Matrix OpenID tokens only to its agents API (see OpenIdGate).
    it("refuses to start a stream, without asking for an OpenID token or contacting the stream service", async () => {
        const client = stubClient();
        SdkConfig.put({ audio_stream_url: "https://stream.test" });
        const send = vi.fn();
        const widgetApi = { transport: { send } } as unknown as ClientWidgetApi;

        await expect(startJitsiAudioLivestream(client, widgetApi, "!room:example.org")).rejects.toMatchObject({
            name: "OpenIdTokenRefusedError",
            requester: OpenIdRequester.Livestream,
        });
        expect(client.getOpenIdToken).not.toHaveBeenCalled();
        expect(fetchMock.callHistory.calls()).toEqual([]);
        expect(send).not.toHaveBeenCalled();
    });
});
