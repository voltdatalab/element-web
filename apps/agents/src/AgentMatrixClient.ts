/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { type CryptoClient, MatrixClient } from "matrix-bot-sdk";
import type { SharingSync } from "./roomSharingTypes.ts";

const operation = new AsyncLocalStorage<string>();
/** The agent whose client does the work: its requests and its sync loop, with the SDK's log lines inside them. */
const agentScope = new AsyncLocalStorage<string>();
/** Errors that came out of a homeserver request of an agent client: network, timeout or any HTTP status. */
const requestFailures = new WeakSet<object>();
/** True for an error of a homeserver request made by an agent client, not for a local error with a similar code. */
export const isRequestFailure = (error: unknown): boolean =>
    typeof error === "object" && error !== null && requestFailures.has(error);
/** Network and TLS failures of the SDK's request library that the lines name; others are printed as `unknown`. */
const networkCodes = new Set([
    "ECONNRESET",
    "ETIMEDOUT",
    "ECONNREFUSED",
    "ESOCKETTIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "EPIPE",
    "ECONNABORTED",
    "EPROTO",
    "CERT_HAS_EXPIRED",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
]);
const errorCodes = new Set([
    "M_NOT_FOUND",
    "M_FORBIDDEN",
    "M_UNKNOWN_TOKEN",
    "M_LIMIT_EXCEEDED",
    "M_UNRECOGNIZED",
    ...networkCodes,
]);

/** Emit only local operation labels, recognized SDK error codes and, last, the agent whose client failed. */
export function logMatrixError(module: string, message: unknown, detail?: unknown): void {
    const http = module === "MatrixHttpClient";
    const code =
        http && detail && typeof detail === "object"
            ? "errcode" in detail
                ? detail.errcode
                : "code" in detail
                  ? detail.code
                  : undefined
            : undefined;
    const label = http
        ? (operation.getStore() ?? "http")
        : module === "MatrixClientLite" && typeof message === "string" && message.startsWith("Error handling sync ")
          ? "sync_loop"
          : module === "MatrixClientLite" && typeof message === "string" && message.startsWith("Decryption error on ")
            ? "decrypt"
            : "sdk";
    const agent = agentScope.getStore();
    console.error(
        "Matrix client operation failed",
        label,
        typeof code === "string" && errorCodes.has(code) ? code : "unknown",
        ...(agent ? [agent] : []),
    );
}

/** A failed Matrix operation, described without any text from the homeserver. */
export interface MatrixFailure {
    /** A Matrix `M_*` code, a network code, `http_<status>`, one of the service's `matrix_*` codes, or `unknown`. */
    code: string;
    /**
     * A failed request of an agent client that may succeed later: a network or TLS failure of any code, a timeout, an
     * HTTP status without a Matrix error (from a proxy or a barrier in front of the homeserver), a 5xx or a 429. Not a
     * Matrix error the homeserver answered with in a 4xx (`M_FORBIDDEN`, `M_UNKNOWN_TOKEN` and the like).
     */
    transient: boolean;
    /** `M_UNKNOWN_TOKEN`: the homeserver no longer accepts the access token. */
    tokenRejected: boolean;
    /** The homeserver marked the rejection as a soft logout. */
    softLogout: boolean;
}

/**
 * Describe an error of the SDK client (a `MatrixError` for any body with an `errcode`, the response itself for another
 * non-2xx, or an error of its request library) or of the service. Only a failed request of an agent client can be
 * transient, so a failure of the service's own homeserver calls (`matrixRequest`, provisioning), of the microVM or a
 * local error never is, whatever its code.
 */
export function matrixFailure(error: unknown): MatrixFailure {
    const { errcode, statusCode, code, message, body } = (error ?? {}) as Record<string, unknown>;
    const status = typeof statusCode === "number" ? statusCode : undefined;
    const matrix = typeof errcode === "string" && /^M_[A-Z_]{1,60}$/.test(errcode) ? errcode : undefined;
    const network = typeof code === "string" && networkCodes.has(code) ? code : undefined;
    const own = typeof message === "string" && /^matrix_[a-z0-9_]{1,40}$/.test(message) ? message : undefined;
    // The homeserver itself refused the request: a Matrix error in a 4xx other than 429.
    const refused = typeof errcode === "string" && status !== undefined && status < 500 && status !== 429;
    return {
        code: matrix ?? network ?? (status === undefined ? (own ?? "unknown") : `http_${status}`),
        // Without a status, the request library failed: with a code for the network or TLS, without one for a bad URL.
        transient: isRequestFailure(error) && (status === undefined ? typeof code === "string" : !refused),
        tokenRejected: matrix === "M_UNKNOWN_TOKEN",
        softLogout:
            matrix === "M_UNKNOWN_TOKEN" && (body as { soft_logout?: unknown } | undefined)?.soft_logout === true,
    };
}

