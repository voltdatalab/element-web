/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fetchMock from "@fetch-mock/vitest";
import { type MatrixClient, type Room } from "matrix-js-sdk/src/matrix";
import { stubClient } from "test-utils";

import { IntegrationManagerInstance, Kind } from "./IntegrationManagerInstance";
import { IntegrationManagers } from "./IntegrationManagers";
import Modal, { type IHandle } from "../Modal";
import SettingsStore from "../settings/SettingsStore";
import IntegrationManager from "../components/views/settings/IntegrationManager";

describe("IntegrationManagerInstance", () => {
    let client: MatrixClient;

    beforeEach(() => {
        window.localStorage.clear();
        client = stubClient();
        vi.spyOn(SettingsStore, "getValue").mockImplementation((name) => name === "integrationProvisioning");
        vi.spyOn(Modal, "createDialog").mockReturnValue({
            close: vi.fn(),
            finished: new Promise(() => {}),
        } as unknown as IHandle<any>);
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    // This Element gives Matrix OpenID tokens only to its agents API (see OpenIdGate).
    it("says integrations are not available here, instead of a manager that cannot connect", async () => {
        const noManager = vi.spyOn(IntegrationManagers.sharedInstance(), "openNoManagerDialog").mockReturnValue();
        const manager = new IntegrationManagerInstance(Kind.Config, "https://scalar.test/api", "https://scalar.test");

        await manager.open({ roomId: "!room:example.org" } as Room);

        expect(noManager).toHaveBeenCalledOnce();
        // Only the loading dialog was shown, and it is closed: no "cannot connect" manager dialog follows.
        const dialogs = vi.mocked(Modal.createDialog).mock.calls;
        expect(dialogs).toEqual([[IntegrationManager, { loading: true }, "mx_IntegrationManager"]]);
        expect(vi.mocked(Modal.createDialog).mock.results[0].value.close).toHaveBeenCalledOnce();
        expect(client.getOpenIdToken).not.toHaveBeenCalled();
        expect(fetchMock.callHistory.calls()).toEqual([]);
    });
});
