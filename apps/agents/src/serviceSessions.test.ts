/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { RequestLimits, SESSION_TTL_MS, ServiceSessions } from "./serviceSessions.ts";

void test("a session names its person until it expires or is revoked", () => {
    let now = 50_000;
    const sessions = new ServiceSessions(() => now);
    const { token, session } = sessions.issue("@owner:test");
    assert.match(token, /^eas1_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(session, { userId: "@owner:test", expiresAt: 50_000 + SESSION_TTL_MS });
    assert.deepEqual(sessions.resolve(token), session);
    now += SESSION_TTL_MS - 1;
    assert.deepEqual(sessions.resolve(token), session);
    now += 1;
    assert.equal(sessions.resolve(token), undefined);
    const other = sessions.issue("@owner:test");
    sessions.revoke(other.token);
    assert.equal(sessions.resolve(other.token), undefined);
});

void test("only a well-formed token of this process resolves", () => {
    const sessions = new ServiceSessions(() => 0);
    const { token } = sessions.issue("@owner:test");
    for (const candidate of ["", token.slice(0, -1), `${token}x`, token.replace("eas1_", "eas2_"), "syt_b3duZXI_token"])
        assert.equal(sessions.resolve(candidate), undefined, candidate);
    // Another process (a restart) knows none of them.
    assert.equal(new ServiceSessions(() => 0).resolve(token), undefined);
});

void test("a person keeps a bounded number of live sessions; the oldest ends first", () => {
    let now = 0;
    const sessions = new ServiceSessions(() => now, SESSION_TTL_MS, 3);
    const tokens = [1, 2, 3, 4].map(() => {
        now += 1;
        return sessions.issue("@owner:test").token;
    });
    const other = sessions.issue("@other:test").token;
    assert.equal(sessions.resolve(tokens[0]), undefined);
    for (const token of [...tokens.slice(1), other]) assert.ok(sessions.resolve(token));
});

void test("a bucket allows its capacity, then answers how long to wait, and refills with time", () => {
    let now = 0;
    const limits = new RequestLimits(() => now);
    const limit = { capacity: 3, refillMs: 10_000 };
    assert.deepEqual(
        [1, 2, 3].map(() => limits.take("person", limit)),
        [0, 0, 0],
    );
    assert.equal(limits.take("person", limit), 10);
    assert.equal(limits.take("someone else", limit), 0);
    now += 4_000;
    assert.equal(limits.take("person", limit), 6);
    now += 6_000;
    assert.equal(limits.take("person", limit), 0);
    assert.equal(limits.take("person", limit), 10);
    // A request that did not use what it took gives it back, up to the capacity.
    limits.refund("person", limit);
    assert.equal(limits.take("person", limit), 0);
    now += 1_000_000;
    limits.refund("person", limit);
    assert.deepEqual(
        [1, 2, 3, 4].map(() => limits.take("person", limit)),
        [0, 0, 0, 10],
    );
});

void test("a proved session keeps its verified device internally and a loose session does not", () => {
    const sessions = new ServiceSessions(() => 0);
    const device = { deviceId: "DEVICE", deviceKey: "fixture-public-key" };
    const proved = sessions.issue("@owner:test", device);
    assert.deepEqual(sessions.resolve(proved.token)?.device, device);
    const loose = sessions.issue("@owner:test");
    assert.equal(sessions.resolve(loose.token)?.device, undefined);
});