const seconds = (ms: number): number => Math.round(ms / 1000);
/** Between `/sync` attempts while the homeserver rejects the access token. */
const tokenRetryMs = 300_000;

/** Log an outage at its first failure, then at most once a minute while it lasts, and once when it ends. */
class Outage {
    private readonly name: string;
    private began: number | undefined;
    private attempts = 0;
    private logged = 0;

    public constructor(name: string) {
        this.name = name;
    }

    public failed(agent: string, code: string, now: number): void {
        this.attempts++;
        if (this.began === undefined) this.began = now;
        else if (now - this.logged < 60_000) return;
        this.logged = now;
        console.error(
            `Agent ${this.name} failing`,
            agent,
            code,
            `attempts=${this.attempts}`,
            `duration=${seconds(now - this.began)}s`,
        );
    }

    public resumed(agent: string, now: number): void {
        if (this.began === undefined) return;
        console.log(
            `Agent ${this.name} resumed`,
            agent,
            `attempts=${this.attempts}`,
            `duration=${seconds(now - this.began)}s`,
        );
        this.began = undefined;
        this.attempts = 0;
    }
}

/** Commit admissions and initial-room boundaries before persisting the SDK sync cursor. */
export class AgentMatrixClient extends MatrixClient {
    public constructor(...args: ConstructorParameters<typeof MatrixClient>) {
        super(...args);
        if (this.crypto) this.keepSyncThroughCryptoRequests(this.crypto);
        this.catchListenerFailures();
    }

    public override doRequest(...args: Parameters<MatrixClient["doRequest"]>): ReturnType<MatrixClient["doRequest"]> {
        const [method, endpoint] = args;
        let label = "http";
        if (method === "GET" && typeof endpoint === "string") {
            if (/^\/_matrix\/client\/v3\/user\/[^/]+\/account_data\/m\.direct$/u.test(endpoint)) label = "direct_map";
            else if (endpoint === "/_matrix/client/v3/account/whoami") label = "whoami";
            else if (endpoint === "/_matrix/client/v3/joined_rooms") label = "joined_rooms";
            else if (endpoint === "/_matrix/client/v3/sync") label = "sync";
            else if (endpoint.includes("/state/m.room.encryption")) label = "room_encryption";
            else if (endpoint.includes("/state/m.room.history_visibility")) label = "history_visibility";
        }
        return this.scoped(() => operation.run(label, () => super.doRequest(...args))).catch((error: unknown) => {
            if (typeof error === "object" && error !== null) requestFailures.add(error);
            throw error;
        });
    }

    protected override persistTokenAfterSync = true;
    public decisionsEnabled = false;
    /** The agent this client serves; its ID names the agent in the client's failure lines and is not a secret. */
    public agentId?: string;
    public beforeSync?: (batch: SharingSync) => void | Promise<void>;
    public afterSync?: (batch: SharingSync) => void;
    /**
     * True once the owner's listeners stopped admitting events (service shutdown). The flag must never go back to
     * false: a batch that finishes processing while it is true may have lost events, so it is never acknowledged.
     */
    public admissionClosed?: () => boolean;
    private stopRequested = false;
    private readonly stopped = new AbortController();
    private readonly syncOutage = new Outage("sync");
    /** The homeserver rejected the access token on the last `/sync`. */
    private tokenRejected = false;
    private readonly cryptoOutage = new Outage("crypto requests");
    /** Rooms whose crypto tracking failed on a request, by room ID, until a retry after a batch succeeds. */
    private readonly tracking = new Map<string, { kind: string; retries: number }>();
    private retryingTracking = false;
    private trackRoom?: (roomId: string) => Promise<void>;

    /**
     * The sync loop begins inside `start` and keeps its scope, so the SDK's sync and decryption lines name the agent.
     * The loop is the last step of the SDK's `start`, so a client whose start failed never synced: its crypto machine
     * is closed, since a later attempt opens the same crypto store with a new client.
     */
    public override start(...args: Parameters<MatrixClient["start"]>): ReturnType<MatrixClient["start"]> {
        return this.scoped(() => super.start(...args)).catch((error: unknown) => {
            try {
                (
                    this.crypto as unknown as { engine?: { machine: { close(): void } } } | undefined
                )?.engine?.machine.close();
            } catch {
                // The start's own failure is the one to report.
            }
            throw error;
        });
    }

