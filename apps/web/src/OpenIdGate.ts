/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { Method, type IOpenIDToken, type MatrixClient } from "matrix-js-sdk/src/matrix";
import { logger } from "matrix-js-sdk/src/logger";

import { _t } from "./languageHandler";
import SdkConfig from "./SdkConfig";
import {
    PROOF_HEADER,
    SESSION_ROUTE,
    sessionProofHeader,
    sha256Base64Url,
    WriteProofUnavailable,
    type SigningFailure,
} from "./AgentsWriteProof";

/*
 * The only place where this Element asks the homeserver for a Matrix OpenID token.
 *
 * An OpenID token names its account to whoever holds it, for an hour, and has no audience. The agents API accepts one
 * as proof of who is creating an agent, so a token handed to anyone else (an integration manager, a widget, Element
 * Call's media server, an identity server, a livestream service) could be replayed there on its owner's behalf. This
 * Element therefore gives OpenID tokens to the agents API only, and no configuration turns that off:
 *  - `fetchAgentsApi` asks for a token for one request to a listed agents API route and puts it in that request's
 *    `Authorization` header. The token never reaches its caller.
 *  - Every other requester calls `refuseOpenIdToken`, which does not contact the homeserver.
 *  - `guardOpenIdFetch` wraps the fetch of the session's Matrix client (see `createMatrixClient`): a request to
 *    `/openid/request_token` that `fetchAgentsApi` did not make (`MatrixClient.getOpenIdToken` called from anywhere,
 *    a module, a dependency) gets a 403 without reaching the homeserver.
 * `OpenIdGate.test.ts` fails when code outside this module asks for a token.
 */

/** Everything in this Element that used to ask for an OpenID token, now refused. */
export enum OpenIdRequester {
    /** `ScalarAuthClient`: the integration manager dialog, sticker packs and the `scalar_token` of its widgets. */
    IntegrationManager = "integration_manager",
    /** `ScalarMessaging`: the integration manager's page asking through `get_open_id_token`. */
    IntegrationManagerPage = "integration_manager_page",
    /** `ElementWidgetDriver.askOpenID`: every widget, Element Call and Jitsi included, also when a module approves it. */
    Widget = "widget",
    /** `IdentityAuthClient`: identity servers (invites by e-mail, contact lookups, discovery settings). */
    IdentityServer = "identity_server",
    /** `Livestream`: the audio livestream of a Jitsi conference. */
    Livestream = "livestream",
}

/** Why a requester got no OpenID token. Its message is meant for the person using this Element. */
export class OpenIdTokenRefusedError extends Error {
    public readonly requester: OpenIdRequester | "unlisted_route";

    public constructor(requester: OpenIdRequester | "unlisted_route") {
        super(_t("clawdia_openid|refused", { brand: SdkConfig.get().brand }));
        this.name = "OpenIdTokenRefusedError";
        this.requester = requester;
    }
}

/** Refuses `requester` an OpenID token without contacting the homeserver, and returns the error to report. */
export function refuseOpenIdToken(requester: OpenIdRequester): OpenIdTokenRefusedError {
    logger.warn(`Refused a Matrix OpenID token to ${requester}: this client gives them only to its agents API`);
    return new OpenIdTokenRefusedError(requester);
}

/** The agents API routes that receive an OpenID token. Fatia 1 adds the session exchange, `/clawdia/session`. */
const AGENTS_API_ROUTES = ["/clawdia/agents", SESSION_ROUTE] as const;
export type AgentsApiRoute = (typeof AGENTS_API_ROUTES)[number];

/** How long to wait for the homeserver's OpenID token before giving up on the request. */
export const OPENID_TIMEOUT_MS = 30_000;
/** How long the agents API may take to answer once it has the token. */
export const AGENTS_API_TIMEOUT_MS = 90_000;

/** What the agents API accepts as a token (`apps/agents/src/openid.ts`); anything else never reaches a header. */
const OPENID_TOKEN = /^[A-Za-z0-9._~+/=-]{1,512}$/;

/**
 * POSTs `init.body` to `route` of this Element's own origin with a new OpenID token in `Authorization: MatrixOpenID`.
 * Each call asks the homeserver for a new token, because the agents API accepts a token once. Signing failure
 * is reported separately from the exchange response so the client can explain a refusal in require mode.
 * @throws when no valid token arrives within {@link OPENID_TIMEOUT_MS}, or `init.signal` aborted while it was awaited;
 * nothing is sent to the agents API then.
 */
