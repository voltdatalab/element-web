/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test, expect } from "../../element-web-test";

test("keeps the agents center out of the user menu by default", async ({ page, user: _user }) => {
    await page.getByRole("button", { name: "User menu" }).click();
    await expect(page.getByRole("menuitem", { name: "Agents center" })).toHaveCount(0);
});

test.describe("agents center enabled", () => {
    test.use({ config: { clawdia_agents_center: true } });

    test("opens the main view and renews an invalidated service session", async ({ page, user }) => {
        let sessions = 0;
        const agent = {
            id: "one",
            name: "Analyst",
            owner: user.userId,
            status: "ready",
            model: "model",
            factory: null,
            createdBy: null,
            activeDelegations: 0,
        };
        const serviceToken = () => `eas1_${String(sessions).repeat(43)}`;
        await page.route("**/clawdia/session", async (route) => {
            expect(route.request().method()).toBe("POST");
            expect(route.request().headers()["authorization"]).toMatch(/^MatrixOpenID \S+$/);
            expect(route.request().headers()["x-element-agents-proof"]).toMatch(/^v1\./);
            sessions++;
            await route.fulfill({ json: { session: serviceToken(), userId: user.userId, expiresIn: 900 } });
        });
        await page.route("**/clawdia/agents", async (route) => {
            expect(route.request().headers()["authorization"]).toBe(`Bearer ${serviceToken()}`);
            await route.fulfill({ json: { agents: [agent] } });
        });
        await page.route("**/clawdia/agents/one", async (route) => {
            if (sessions === 1) {
                await route.fulfill({ status: 401, json: { error: "unauthorized" } });
                return;
            }
            expect(route.request().headers()["authorization"]).toBe(`Bearer ${serviceToken()}`);
            await route.fulfill({
                json: {
                    ...agent,
                    owner: user.userId,
                    description: "Reviews documents",
                    createdAt: null,
                    model: {
                        provider: "test",
                        coordinator: "sample-model",
                        tiers: {},
                        authMode: "oauth",
                        accountLabel: "Demo",
                        used: [],
                    },
                },
            });
        });
        await page.getByRole("button", { name: "User menu" }).click();
        await page.getByRole("menuitem", { name: "Agents center" }).click();
        await expect(page.getByRole("heading", { name: "Agents center" })).toBeVisible();
        await expect(page.getByRole("cell", { name: user.userId })).toBeVisible();
        await page.getByRole("button", { name: "Analyst" }).click();
        await expect(page.getByText("Reviews documents")).toBeVisible();
        await page.getByRole("tab", { name: "Model and account" }).click();
        await expect(page.getByText("sample-model")).toBeVisible();
        expect(sessions).toBe(2);
    });
});
