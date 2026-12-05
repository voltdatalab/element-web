/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash, randomBytes } from "node:crypto";
import type { BoundDevice } from "./writeProof.ts";

/** How long a service session lasts from its exchange. It is never extended: the client exchanges a new token. */
export const SESSION_TTL_MS = 15 * 60_000;

/** Live sessions per person (one per open tab, roughly); a new one beyond this ends the oldest. */
export const SESSIONS_PER_PERSON = 8;

/** `eas1_` and 32 random bytes in base64url: recognizable in a leak, and never a Matrix token. */
const SESSION = /^eas1_[A-Za-z0-9_-]{43}$/;

/** A token bucket: up to `capacity` requests at once, then one more every `refillMs`. */
export interface Limit {
    readonly capacity: number;
    readonly refillMs: number;
}

/** Session exchanges per person (`POST /clawdia/session`). */
export const EXCHANGES: Limit = { capacity: 10, refillMs: 60_000 };
/** Agent creations per person authenticated by an OpenID token (`POST /clawdia/agents`). */
export const CREATIONS: Limit = { capacity: 5, refillMs: 10 * 60_000 };
/** Requests per person authenticated by a session: the read routes of the agent center. */
export const READS: Limit = { capacity: 60, refillMs: 1_000 };

/**
 * Token buckets in memory, by key. Every key names a person already verified and allowed, so the map stays as small
 * as `ELEMENT_AGENTS_ALLOWED_USERS`. A restart refills every bucket.
 *
 * There is deliberately no bucket for failed verifications: it would be shared by everyone, so anyone sending
 * invalid tokens could keep it empty and lock the owners out. A failure costs one userinfo query, the same query the
 * homeserver already answers to anyone, and guessing a token is not feasible.
 */
export class RequestLimits {
    private readonly buckets = new Map<string, { tokens: number; at: number }>();
    private readonly now: () => number;

    public constructor(now: () => number) {
        this.now = now;
    }

    private level(key: string, limit: Limit): number {
        const bucket = this.buckets.get(key);
        if (!bucket) return limit.capacity;
        return Math.min(limit.capacity, bucket.tokens + (this.now() - bucket.at) / limit.refillMs);
    }

    /** Take one request from `key`. Returns 0 when it is allowed, else the whole seconds until one is. */
    public take(key: string, limit: Limit): number {
        const tokens = this.level(key, limit);
        if (tokens >= 1) {
            this.buckets.set(key, { tokens: tokens - 1, at: this.now() });
            return 0;
        }
        this.buckets.set(key, { tokens, at: this.now() });
        return Math.max(1, Math.ceil(((1 - tokens) * limit.refillMs) / 1000));
    }

    /** Give back one request taken from `key` that did not use it (it created nothing), up to the capacity. */
    public refund(key: string, limit: Limit): void {
        this.buckets.set(key, { tokens: Math.min(limit.capacity, this.level(key, limit) + 1), at: this.now() });
    }
}

/** What a session token stands for. */
export interface ServiceSession {
    readonly userId: string;
    readonly expiresAt: number;
    readonly device?: BoundDevice;
}

/**
 * Short sessions of this service, issued in exchange for a Matrix OpenID token. They live only in this process's
 * memory, by SHA-256 of the token: nothing is written to the state directory, a restart ends them all (the client
 * exchanges a new OpenID token) and the previous image never sees them.
 */
export class ServiceSessions {
    private readonly sessions = new Map<string, ServiceSession>();
    private readonly now: () => number;
    private readonly ttlMs: number;
    private readonly perPerson: number;

    public constructor(now: () => number, ttlMs = SESSION_TTL_MS, perPerson = SESSIONS_PER_PERSON) {
        this.now = now;
        this.ttlMs = ttlMs;
        this.perPerson = perPerson;
    }

    private static key(token: string): string {
        return createHash("sha256").update(token).digest("base64url");
    }

    private prune(): void {
        const now = this.now();
        for (const [key, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(key);
    }

    public issue(userId: string, device?: BoundDevice): { token: string; session: ServiceSession } {
        this.prune();
        const own = [...this.sessions].filter(([, session]) => session.userId === userId);
        own.sort(([, a], [, b]) => a.expiresAt - b.expiresAt);
        for (const [key] of own.slice(0, Math.max(0, own.length - this.perPerson + 1))) this.sessions.delete(key);
        const token = `eas1_${randomBytes(32).toString("base64url")}`;
        const session = { userId, expiresAt: this.now() + this.ttlMs, ...(device ? { device } : {}) };
        this.sessions.set(ServiceSessions.key(token), session);
        return { token, session };
    }

    /** The live session of `token`; an unknown, malformed, expired or revoked token has none. */
    public resolve(token: string): ServiceSession | undefined {
        if (!SESSION.test(token)) return undefined;
        const key = ServiceSessions.key(token);
        const session = this.sessions.get(key);
        if (!session) return undefined;
        if (session.expiresAt > this.now()) return session;
        this.sessions.delete(key);
        return undefined;
    }

    public revoke(token: string): void {
        if (SESSION.test(token)) this.sessions.delete(ServiceSessions.key(token));
    }

    /** Whether `token` looks like a session of this service, so it is never sent to the homeserver. */
    public static looksLike(token: string): boolean {
        return token.startsWith("eas1_");
    }
}
