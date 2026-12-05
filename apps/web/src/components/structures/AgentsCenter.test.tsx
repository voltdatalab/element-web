/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// @vitest-environment happy-dom

import React from "react";
import { cleanup, fireEvent, render, screen, within } from "test-utils-rtl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "matrix-js-sdk/src/matrix";

import AgentsCenter from "./AgentsCenter";
import { AgentsCenterApi } from "../../viewmodels/agents/AgentsCenterApi";
import { fetchAgentsApi } from "../../OpenIdGate";

vi.mock("../../OpenIdGate", () => ({ fetchAgentsApi: vi.fn() }));
vi.mock("./TabbedView", () => ({
    default: ({
        tabs,
        activeTabId,
        onChange,
    }: {
        tabs: { id: string; label: string; body: React.ReactNode }[];
        activeTabId: string;
        onChange: (id: string) => void;
    }) => (
        <>
            {tabs.map((tab) => (
                <button key={tab.id} onClick={() => onChange(tab.id)}>
                    {tab.label}
                </button>
            ))}
            {tabs.find((tab) => tab.id === activeTabId)?.body}
        </>
    ),
    Tab: class {
        public constructor(
            public id: string,
            public label: string,
            public icon: null,
            public body: React.ReactNode,
        ) {}
    },
    TabLocation: { TOP: "top" },
}));

const userId = "@owner:test";
const client = createClient({ baseUrl: "https://matrix.test", userId });
const first = `eas1_${"A".repeat(43)}`;
const next = `eas1_${"B".repeat(43)}`;
const exchange = (session: string) => ({ response: Response.json({ session, userId, expiresIn: 900 }) });
const summary = {
    id: "agent1",
    name: "One",
    owner: userId,
    status: "ready",
    model: "configured",
    factory: null,
    createdBy: userId,
    activeDelegations: 1,
};

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.mocked(fetchAgentsApi).mockReset();
});

