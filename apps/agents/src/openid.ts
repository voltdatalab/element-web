/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";

/**
 * `Authorization: MatrixOpenID <token>` carries a Matrix OpenID token
 * (`POST /_matrix/client/v3/user/{userId}/openid/request_token`). A distinct scheme keeps it apart from the
 * `Bearer` credentials of this API, so a token is never tried as anything else.
 */
export const OPENID_SCHEME = "MatrixOpenID ";

/**
 * The longest a homeserver keeps an OpenID token valid. Synapse fixes 3600 s (`expires_in` of `request_token`);
 * userinfo does not say when a token expires, so a spent token is remembered for this long plus a margin.
 */
export const OPENID_LIFETIME_MS = 65 * 60_000;

/** OpenID tokens accepted for verification: printable, URL-safe and bounded (Synapse issues 24 letters). */
const OPENID_TOKEN = /^[A-Za-z0-9._~+/=-]{1,512}$/;

/** The largest userinfo answer read. Synapse answers `{"sub": …}` in well under 1 KiB. */
export const MAX_USERINFO_BYTES = 64 * 1024;

/** The homeserver could not answer who generated a token. The code never carries the token, the URL or a user. */
export class OpenIdUnavailable extends Error {
    public readonly code: string;

    public constructor(code: string) {
        super(code);
        this.name = "OpenIdUnavailable";
        this.code = code;
    }
}

/** Whether `token` has the shape this service sends to the homeserver at all. */
export function isOpenIdToken(token: string): boolean {
    return OPENID_TOKEN.test(token);
}

/**
 * Ask the installation's homeserver who generated an OpenID token, at the endpoint the specification defines for it:
 * `GET /_matrix/federation/v1/openid/userinfo?access_token=…` ("Requires authentication: No"; the token goes only in
 * that query parameter, which Synapse redacts from its logs). The homeserver comes from the service configuration,
 * never from the request, and the `matrix_server_name` a client holds is ignored. Redirects are refused, so the token
 * reaches only that origin.
 *
 * Returns the user ID, or `null` when the homeserver answers 401 `M_UNKNOWN_TOKEN` (a token it does not know or that
 * expired). Anything else throws {@link OpenIdUnavailable}: an unreachable homeserver, a listener without the endpoint
 * (404), an answer without `sub` or one larger than {@link MAX_USERINFO_BYTES}.
 */
export async function openIdUser(homeserver: string, token: string): Promise<string | null> {
    let response: Response;
    try {
        response = await fetch(
            `${homeserver}/_matrix/federation/v1/openid/userinfo?access_token=${encodeURIComponent(token)}`,
            { method: "GET", redirect: "error", signal: AbortSignal.timeout(10_000) },
        );
    } catch {
        throw new OpenIdUnavailable("openid_unreachable");
    }
    const body = (await boundedJson(response)) as { sub?: unknown; errcode?: unknown } | undefined;
    if (response.status === 401 && body?.errcode === "M_UNKNOWN_TOKEN") return null;
    if (response.status !== 200) throw new OpenIdUnavailable(`openid_${response.status}`);
    if (typeof body?.sub !== "string") throw new OpenIdUnavailable("openid_invalid_answer");
    return body.sub;
}

/**
 * The JSON body of a userinfo answer, read up to {@link MAX_USERINFO_BYTES} and never kept beyond that: a larger
 * answer, declared or streamed, is cancelled and throws {@link OpenIdUnavailable}. A body that is not JSON, or whose
 * read fails (the deadline of the request covers it), is `undefined`.
 */
async function boundedJson(response: Response): Promise<unknown> {
    const tooLarge = new OpenIdUnavailable("openid_answer_too_large");
    if (Number(response.headers.get("content-length")) > MAX_USERINFO_BYTES) {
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
            if (size > MAX_USERINFO_BYTES) break;
            chunks.push(part.value);
        }
    } catch {
        return undefined;
    }
    if (size > MAX_USERINFO_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge;
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        return undefined;
    }
}

/**
 * A user ID of exactly this server: `@localpart:server_name`, with the localpart up to the first `:`. The
 * specification requires the caller of userinfo to check that the user is on the server it asked.
 */
export function isLocalUser(userId: string, serverName: string): boolean {
    const colon = userId.indexOf(":");
    return userId.length <= 255 && userId.startsWith("@") && colon > 1 && userId.slice(colon + 1) === serverName;
}

/**
 * OpenID tokens this process already accepted, by SHA-256, until the homeserver would have expired them. A token is
 * exchanged once: the same token presented again is refused even while the homeserver still knows it. The record is
 * memory only, so a restart forgets it (a token spent before a restart is accepted once more while it is valid).
 */
export class SpentOpenIdTokens {
    private readonly spent = new Map<string, number>();
    private readonly now: () => number;
    private readonly capacity: number;

    public constructor(now: () => number, capacity = 4096) {
        this.now = now;
        this.capacity = capacity;
    }

    private static key(token: string): string {
        return createHash("sha256").update(token).digest("base64url");
    }

    private prune(): void {
        const now = this.now();
        for (const [key, until] of this.spent) if (until <= now) this.spent.delete(key);
    }

    public has(token: string): boolean {
        const until = this.spent.get(SpentOpenIdTokens.key(token));
        return until !== undefined && until > this.now();
    }

    /**
     * Record `token` as spent. `reused` when it already was (two requests racing with one token), `full` when the
     * record holds `capacity` live tokens: the token is then refused, never accepted unrecorded.
     */
    public spend(token: string): "spent" | "reused" | "full" {
        if (this.has(token)) return "reused";
        if (this.spent.size >= this.capacity) this.prune();
        if (this.spent.size >= this.capacity) return "full";
        this.spent.set(SpentOpenIdTokens.key(token), this.now() + OPENID_LIFETIME_MS);
        return "spent";
    }
}
