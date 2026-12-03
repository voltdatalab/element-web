/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import { type IOpenIDCredentials, type IWidgetApiResponse, OpenIDRequestState, WidgetApi } from "matrix-widget-api";

import { requestIdentity } from "./identity";

describe("requestIdentity", () => {
    /** The Jitsi page's widget API, with Element answering its request for the person's identity. */
    function answering(response: object): WidgetApi {
        const widgetApi = new WidgetApi("jitsi-widget", "https://element.test");
        vi.spyOn(widgetApi.transport, "sendComplete").mockResolvedValue({ response } as unknown as IWidgetApiResponse);
        return widgetApi;
    }

    // This Element gives Matrix OpenID tokens only to its agents API (see OpenIdGate), so it refuses every widget.
    it("resolves without a token when Element refuses, instead of rejecting", async () => {
        await expect(requestIdentity(answering({ state: OpenIDRequestState.Blocked }))).resolves.toBeUndefined();
    });

    it("resolves without a token when there is no widget API to ask", async () => {
        await expect(requestIdentity(undefined)).resolves.toBeUndefined();
    });

    it("passes on a token Element gives", async () => {
        const token: IOpenIDCredentials = {
            access_token: "test-only-openid-token",
            expires_in: 3600,
            matrix_server_name: "example.org",
            token_type: "Bearer",
        };
        await expect(
            requestIdentity(answering({ state: OpenIDRequestState.Allowed, ...token })),
        ).resolves.toMatchObject(token);
    });
});
