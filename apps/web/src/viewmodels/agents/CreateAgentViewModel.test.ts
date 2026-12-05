/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk/src/matrix";
import { CreateAgentViewModel } from "./CreateAgentViewModel";
import dispatcher from "../../dispatcher/dispatcher";
import { setDMRoom } from "../../Rooms";

vi.mock("../../Rooms", () => ({ setDMRoom: vi.fn() }));
vi.mock("../../dispatcher/dispatcher", () => ({ default: { dispatch: vi.fn() } }));
vi.mock("../../languageHandler", () => ({ _t: (key: string) => key }));

describe("CreateAgentViewModel", () => {
    const joinRoom = vi.fn().mockResolvedValue({});
    const onFinished = vi.fn();
    const getAccessToken = vi.fn(() => "test-only-session-token");
    // The homeserver's side of the OpenID gate: it asks the session's HTTP client for each token.
    const authedRequest = vi.fn();
    const matrixClient = {
        getUserId: () => "@owner:example.org",
        getSafeUserId: () => "@owner:example.org",
        getAccessToken,
        http: { authedRequest },
        joinRoom,
    } as unknown as MatrixClient;
    let vm: CreateAgentViewModel;
    let issued: number;

    beforeEach(() => {
        sessionStorage.clear();
        vi.clearAllMocks();
        issued = 0;
        authedRequest.mockReset();
        authedRequest.mockImplementation(async () => ({
            access_token: `test-only-openid-${++issued}`,
            token_type: "Bearer",
            matrix_server_name: "example.org",
            expires_in: 3600,
        }));
        vm = new CreateAgentViewModel({ matrixClient, onFinished });
    });
    afterEach(() => {
        vm.dispose();
        vi.unstubAllGlobals();
    });

    it("proves the owner with a Matrix OpenID token, never the session token, and opens the returned DM", async () => {
        const fetch = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ status: "ready", roomId: "!dm:example.org", userId: "@agent:example.org" }),
        });
        vi.stubGlobal("fetch", fetch);
        vm.setName("Analista");
        vm.setDescription("Pesquisa empresas");
        await vm.submit();
        expect(authedRequest).toHaveBeenCalledOnce();
        expect(authedRequest.mock.calls[0].slice(0, 4)).toEqual([
            "POST",
            "/user/%40owner%3Aexample.org/openid/request_token",
            undefined,
            {},
        ]);
        expect(fetch).toHaveBeenCalledWith(
            "/clawdia/agents",
            expect.objectContaining({
                method: "POST",
                headers: expect.objectContaining({ Authorization: "MatrixOpenID test-only-openid-1" }),
                body: JSON.stringify({ name: "Analista", description: "Pesquisa empresas" }),
            }),
        );
        expect(getAccessToken).not.toHaveBeenCalled();
        expect(JSON.stringify(fetch.mock.calls)).not.toContain("test-only-session-token");
        expect(joinRoom).toHaveBeenCalledWith("!dm:example.org");
        expect(setDMRoom).toHaveBeenCalledWith(matrixClient, "!dm:example.org", "@agent:example.org");
        expect(dispatcher.dispatch).toHaveBeenCalledWith(expect.objectContaining({ room_id: "!dm:example.org" }));
        expect(onFinished).toHaveBeenCalledOnce();
        expect(sessionStorage.length).toBe(0);
    });

    it("asks for a reload when the API reports client_outdated without losing the request", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json({ error: "client_outdated" }, { status: 400 })),
        );
        vm.setName("Analista");
        await vm.submit();
        expect(vm.getSnapshot()).toMatchObject({ busy: false, error: "clawdia_openid|client_outdated" });
        expect(sessionStorage.length).toBe(1);
        expect(joinRoom).not.toHaveBeenCalled();
    });

    it("recovers the exact request after a failure and dialog reopening", async () => {
        const fetch = vi.fn().mockResolvedValue({ ok: false });
        vi.stubGlobal("fetch", fetch);
        vm.setName("Analista");
        await vm.submit();
        const first = fetch.mock.calls[0][1];
        expect(vm.getSnapshot()).toMatchObject({ busy: false, submitted: true, error: "clawdia_agent|retry_error" });
        vm.dispose();
        vm = new CreateAgentViewModel({ matrixClient, onFinished });
        expect(vm.getSnapshot().name).toBe("Analista");
        await vm.submit();
        expect(fetch.mock.calls[1][1].headers["Idempotency-Key"]).toBe(first.headers["Idempotency-Key"]);
        expect(fetch.mock.calls[1][1].body).toBe(first.body);
        // The API accepts an OpenID token once, so a retry proves the owner with a new one.
        expect(first.headers.Authorization).toBe("MatrixOpenID test-only-openid-1");
        expect(fetch.mock.calls[1][1].headers.Authorization).toBe("MatrixOpenID test-only-openid-2");
        expect(onFinished).not.toHaveBeenCalled();
    });

    it("keeps the request recoverable when no OpenID token can be had, without calling the API", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        vm.setName("Analista");
        authedRequest.mockRejectedValueOnce(new Error("offline"));
        await vm.submit();
        expect(vm.getSnapshot()).toMatchObject({ busy: false, submitted: true, error: "clawdia_agent|retry_error" });
        // Nothing but a well-formed token reaches a header.
        for (const answer of [{}, { access_token: "" }, { access_token: 42 }, { access_token: "x\r\nX-Injected: 1" }]) {
            authedRequest.mockResolvedValueOnce(answer);
            await vm.submit();
            expect(vm.getSnapshot()).toMatchObject({ busy: false, error: "clawdia_agent|retry_error" });
        }
        expect(fetch).not.toHaveBeenCalled();
        expect(sessionStorage.length).toBe(1);
        expect(onFinished).not.toHaveBeenCalled();
    });

    it("sends nothing when the dialog closes while the OpenID token is requested", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        let grant!: (token: object) => void;
        authedRequest.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    grant = resolve;
                }),
        );
        vm.setName("Analista");
        const pending = vm.submit();
        await vi.waitFor(() => expect(authedRequest).toHaveBeenCalledOnce());
        vm.dispose();
        grant({ access_token: "test-only-openid-late", token_type: "Bearer", matrix_server_name: "example.org" });
        await pending;
        expect(fetch).not.toHaveBeenCalled();
        expect(sessionStorage.length).toBe(1);
    });

    it("stops waiting for an OpenID token after 30 s and keeps the request recoverable", async () => {
        vi.useFakeTimers();
        try {
            const fetch = vi.fn();
            vi.stubGlobal("fetch", fetch);
            authedRequest.mockImplementationOnce(() => new Promise(() => undefined));
            vm.setName("Analista");
            const pending = vm.submit();
            await vi.advanceTimersByTimeAsync(29_999);
            expect(vm.getSnapshot().busy).toBe(true);
            await vi.advanceTimersByTimeAsync(1);
            await pending;
            expect(vm.getSnapshot()).toMatchObject({
                busy: false,
                submitted: true,
                error: "clawdia_agent|retry_error",
            });
            expect(fetch).not.toHaveBeenCalled();
            expect(sessionStorage.length).toBe(1);
            // The next attempt asks for a new token.
            fetch.mockResolvedValue({ ok: false });
            await vm.submit();
            expect(authedRequest).toHaveBeenCalledTimes(2);
            expect(fetch.mock.calls[0][1].headers.Authorization).toBe("MatrixOpenID test-only-openid-1");
        } finally {
            vi.useRealTimers();
        }
    });

    it("ignores a repeated submit while provisioning is in flight", async () => {
        const fetch = vi.fn().mockImplementation(() => new Promise(() => undefined));
        vi.stubGlobal("fetch", fetch);
        vm.setName("Analista");
        void vm.submit();
        await vm.submit();
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        expect(authedRequest).toHaveBeenCalledOnce();
    });

    it("keeps the request recoverable when joining the room fails", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue({
                ok: true,
                json: async () => ({ status: "ready", roomId: "!dm:example.org", userId: "@agent:example.org" }),
            }),
        );
        joinRoom.mockRejectedValueOnce(new Error("offline"));
        vm.setName("Analista");
        await vm.submit();
        expect(sessionStorage.length).toBe(1);
        expect(onFinished).not.toHaveBeenCalled();
        expect(vm.getSnapshot().busy).toBe(false);
    });

    it("keeps the admitted request when the dialog closes during room joining", async () => {
        let finishJoin!: (value: object) => void;
        joinRoom.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finishJoin = resolve;
                }),
        );
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue({
                ok: true,
                json: async () => ({ status: "ready", roomId: "!dm:example.org", userId: "@agent:example.org" }),
            }),
        );
        vm.setName("Analista");
        const pending = vm.submit();
        await vi.waitFor(() => expect(joinRoom).toHaveBeenCalledOnce());
        vm.dispose();
        finishJoin({});
        await pending;
        expect(dispatcher.dispatch).not.toHaveBeenCalled();
        expect(sessionStorage.length).toBe(1);
    });

    it("discards malformed saved drafts", () => {
        sessionStorage.setItem("clawdia.agent-draft:@owner:example.org", "null");
        const other = new CreateAgentViewModel({ matrixClient, onFinished });
        expect(other.getSnapshot().name).toBe("");
        expect(other.getSnapshot().submitted).toBe(false);
        other.dispose();
    });
});