    public override stop(): void {
        this.stopRequested = true;
        this.stopped.abort();
        super.stop();
    }

    /**
     * Count the failed long-polls of an outage; the SDK retries them after 5 to 15 s. A rejected access token
     * (`M_UNKNOWN_TOKEN`, soft logout or not) is said once, clearly, and the next `/sync` waits 5 minutes: the service
     * cannot log the agent in again (its password is not kept), and the homeserver may accept the token again after a
     * restore or migration, so the agent keeps trying without filling the logs. `stop()` ends the wait.
     */
    protected override async doSync(token: string): Promise<unknown> {
        try {
            const response = await super.doSync(token);
            this.tokenRejected = false;
            return response;
        } catch (error) {
            if (!this.stopRequested) {
                const failure = matrixFailure(error);
                this.syncOutage.failed(this.who, failure.code, this.clock());
                if (failure.tokenRejected) {
                    if (!this.tokenRejected)
                        console.error(
                            "Agent Matrix token rejected",
                            this.who,
                            failure.code,
                            `soft_logout=${failure.softLogout}`,
                            `retry_every=${seconds(tokenRetryMs)}s`,
                        );
                    this.tokenRejected = true;
                    await this.tokenPause(tokenRetryMs, this.stopped.signal).catch(() => undefined);
                }
            }
            throw error;
        }
    }

    /** The wait before the next `/sync` with a rejected token; tests replace it. */
    protected tokenPause(ms: number, signal: AbortSignal): Promise<unknown> {
        return sleep(ms, undefined, { signal, ref: false });
    }

    protected override async processSync(
        batch: SharingSync,
        emit?: (event: string, ...payload: unknown[]) => Promise<unknown>,
    ): Promise<void> {
        try {
            if (!this.decisionsEnabled) {
                void this.beforeSync?.(batch);
                await super.processSync(batch, emit);
                this.acknowledge(batch);
                this.synced();
                return;
            }
            await this.beforeSync?.(batch);
            // The SDK catches exceptions from decrypted-event listeners as decryption errors. Keep an admission
            // failure outside that catch and suppress subsequent dispatch until the sync loop has stopped.
            let failed = false;
            await super.processSync(batch, async (name, ...payload) => {
                if (failed) return;
                try {
                    return emit ? await emit(name, ...payload) : this.emit(name, ...payload);
                } catch {
                    failed = true;
                }
            });
            if (failed) throw new Error("matrix_event_admission_failed");
            this.acknowledge(batch);
            this.synced();
        } catch (error) {
            // A stop or shutdown that began earlier explains the error; any other one ends this agent's sync.
            const requested = this.stopRequested || !!this.admissionClosed?.();
            // The SDK advances its in-memory cursor before processing. Stop rather than skip failed admissions.
            this.stop();
            if (!requested) console.error("Agent sync stopped", this.who, matrixFailure(error).code);
            throw error;
        }
    }

    /**
     * Before any event of a batch, the SDK's `processSync` hands the batch's to-device messages, key counts and device
     * lists to the crypto machine (local), and then sends the machine's outgoing requests (`keys/*`, to-device)
     * without handling their errors (`CryptoClient.ts:179-189`, `RustEngine.ts:39-66`). A failed request would fail
     * the batch and stop this agent's sync for good. The machine keeps a request it was not told was sent and hands
     * it out again on its next run, after the next batch, so a request that failed (network, timeout or any HTTP
     * status) is only reported here; a local error still fails the batch.
     */
    private keepSyncThroughCryptoRequests(crypto: CryptoClient): void {
        const updateSyncData = crypto.updateSyncData.bind(crypto);
        crypto.updateSyncData = async (...args) => {
            try {
                await updateSyncData(...args);
            } catch (error) {
                if (!isRequestFailure(error)) throw error;
                this.cryptoOutage.failed(this.who, matrixFailure(error).code, this.clock());
                return;
            }
            this.cryptoOutage.resumed(this.who, this.clock());
        };
    }