describe("agents center", () => {
    it("lists the agents and shows the API's detail and owner task", async () => {
        vi.mocked(fetchAgentsApi).mockResolvedValueOnce(exchange(first));
        const fetch = vi.fn(async (path: string) => {
            if (path.endsWith("/delegations"))
                return Response.json({
                    delegations: [
                        {
                            id: "child",
                            role: "worker",
                            station: "station",
                            tier: "simple",
                            state: "awaiting_owner",
                            waitingForApproval: true,
                            createdAt: 1_700_000_000_000,
                            finishedAt: null,
                            preview: "",
                            task: '{"work":"owner only"}',
                        },
                    ],
                });
            if (path.endsWith("/agent1"))
                return Response.json({
                    ...summary,
                    owner: userId,
                    description: "Agent description",
                    model: null,
                    createdAt: null,
                });
            return Response.json({ agents: [summary] });
        });
        vi.stubGlobal("fetch", fetch);
        render(<AgentsCenter client={client} />);
        const agent = await screen.findByRole("button", { name: "One" });
        expect(screen.getByRole("columnheader", { name: "Owner" })).toBeTruthy();
        expect(agent.closest("tr")?.textContent).toContain(userId);
        fireEvent.click(agent);
        expect(await screen.findByText("Agent description")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "clawdia_center|delegations" }));
        expect(await screen.findByText('{"work":"owner only"}')).toBeTruthy();
        expect(fetch.mock.calls.map(([path]) => path)).toEqual([
            "/clawdia/agents",
            "/clawdia/agents/agent1",
            "/clawdia/agents/agent1/delegations",
        ]);
        expect(fetchAgentsApi).toHaveBeenCalledOnce();
    });

    it("shows dated model usage in the owner's DM and an explicit missing account label", async () => {
        vi.mocked(fetchAgentsApi).mockResolvedValueOnce(exchange(first));
        const model = {
            provider: "anthropic",
            coordinator: "configured",
            tiers: {},
            authMode: "proxy",
            accountLabel: null,
            used: [
                { day: "2026-12-05", provider: "anthropic", model: "observed" },
                { day: "2026-12-04", provider: "anthropic", model: "observed" },
            ],
        };
        vi.stubGlobal(
            "fetch",
            vi.fn(async (path: string) =>
                Response.json(
                    path.endsWith("/agent1")
                        ? { ...summary, description: "Agent description", createdAt: null, model }
                        : { agents: [summary] },
                ),
            ),
        );
        render(<AgentsCenter client={client} />);
        fireEvent.click(await screen.findByRole("button", { name: "One" }));
        await screen.findByText("Agent description");
        fireEvent.click(screen.getByRole("button", { name: "clawdia_center|model_account" }));
        expect(screen.getByText("Not provided")).toBeTruthy();
        const usage = screen.getByText("Models used in the DM with the owner").nextElementSibling;
        expect(Array.from(usage?.querySelectorAll("time") ?? []).map((time) => time.dateTime)).toEqual([
            "2026-12-05",
            "2026-12-04",
        ]);
        expect(usage?.textContent).toContain("anthropic / observed");
    });

    it("groups delegation history and orders terminal records without a finish by their start date", async () => {
        const now = Date.UTC(2026, 11, 5, 12);
        vi.spyOn(Date, "now").mockReturnValue(now);
        const old = Date.UTC(2026, 8, 15, 12);
        const workers = [
            ["awaiting", "awaiting_owner", old, null],
            ["approved", "approved", old, null],
            ["running", "running", old, null],
            ["recent", "done", old, now],
            ["historical", "done", old, old],
            ["legacy", "failed", null, null],
            ["legacy active", "running", null, null],
            ["older missing finish", "failed", old, null],
            ["newer missing finish", "aborted", now, null],
        ] as const;
        vi.mocked(fetchAgentsApi).mockResolvedValueOnce(exchange(first));
        vi.stubGlobal(
            "fetch",
            vi.fn(async (path: string) => {
                if (path.endsWith("/delegations"))
                    return Response.json({
                        delegations: workers.map(([role, state, createdAt, finishedAt]) => ({
                            id: role,
                            role,
                            state,
                            createdAt,
                            finishedAt,
                            station: "station",
                            waitingForApproval: state === "awaiting_owner",
                            tier: "simple",
                            preview: "",
                            task: null,
                        })),
                    });
                return Response.json(
                    path.endsWith("/agent1")
                        ? { ...summary, description: "Agent description", model: null, createdAt: null }
                        : { agents: [summary] },
                );
            }),
        );
        render(<AgentsCenter client={client} />);
        fireEvent.click(await screen.findByRole("button", { name: "One" }));
        await screen.findByText("Agent description");
        fireEvent.click(screen.getByRole("button", { name: "clawdia_center|delegations" }));
        const legacy = (await screen.findByText("Before dates were recorded (2)")).closest("details");
        const history = screen
            .getByText(`${new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(old)} (1)`)
            .closest("details");
        const missingEnd = screen.getByText("No recorded finish date (2)").closest("details")!;
        const groupOf = (role: string): Element | null | undefined =>
            screen
                .getByText(new RegExp(`^${role} ·`))
                .closest("details")
                ?.parentElement?.closest("details");
        for (const role of ["awaiting", "approved", "running", "recent"]) expect(groupOf(role)).toBeNull();
        expect(groupOf("historical")).toBe(history);
        expect(groupOf("legacy")).toBe(legacy);
        expect(groupOf("legacy active")).toBe(legacy);
        expect(missingEnd.open).toBe(false);
        expect(missingEnd).not.toBe(legacy);
        expect(groupOf("older missing finish")).toBe(missingEnd);
        expect(groupOf("newer missing finish")).toBe(missingEnd);
        expect(Array.from(missingEnd.querySelectorAll(":scope > details > summary"), (row) => row.textContent)).toEqual(
            ["newer missing finish · station · Cancelled", "older missing finish · station · Failed"],
        );
        for (const [label, started] of [
            ["newer missing finish", now],
            ["older missing finish", old],
        ] as const) {
            const row = within(missingEnd)
                .getByText(new RegExp(`^${label} ·`))
                .closest("details")!;
            expect(within(row).getByText("Started on").nextElementSibling?.textContent).toBe(
                new Date(started).toLocaleString(),
            );
        }
    });

    it("renew the session on a 401 from a restarted API and retry the read once", async () => {
        vi.mocked(fetchAgentsApi).mockResolvedValueOnce(exchange(first)).mockResolvedValueOnce(exchange(next));
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(new Response(null, { status: 401 }))
            .mockResolvedValueOnce(Response.json({ agents: [summary] }));
        vi.stubGlobal("fetch", fetch);
        const api = new AgentsCenterApi(client);
        expect(await api.agents(new AbortController().signal)).toEqual([summary]);
        expect(fetch.mock.calls.map(([, init]) => init.headers.Authorization)).toEqual([
            `Bearer ${first}`,
            `Bearer ${next}`,
        ]);
    });

    it("exchanges before the next read when its local session expired", async () => {
        vi.mocked(fetchAgentsApi).mockResolvedValueOnce(exchange(first)).mockResolvedValueOnce(exchange(next));
        const fetch = vi.fn(async () => Response.json({ agents: [] }));
        vi.stubGlobal("fetch", fetch);
        const now = vi.spyOn(Date, "now").mockReturnValue(0);
        const api = new AgentsCenterApi(client);
        await api.agents(new AbortController().signal);
        now.mockReturnValue(900_000);
        await api.agents(new AbortController().signal);
        expect(fetchAgentsApi).toHaveBeenCalledTimes(2);
    });

    it("shows the read_unavailable message and retries with the same session", async () => {
        vi.mocked(fetchAgentsApi).mockResolvedValueOnce(exchange(first));
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(Response.json({ error: "read_unavailable" }, { status: 503 }))
            .mockResolvedValueOnce(Response.json({ agents: [summary] }));
        vi.stubGlobal("fetch", fetch);
        render(<AgentsCenter client={client} />);
        expect((await screen.findByRole("alert")).textContent).toBe("Could not read right now. Try again.");
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(await screen.findByRole("button", { name: "One" })).toBeTruthy();
        expect(fetchAgentsApi).toHaveBeenCalledOnce();
        expect(fetch.mock.calls.map(([, init]) => init.headers.Authorization)).toEqual([
            `Bearer ${first}`,
            `Bearer ${first}`,
        ]);
    });

    it("explains the signing problem when require reports client_outdated", async () => {
        vi.mocked(fetchAgentsApi).mockResolvedValueOnce({
            response: Response.json({ error: "client_outdated" }, { status: 400 }),
            signingFailure: "no_crypto",
        });
        render(<AgentsCenter client={client} />);
        expect((await screen.findByRole("alert")).textContent).toContain("Encryption must be available");
    });
});
