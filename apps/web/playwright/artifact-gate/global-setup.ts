/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import fs from "node:fs";
import path from "node:path";

import { startGateServers } from "./baits";

/** Serve the built app and start the baits for the whole run; the spec reads their record over HTTP. */
export default async function globalSetup(): Promise<() => Promise<void>> {
    const webappDir = path.resolve(import.meta.dirname, "../../webapp");
    if (!fs.existsSync(path.join(webappDir, "usercontent/artifact/index.html"))) {
        throw new Error(`No built app with an artifact target in ${webappDir}; run \`pnpm build\` in apps/web first`);
    }

    const withDns = process.env.ARTIFACT_GATE_DNS === "1";
    const servers = await startGateServers({ webappDir, withDns });
    process.env.ARTIFACT_GATE_BAIT_ADDRESS = servers.baitAddress;

    return servers.close;
}
