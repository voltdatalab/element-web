/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/** What the probe reports; no response content. */
export interface ProbeResult {
    status: number;
    /** Anthropic routed the request to metered extra usage (the third-party billing classifier). */
    extraUsage: boolean;
    errorType?: string;
}

/**
 * One minimal request with one tool through the running proxy, as the Element Agents API would send it. Run by the
 * operator after a login; it spends a few tokens of the subscription.
 */
export async function runProbe(options: {
    url: string;
    key: string;
    model: string;
    transport: typeof fetch;
}): Promise<ProbeResult> {
    const response = await options.transport(`${options.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": options.key, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
            model: options.model,
            max_tokens: 32,
            system: "You are a helpful assistant. Reply briefly.",
            tools: [
                {
                    name: "read_file",
                    description: "Read a file from the workspace.",
                    input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
                },
            ],
            messages: [{ role: "user", content: "Reply with the single word OK." }],
        }),
        signal: AbortSignal.timeout(60_000),
    });
    let body: unknown;
    try {
        body = JSON.parse(await response.text());
    } catch {
        body = undefined;
    }
    const error = (body as { error?: { type?: unknown; message?: unknown } } | undefined)?.error;
    const message = typeof error?.message === "string" ? error.message : "";
    // The proxy's own refusals carry a fixed `anthropic_proxy_*` code; Anthropic's carry an error type.
    const errorType = response.ok
        ? undefined
        : /^anthropic_proxy_[a-z_]+$/u.test(message)
          ? message
          : typeof error?.type === "string" && /^[a-z_]{1,64}$/u.test(error.type)
            ? error.type
            : "unknown";
    return {
        status: response.status,
        extraUsage: response.status === 400 && /extra usage/iu.test(message),
        ...(errorType ? { errorType } : {}),
    };
}

/** One line for the operator. */
export function probeReport(result: ProbeResult): string {
    return (
        `status=${result.status} extra_usage=${result.extraUsage ? "yes" : "no"}` +
        (result.errorType ? ` error=${result.errorType}` : "")
    );
}
