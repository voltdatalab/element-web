/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { type ArtifactTheme } from "./protocol";

/**
 * The colours an artifact is asked to use, as CSS custom properties, so that it matches Element's light or
 * dark theme without spending its size limit on a palette. Values follow Compound's semantic tokens.
 */
const THEME_TOKENS: Record<ArtifactTheme, Record<string, string>> = {
    light: {
        "--ea-fundo": "#ffffff",
        "--ea-superficie": "#f0f2f5",
        "--ea-borda": "#e1e6ec",
        "--ea-texto": "#1b1d22",
        "--ea-texto-suave": "#656d77",
        "--ea-destaque": "#007a61",
        "--ea-texto-sobre-destaque": "#ffffff",
        "--ea-sucesso": "#007a61",
        "--ea-alerta": "#b74a00",
        "--ea-erro": "#d51928",
    },
    dark: {
        "--ea-fundo": "#101317",
        "--ea-superficie": "#1d1f24",
        "--ea-borda": "#2f3237",
        "--ea-texto": "#ebeef2",
        "--ea-texto-suave": "#9199a4",
        "--ea-destaque": "#1ab78f",
        "--ea-texto-sobre-destaque": "#101317",
        "--ea-sucesso": "#1ab78f",
        "--ea-alerta": "#f29b4b",
        "--ea-erro": "#ff5b55",
    },
};

const FONT_FAMILY = 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

/**
 * The stylesheet put in front of the artifact: the tokens, and defaults that use them. The defaults sit
 * in `:where()` so that any rule of the artifact's own wins over them.
 */
export function themeStylesheet(theme: ArtifactTheme): string {
    const tokens = Object.entries(THEME_TOKENS[theme])
        .map(([name, value]) => `${name}: ${value};`)
        .join(" ");

    return (
        `:root { color-scheme: ${theme}; ${tokens} --ea-fonte: ${FONT_FAMILY}; } ` +
        ":where(html) { background: var(--ea-fundo); color: var(--ea-texto); font-family: var(--ea-fonte); } " +
        ":where(a) { color: var(--ea-destaque); }"
    );
}
