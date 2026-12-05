/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/** Read a JSON response without retaining more than maxBytes. */
export async function boundedJson(response: Response, maxBytes: number, tooLarge: Error): Promise<unknown> {
    if (Number(response.headers.get("content-length")) > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw tooLarge;
    }
    if (!response.body) return undefined;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
            size += part.value.byteLength;
            if (size > maxBytes) break;
            chunks.push(part.value);
        }
    } catch {
        return undefined;
    }
    if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge;
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        return undefined;
    }
}