    /**
     * The SDK starts these calls from its own listeners without waiting for them (`MatrixClient.ts:134-141`,
     * `DMs.ts:31`), so a failed homeserver request inside one was an unhandled rejection, which ends the process and
     * every agent in it. Crypto tracking (the members of a joined or newly encrypted room, a new member's devices) that
     * failed on a request is redone after the next acknowledged batch as the SDK's room join, which tracks every
     * joined and invited member of the room when it is encrypted. That is one retry per room, not per event: each run
     * holds the crypto lock while the machine waits up to 5 s for the keys of new members. The `m.direct` map is the
     * SDK's own cache of direct rooms, which the service does not read, so a failed update is only logged.
     */
    private catchListenerFailures(): void {
        const crypto = this.crypto;
        if (crypto) {
            const onRoomEvent = crypto.onRoomEvent.bind(crypto);
            const onRoomJoin = crypto.onRoomJoin.bind(crypto);
            this.trackRoom = onRoomJoin;
            crypto.onRoomEvent = (roomId: string, event: unknown) =>
                onRoomEvent(roomId, event).catch((error: unknown) => this.trackingFailed("room_event", roomId, error));
            crypto.onRoomJoin = (roomId: string) =>
                onRoomJoin(roomId).catch((error: unknown) => this.trackingFailed("room_join", roomId, error));
        }
        const dms = this.dms as unknown as { handleInvite(roomId: string, event: unknown): Promise<void> };
        const handleInvite = dms.handleInvite.bind(dms);
        dms.handleInvite = (roomId, event) =>
            handleInvite(roomId, event).catch((error: unknown) => {
                console.error("Agent direct map update failed", this.who, matrixFailure(error).code);
            });
    }

    /** A room waits for the next batch after a failed request (at most 100 rooms); any other failure would repeat. */
    private trackingFailed(kind: string, roomId: string, error: unknown): void {
        const request = isRequestFailure(error) && !this.stopRequested;
        if (request && this.tracking.has(roomId)) return;
        const retry = request && this.tracking.size < 100;
        if (retry) this.tracking.set(roomId, { kind, retries: 0 });
        console.error(
            "Agent crypto tracking failed",
            this.who,
            kind,
            matrixFailure(error).code,
            retry ? "retrying_after_next_sync" : "dropped",
        );
    }

    /** Track the waiting rooms again, one at a time and up to 10 times each, without holding up the sync loop. */
    private retryTracking(): void {
        const trackRoom = this.trackRoom;
        if (!trackRoom || this.retryingTracking || this.tracking.size === 0) return;
        this.retryingTracking = true;
        void (async () => {
            try {
                // The rooms waiting now: one that fails while this pass runs waits for the next batch.
                const rooms = [...this.tracking];
                for (const [roomId, waiting] of rooms) {
                    if (this.stopRequested) return;
                    try {
                        await trackRoom(roomId);
                    } catch (error) {
                        if (isRequestFailure(error) && ++waiting.retries < 10) continue;
                        this.tracking.delete(roomId);
                        console.error(
                            "Agent crypto tracking failed",
                            this.who,
                            waiting.kind,
                            matrixFailure(error).code,
                            "dropped",
                        );
                        continue;
                    }
                    this.tracking.delete(roomId);
                    console.log("Agent crypto tracking recovered", this.who, waiting.kind);
                }
            } finally {
                this.retryingTracking = false;
            }
        })();
    }

    /** The batch was acknowledged: an outage ends here, once events flow again, not when `/sync` first answers. */
    private synced(): void {
        this.syncOutage.resumed(this.who, this.clock());
        this.retryTracking();
    }

    /** Monotonic milliseconds for the outage lines; tests replace it. */
    protected clock(): number {
        return performance.now();
    }

    private get who(): string {
        return this.agentId ?? "unknown";
    }

    /** Run `work` with this client's agent named in the SDK lines it causes, including later async steps. */
    private scoped<T>(work: () => T): T {
        return this.agentId ? agentScope.run(this.agentId, work) : work();
    }

    /**
     * Save the owner and room cursors (`afterSync`) and let the SDK save `next_batch`, unless a stop or shutdown began
     * before the batch finished: listeners drop events from then on, so throwing here keeps both cursors at the
     * previous batch and the homeserver delivers this one again on the next start. Admissions are idempotent by
     * event ID, so the events admitted before the stop are not repeated as turns.
     */
    private acknowledge(batch: SharingSync): void {
        if (this.stopRequested || this.admissionClosed?.()) throw new Error("matrix_sync_interrupted_by_stop");
        this.afterSync?.(batch);
    }
}
