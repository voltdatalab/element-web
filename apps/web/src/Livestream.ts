/*
Copyright 2024 New Vector Ltd.
Copyright 2021 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { type ClientWidgetApi } from "matrix-widget-api";
import { type MatrixClient } from "matrix-js-sdk/src/matrix";

import SdkConfig from "./SdkConfig";
import { OpenIdRequester, refuseOpenIdToken } from "./OpenIdGate";

export function getConfigLivestreamUrl(): string | undefined {
    return SdkConfig.get("audio_stream_url");
}

export async function startJitsiAudioLivestream(
    matrixClient: MatrixClient,
    widgetApi: ClientWidgetApi,
    roomId: string,
): Promise<void> {
    // Creating the stream would hand the livestream service a Matrix OpenID token, which this Element gives only to its
    // agents API (see OpenIdGate), so the stream is never created and the widget is never told to start it.
    throw refuseOpenIdToken(OpenIdRequester.Livestream);
}
