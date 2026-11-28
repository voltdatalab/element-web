/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

// Loaded explicitly by the real Matrix integration test, never by the service entrypoint.
import { mock } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { PiConversation } from "../pi.ts";

if (process.env.NODE_ENV !== "test") throw new Error("Test fixture requires NODE_ENV=test");
// Keep the service's catalog preflight, saved-root checks and conversation code on the real path.
mock.method(PiConversation, "installationModels", () => {
    const provider = "openai";
    const models = createModels();
    const faux = fauxProvider({ provider });
    faux.setResponses(Array.from({ length: 50 }, () => fauxAssistantMessage("Pi respondeu pela DM criptografada.")));
    models.setProvider(faux.provider);
    return { models, provider };
});
