/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { type IOpenIDCredentials, type WidgetApi } from "matrix-widget-api";
import { logger } from "matrix-js-sdk/src/logger";

/** What the page says instead of its join button when the conference needs an identity Element does not give. */
export const IDENTITY_NOT_SHARED =
    "This conference needs to verify your Matrix identity, which this app does not share with Jitsi.";

/**
 * Asks Element for the person's OpenID token, which a conference with `openidtoken-jwt` auth needs. Resolves to
 * undefined, and never rejects, when there is no widget API to ask or Element refuses. This Element gives OpenID tokens
 * only to its agents API (see `OpenIdGate`), so it always refuses.
 */
export async function requestIdentity(widgetApi: WidgetApi | undefined): Promise<IOpenIDCredentials | undefined> {
    if (!widgetApi) return undefined;
    try {
        return await widgetApi.requestOpenIDConnectToken();
    } catch (e) {
        logger.warn("Element did not verify the person's identity for the conference", e);
        return undefined;
    }
}
