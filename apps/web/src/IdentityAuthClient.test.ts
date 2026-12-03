/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { type MatrixClient, MatrixError } from "matrix-js-sdk/src/matrix";
import { stubClient } from "test-utils";

import IdentityAuthClient from "./IdentityAuthClient";
import { OpenIdRequester } from "./OpenIdGate";

// This Element gives Matrix OpenID tokens only to its agents API (see OpenIdGate), so it never registers with an
// identity server: invites by e-mail, contact lookups and discovery settings need an identity server token.
describe("IdentityAuthClient", () => {
    let client: MatrixClient;
    const refused = { name: "OpenIdTokenRefusedError", requester: OpenIdRequester.IdentityServer };

    beforeEach(() => {
        window.localStorage.clear();
        client = stubClient();
        vi.mocked(client.getIdentityServerUrl).mockReturnValue("https://identity.test");
    });

    it("refuses to register with the identity server, without asking for an OpenID token", async () => {
        await expect(new IdentityAuthClient().getAccessToken()).rejects.toMatchObject(refused);
        // Also for a server being tried out in the settings, through its own temporary client.
        await expect(new IdentityAuthClient("https://other-identity.test").getAccessToken()).rejects.toMatchObject(
            refused,
        );
        expect(client.getOpenIdToken).not.toHaveBeenCalled();
        expect(client.registerWithIdentityServer).not.toHaveBeenCalled();
    });

    it("does not register again when the identity server rejects the token stored before", async () => {
        window.localStorage.setItem("mx_is_access_token", "stored-identity-token");
        vi.mocked(client.getIdentityAccount).mockRejectedValue(
            new MatrixError({ errcode: "M_UNKNOWN_TOKEN", error: "Unknown token" }, 401),
        );

        await expect(new IdentityAuthClient().getAccessToken()).rejects.toMatchObject(refused);
        expect(client.getIdentityAccount).toHaveBeenCalledWith("stored-identity-token");
        expect(client.getOpenIdToken).not.toHaveBeenCalled();
        expect(client.registerWithIdentityServer).not.toHaveBeenCalled();
    });
});
