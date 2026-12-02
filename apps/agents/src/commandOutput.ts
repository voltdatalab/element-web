/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { secretLabels, secretMatches } from "./secretBarrier.ts";

/** Captured bytes per stream; a longer stream is suppressed as a whole in the pilot. */
export const streamLimit = 16_384;

/** What the guest reported about one stream, besides its text. */
export interface StreamMeta {
    bytes?: unknown;
    truncated?: unknown;
    /** The guest stopped reading before the end of the stream. */
    incomplete?: unknown;
}

/**
 * The only form of command output that reaches Pi: a cut stream is suppressed, an unclosed private key suppresses the
 * whole stream, and every credential the secret barrier recognizes is replaced by its kind. The raw text is never
 * persisted or logged outside the VM.
 */
export function presentStream(text: unknown, meta: StreamMeta | undefined): string {
    const raw = typeof text === "string" ? text : "";
    const bytes = typeof meta?.bytes === "number" ? meta.bytes : Buffer.byteLength(raw);
    if (meta?.truncated === true || bytes > streamLimit || Buffer.byteLength(raw) > streamLimit)
        return `[saída suprimida: ${bytes} bytes; maior que 16 KiB]`;
    if (meta?.incomplete === true) return "[saída suprimida: leitura incompleta]";
    const matches = secretMatches(raw);
    if (matches.some((match) => match.end < 0)) return "[saída suprimida: chave privada sem o fim do bloco]";
    let shown = "";
    let at = 0;
    for (const match of matches) {
        // Overlapping recognizers: the first one already covers this part.
        if (match.end <= at) continue;
        shown += raw.slice(at, Math.max(at, match.start)) + `[segredo removido: ${secretLabels[match.kind]}]`;
        at = match.end;
    }
    return shown + raw.slice(at);
}
