/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
    AGENT_ARTIFACT_KEY,
    ARTIFACT_INSTRUCTIONS,
    artifactEventContent,
    artifactInstructionsEnabled,
} from "./artifactEvent.ts";
import { PiConversation, conversationInstructions } from "./pi.ts";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";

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

void test("the artifact instructions are on only with ELEMENT_AGENTS_ARTIFACTS=1", () => {
    assert.equal(artifactInstructionsEnabled({}), false);
    assert.equal(artifactInstructionsEnabled({ ELEMENT_AGENTS_ARTIFACTS: "1" }), true);
    for (const value of ["0", "true", "yes", " 1", ""]) {
        assert.equal(artifactInstructionsEnabled({ ELEMENT_AGENTS_ARTIFACTS: value }), false, value);
    }
});

void test("the artifact paragraph goes only into a conversation with a workspace", () => {
    const withWorkspace = conversationInstructions("Nome", "Desc", true, undefined, true);
    assert.ok(withWorkspace.endsWith(`persists across machine restarts.${ARTIFACT_INSTRUCTIONS}`));
    assert.equal(conversationInstructions("Nome", "Desc", true), withWorkspace.replace(ARTIFACT_INSTRUCTIONS, ""));
    assert.equal(
        conversationInstructions("Nome", "Desc", false, undefined, true),
        conversationInstructions("Nome", "Desc", false),
    );
    for (const required of [
        "self-contained .html",
        "HTML and CSS only",
        "Do not use JavaScript",
        "inline SVG",
        "@keyframes",
        "64 KiB",
        "380px",
        "var(--ea-destaque)",
        "data: URIs",
    ]) {
        assert.ok(ARTIFACT_INSTRUCTIONS.includes(required), required);
    }
    // Nothing in it may invite a script.
    assert.doesNotMatch(ARTIFACT_INSTRUCTIONS, /inline CSS and JavaScript|JavaScript only/);
});

/** Open a DM the way the service does, with a faux model standing in for `provider`, and read back its instructions. */
async function openAndRead(
    t: TestContext,
    file: string,
    env: string | undefined,
    { provider = "faux", childTurns }: { provider?: string; childTurns?: number } = {},
): Promise<string | undefined> {
    const previous = process.env.ELEMENT_AGENTS_ARTIFACTS;
    if (env === undefined) delete process.env.ELEMENT_AGENTS_ARTIFACTS;
    else process.env.ELEMENT_AGENTS_ARTIFACTS = env;
    t.after(() => {
        if (previous === undefined) delete process.env.ELEMENT_AGENTS_ARTIFACTS;
        else process.env.ELEMENT_AGENTS_ARTIFACTS = previous;
    });

    const faux = fauxProvider({ provider });
    const install = () => {
        const models = createModels();
        models.setProvider(faux.provider);
        return { models, provider };
    };
    const machine = { ensure: async () => {} } as unknown as FirecrackerMachine;
    const modelId = faux.models[0].id;
    const conversation = await PiConversation.open(
        file,
        "Nome",
        "Desc",
        modelId,
        { machine, record: () => {} },
        undefined,
        install,
        undefined,
        undefined,
        childTurns,
    );
    await conversation.close();

    const models = createModels();
    models.setProvider(faux.provider);
    const harness = await Harness.open(
        await openNodeSqliteStorage(file),
        { models, registry: createRegistry() },
        BACKGROUND_CONTEXT,
    );
    try {
        const root = await harness.root(BACKGROUND_CONTEXT, {
            agent: { model: { provider, modelId }, instructions: "unused: the conversation exists", maxTurns: 1 },
        });
        return (await root.agent(BACKGROUND_CONTEXT)).instructions;
    } finally {
        await harness.close(BACKGROUND_CONTEXT);
    }
}

function tempFile(t: TestContext): string {
    const dir = mkdtempSync(path.join(tmpdir(), "clawdia-artifacts-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, "pi.sqlite");
}

void test("a new DM gets the artifact paragraph only with the variable on", async (t) => {
    assert.ok(!(await openAndRead(t, tempFile(t), undefined))?.includes(ARTIFACT_INSTRUCTIONS));
    assert.ok(!(await openAndRead(t, tempFile(t), "0"))?.includes(ARTIFACT_INSTRUCTIONS));
    assert.ok((await openAndRead(t, tempFile(t), "1"))?.includes(ARTIFACT_INSTRUCTIONS));
});

void test("an existing DM is not told about artifacts when the variable is turned on", async (t) => {
    const file = tempFile(t);
    const before = await openAndRead(t, file, undefined);
    assert.equal(await openAndRead(t, file, "1"), before);
});

void test("reconfiguring a DM keeps the paragraph it started with, and never adds it to one that did not", async (t) => {
    // A child-turn open reconfigures the root on every open, like a DM bound to a factory.
    const options = { provider: "openai-codex", childTurns: 2 };
    const started = tempFile(t);
    assert.ok((await openAndRead(t, started, "1", options))?.includes(ARTIFACT_INSTRUCTIONS));
    assert.ok((await openAndRead(t, started, "1", options))?.includes(ARTIFACT_INSTRUCTIONS));
    // Turned off, the paragraph goes with the next reconfiguration.
    assert.ok(!(await openAndRead(t, started, undefined, options))?.includes(ARTIFACT_INSTRUCTIONS));

    const existing = tempFile(t);
    assert.ok(!(await openAndRead(t, existing, undefined, options))?.includes(ARTIFACT_INSTRUCTIONS));
    assert.ok(!(await openAndRead(t, existing, "1", options))?.includes(ARTIFACT_INSTRUCTIONS));
});
