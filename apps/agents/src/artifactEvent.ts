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
