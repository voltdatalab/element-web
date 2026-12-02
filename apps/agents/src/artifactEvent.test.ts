/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { AGENT_ARTIFACT_KEY, artifactEventContent } from "./artifactEvent.ts";

const FILE = { url: "mxc://test/file", key: { k: "secret" }, iv: "iv", hashes: { sha256: "digest" }, v: "v2" };

void test("an .html file is marked as an artifact and named .html.txt, still as text/plain", () => {
    const html = "<!doctype html><p>Olá</p>";
    assert.deepEqual(artifactEventContent("relatorios/painel.html", html, FILE, "$turn"), {
        "msgtype": "m.file",
        "body": "painel.html.txt",
        "file": FILE,
        "info": { mimetype: "text/plain", size: Buffer.byteLength(html) },
        [AGENT_ARTIFACT_KEY]: { v: 1, kind: "html", name: "painel.html" },
        "m.relates_to": { "m.in_reply_to": { event_id: "$turn" } },
    });
    // The size is in bytes: "á" takes two.
    assert.equal(html.length, 25);
    assert.equal(Buffer.byteLength(html), 26);
});

void test("the extension is matched without regard to case", () => {
    const content = artifactEventContent("Painel.HTML", "<p>x</p>", FILE, "$turn");
    assert.equal(content.body, "Painel.HTML.txt");
    assert.deepEqual(content[AGENT_ARTIFACT_KEY], { v: 1, kind: "html", name: "Painel.HTML" });
});

void test("any other file keeps its name and gets no artifact key", () => {
    for (const name of ["notas.txt", "README.md", "pagina.htm", "html", "dados.html.json", "x.xhtml"]) {
        const content = artifactEventContent(name, "texto", FILE, "$turn");
        assert.equal(content.body, name, name);
        assert.equal(AGENT_ARTIFACT_KEY in content, false, name);
        assert.deepEqual(content.info, { mimetype: "text/plain", size: 5 }, name);
    }
});