export async function fetchAgentsApi(
    client: MatrixClient,
    route: AgentsApiRoute,
    init: { headers?: Record<string, string>; body: string; signal: AbortSignal },
): Promise<{ response: Response; signingFailure?: SigningFailure }> {
    if (!(AGENTS_API_ROUTES as readonly string[]).includes(route)) throw new OpenIdTokenRefusedError("unlisted_route");
    if (route === SESSION_ROUTE && init.body !== "") throw new Error("invalid_session_body");
    init.signal.throwIfAborted();
    const token = await within(requestToken(client), OPENID_TIMEOUT_MS);
    init.signal.throwIfAborted();
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(init.headers ?? {}))
        if (!["authorization", PROOF_HEADER.toLowerCase()].includes(name.toLowerCase())) headers[name] = value;
    headers["Authorization"] = `MatrixOpenID ${token}`;
    let signingFailure: SigningFailure | undefined;
    if (route === SESSION_ROUTE) {
        try {
            headers[PROOF_HEADER] = await sessionProofHeader(client, await sha256Base64Url(token));
        } catch (error) {
            signingFailure = error instanceof WriteProofUnavailable ? error.reason : "signing_failed";
            logger.warn("Could not sign an agents session exchange", signingFailure);
        }
        init.signal.throwIfAborted();
    }
    const response = await fetch(route, {
        method: "POST",
        headers,
        body: init.body,
        redirect: "error",
        signal: AbortSignal.any([init.signal, AbortSignal.timeout(AGENTS_API_TIMEOUT_MS)]),
    });
    return { response, signingFailure };
}

/** Marks the token requests `fetchAgentsApi` makes; `guardOpenIdFetch` removes it before the request leaves. */
const PERMIT_HEADER = "X-Element-OpenID-Permit";
/** Permits of the token requests in flight. Nothing outside this module can read or add one. */
const permits = new Set<string>();

async function requestToken(client: MatrixClient): Promise<string> {
    const permit = globalThis.crypto.randomUUID();
    permits.add(permit);
    try {
        const answer = await client.http.authedRequest<IOpenIDToken>(
            Method.Post,
            `/user/${encodeURIComponent(client.getSafeUserId())}/openid/request_token`,
            undefined,
            {},
            { headers: { [PERMIT_HEADER]: permit } },
        );
        const token = answer?.access_token;
        if (typeof token !== "string" || !OPENID_TOKEN.test(token)) throw new Error("openid_unavailable");
        return token;
    } finally {
        // Kept for the whole request, so the client may retry it after refreshing its access token.
        permits.delete(permit);
    }
}

/** `promise`, or a rejection once `ms` pass without it settling: the homeserver may never answer. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("openid_timeout")), ms);
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** Whether a request to `input` would ask for an OpenID token, however its path is spelled. */
function asksForOpenIdToken(input: RequestInfo | URL): boolean {
    let path: string;
    try {
        path = new URL(input instanceof Request ? input.url : String(input), "http://localhost").pathname;
    } catch {
        return false; // fetch cannot request a URL that does not parse either
    }
    // Also percent-decoded (up to three times), without repeated slashes and in lower case. Only ASCII escapes are
    // decoded, each on its own: the endpoint is ASCII, and an invalid escape elsewhere (`%zz`, a cut UTF-8 sequence)
    // would make decodeURIComponent throw and leave the rest undecoded.
    const spellings = [path];
    for (let i = 0; i < 3; i++) {
        const last = spellings[spellings.length - 1];
        const decoded = last.replace(/%([0-7][0-9a-f])/gi, (_escape, hex: string) =>
            String.fromCharCode(Number.parseInt(hex, 16)),
        );
        if (decoded === last) break;
        spellings.push(decoded);
    }
    return spellings.some((spelling) => spelling.replace(/\/+/g, "/").toLowerCase().includes("/openid/request_token"));
}

/** What a refused token request gets instead of reaching the homeserver. */
function refusal(): Response {
    return new Response(
        JSON.stringify({
            errcode: "M_FORBIDDEN",
            error: "This client gives Matrix OpenID tokens only to its agents API",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
    );
}

/**
 * `inner` (or the global fetch, looked up on each call), except that a request for a Matrix OpenID token passes only
 * when `fetchAgentsApi` made it. Any other gets a 403 `M_FORBIDDEN` answer without reaching the network.
 */
export function guardOpenIdFetch(inner?: typeof globalThis.fetch): typeof globalThis.fetch {
    return (input, init) => {
        const next = inner ?? globalThis.fetch;
        if (!asksForOpenIdToken(input)) return next(input, init);
        const headers = new Headers(init?.headers);
        const permit = headers.get(PERMIT_HEADER);
        headers.delete(PERMIT_HEADER);
        if (!permit || !permits.has(permit)) {
            logger.warn("Refused a request for a Matrix OpenID token that did not come from the agents API client");
            return Promise.resolve(refusal());
        }
        return next(input, { ...init, headers });
    };
}
