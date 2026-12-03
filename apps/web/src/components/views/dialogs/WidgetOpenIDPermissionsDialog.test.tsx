/*
Copyright 2025 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import React from "react";
import { render } from "test-utils-rtl";
import { describe, it, expect, vi, beforeEach } from "vitest";

import { stubClient } from "test-utils";
import WidgetOpenIDPermissionsDialog from "./WidgetOpenIDPermissionsDialog";

vi.mock("react-focus-lock");

describe("WidgetOpenIDPermissionsDialog", () => {
    const mockWidget = {
        id: "test-widget",
        name: "Test Widget",
        templateUrl: "https://imawidget",
    } as any;

    const onFinished = vi.fn();

    beforeEach(() => {
        stubClient();
        onFinished.mockClear();
    });

    it("tells the person the widget was refused their identity, with nothing to allow or remember", () => {
        const dialog = render(<WidgetOpenIDPermissionsDialog widget={mockWidget} onFinished={onFinished} />);

        expect(dialog.getByText("Identity not shared")).toBeInTheDocument();
        expect(dialog.getByText(/shares your Matrix identity only with its agents service/)).toBeInTheDocument();
        expect(dialog.getByText("https://imawidget")).toBeInTheDocument();
        expect(dialog.queryByText("Allow this widget to verify your identity")).toBeNull();
        expect(dialog.queryByRole("switch")).toBeNull();
        expect(dialog.queryByRole("checkbox")).toBeNull();
        dialog.getByRole("button", { name: "OK" }).click();
        expect(onFinished).toHaveBeenCalledOnce();
        expect(dialog.asFragment()).toMatchSnapshot();
    });
});
