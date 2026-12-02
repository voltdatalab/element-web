/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import React, { type JSX } from "react";

import type { Meta, StoryObj } from "@storybook/react-vite";
import { ArtifactViewerView, type ArtifactViewerViewProps } from "./ArtifactViewerView";

/** What an agent's artifact looks like on the surface; in the app it is a sandboxed frame. */
function SampleArtifact(): JSX.Element {
    return (
        <div style={{ padding: 16, font: "var(--cpd-font-body-md-regular)" }}>
            <h2 style={{ marginTop: 0 }}>Vendas por trimestre</h2>
            {[40, 65, 52, 80].map((value, index) => (
                <div key={index} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                    <span style={{ width: 24 }}>T{index + 1}</span>
                    <div style={{ height: 16, width: `${value}%`, background: "var(--cpd-color-bg-accent-rest)" }} />
                </div>
            ))}
        </div>
    );
}

function ArtifactViewerStory(props: ArtifactViewerViewProps): JSX.Element {
    return (
        <div style={{ width: 380, height: 560 }}>
            <ArtifactViewerView {...props}>
                <SampleArtifact />
            </ArtifactViewerView>
        </div>
    );
}

const meta = {
    title: "Room/Right Panel/ArtifactViewerView",
    component: ArtifactViewerStory,
    tags: ["autodocs"],
    parameters: {
        layout: "centered",
    },
    argTypes: {
        status: {
            options: ["loading", "ready", "error"],
            control: { type: "select" },
        },
    },
    args: {
        status: "ready",
        agentName: "Clawdia",
    },
} satisfies Meta<typeof ArtifactViewerStory>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {};

export const Loading: Story = {
    args: {
        status: "loading",
    },
};

export const ErrorState: Story = {
    args: {
        status: "error",
    },
};

export const UnsupportedBrowser: Story = {
    args: {
        unsupported: true,
    },
};
