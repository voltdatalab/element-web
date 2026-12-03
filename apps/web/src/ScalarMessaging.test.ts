/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type MatrixClient } from "matrix-js-sdk/src/matrix";
import { stubClient } from "test-utils";

import { startListening, stopListening } from "./ScalarMessaging";
import { IntegrationManagers } from "./integrations/IntegrationManagers";
import { type IntegrationManagerInstance } from "./integrations/IntegrationManagerInstance";

describe("ScalarMessaging", () => {
    let client: MatrixClient;

    beforeEach(() => {
        client = stubClient();
        vi.spyOn(IntegrationManagers.sharedInstance(), "getPrimaryManager").mockReturnValue({
            uiUrl: "https://scalar.test/app",
        } as IntegrationManagerInstance);
        startListening();
    });
    afterEach(() => {
        stopListening();
    });

    // This Element gives Matrix OpenID tokens only to its agents API (see OpenIdGate).
    it("answers the integration manager's get_open_id_token with an error, never a token", async () => {
        const postMessage = vi.fn();
        window.dispatchEvent(
            new MessageEvent("message", {
                data: { action: "get_open_id_token" },
                origin: "https://scalar.test",
                source: { postMessage } as unknown as Window,
            }),
        );

        await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce());
        const [answer, origin] = postMessage.mock.calls[0];
        expect(origin).toBe("https://scalar.test");
        expect(answer).toEqual({
            action: "get_open_id_token",
            response: { error: { message: expect.stringContaining("only with its agents service") } },
        });
        expect(JSON.stringify(answer)).not.toContain("access_token");
        expect(client.getOpenIdToken).not.toHaveBeenCalled();
    });
});
