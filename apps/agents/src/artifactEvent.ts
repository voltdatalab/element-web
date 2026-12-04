/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import path from "node:path";

/** Content key that marks an HTML file as an agent artifact the Element viewer may open. */
export const AGENT_ARTIFACT_KEY = "org.voltdatalab.agent_artifact";

/**
 * Content of the `m.file` event that delivers one file the agent wrote. Every file stays `text/plain`. An `.html`
 * file also gets the artifact key, which is what Element's viewer looks for, and is named `<name>.html.txt`, so
 * that a client without the viewer, or a downloaded copy opened by double click, shows it as text instead of
 * running it in an ordinary browser tab with network access. The key keeps the original name for the viewer.
 */
export function artifactEventContent(
    filePath: string,
    content: string,
    file: unknown,
    replyTo: string,
): Record<string, unknown> {
    const name = path.posix.basename(filePath);
    const isHtml = name.toLowerCase().endsWith(".html");
    return {
        "msgtype": "m.file",
        "body": isHtml ? `${name}.txt` : name,
        "file": file,
        "info": { mimetype: "text/plain", size: Buffer.byteLength(content) },
        ...(isHtml ? { [AGENT_ARTIFACT_KEY]: { v: 1, kind: "html", name } } : {}),
        "m.relates_to": { "m.in_reply_to": { event_id: replyTo } },
    };
}

/** Whether the service tells new conversations how to write artifacts (`ELEMENT_AGENTS_ARTIFACTS=1`). */
export function artifactInstructionsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.ELEMENT_AGENTS_ARTIFACTS === "1";
}

/**
 * The paragraph that asks for one self-contained HTML and CSS file, without JavaScript, when something visual is
 * wanted: Element shows artifacts with scripts off. It only belongs in a conversation with a workspace (it relies
 * on `write_file`), and is switched on together with Element's `feature_agent_artifacts`: before that, the owner's
 * client can only download the file.
 */
export const ARTIFACT_INSTRUCTIONS =
    " When the user asks for something visual (a chart, a dashboard, a timeline, slides), write it with write_file " +
    "as one self-contained .html file of at most 64 KiB, in HTML and CSS only. Do not use JavaScript at all: it " +
    "does not run there, so write no <script>, no on* attributes and no javascript: URLs. Draw charts and diagrams " +
    "as inline SVG, animate with CSS (transitions and @keyframes), and get interaction from HTML and CSS alone " +
    "(<details>, :hover, :target with in-page #links). Use no external resource of any kind (no links to styles, " +
    "fonts, images or other pages; embed images as data: URIs). Element shows it beside the chat in a sandbox about " +
    "380px wide, with no network, so design for that width. Use the theme variables for every colour: " +
    "var(--ea-fundo), var(--ea-superficie), var(--ea-borda), var(--ea-texto), var(--ea-texto-suave), " +
    "var(--ea-destaque), var(--ea-texto-sobre-destaque), var(--ea-sucesso), var(--ea-alerta), var(--ea-erro), and " +
    "var(--ea-fonte) for the font. Put the visual first, and include clear empty and error states. Links to other " +
    "pages do not open, so do not rely on them.";
