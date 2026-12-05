/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test } from "node:test";
import { pair, Person, signObject, signText, unpadded, type Json } from "./fixtures/proofKeys.ts";
import {
    checkProof,
    homeserverKeys,
    isAudience,
    isProofPath,
    parseProofHeader,
    proofText,
    proveSession,
    sessionChallenge,
    sha256Base64Url,
    verifiedDevice,
    verifyText,
    type KeysAnswer,
    type KeysQuery,
    type ProofStatement,
} from "./writeProof.ts";

const AUDIENCE = "https://agentes.exemplo.org";
const CHALLENGE = createHash("sha256").update("challenge").digest("base64url");
const EMPTY = createHash("sha256").update("").digest("base64url");

function statement(userId: string, deviceId: string, overrides: Partial<ProofStatement> = {}): ProofStatement {
    return {
        kind: "write",
        audience: AUDIENCE,
        challenge: CHALLENGE,
        method: "PUT",
        path: "/clawdia/agents/a1b2/soul",
        bodySha256: sha256Base64Url('{"text":"oi","version":3}'),
        userId,
        deviceId,
        ...overrides,
    };
}

void test("the signed text is the eight lines of the design, each ending in a line feed", () => {
    const text = proofText(statement("@pessoa:lab.test", "ABCDEF"));
    assert.equal(
        text,
        [
            "chat.agentes.write_proof.v1",
            AUDIENCE,
            CHALLENGE,
            "PUT",
            "/clawdia/agents/a1b2/soul",
            sha256Base64Url('{"text":"oi","version":3}'),
            "@pessoa:lab.test",
            "ABCDEF",
            "",
        ].join("\n"),
    );
    assert.ok(text!.startsWith("chat."), "never JSON: nothing Matrix signs starts like this");
    const session = proofText(
        statement("@pessoa:lab.test", "ABCDEF", {
            kind: "session",
            method: "POST",
            path: "/clawdia/session",
            bodySha256: EMPTY,
        }),
    );
    assert.equal(session!.split("\n")[0], "chat.agentes.session_proof.v1");
    assert.equal(session!.split("\n")[5], "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU", "SHA-256 of the empty body");
});

void test("the session text matches the fixed vector of the web signer", () => {
    const actual = proofText({
        kind: "session",
        audience: AUDIENCE,
        challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        method: "POST",
        path: "/clawdia/session",
        bodySha256: EMPTY,
        userId: "@pessoa:lab.test",
        deviceId: "DEV",
    });
    assert.equal(
        actual,
        "chat.agentes.session_proof.v1\nhttps://agentes.exemplo.org\nAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\nPOST\n/clawdia/session\n47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU\n@pessoa:lab.test\nDEV\n",
    );
});

void test("every field is validated before the text is built, so none carries a line break", () => {
    const bad: Partial<ProofStatement>[] = [
        { userId: "@pessoa:lab.test\nABCDEF" },
        { userId: "@pessoa :lab.test" },
        { userId: "pessoa:lab.test" },
        { userId: `@${"a".repeat(255)}:x` },
        { deviceId: "ABC.DEF" },
        { deviceId: "ABC\nDEF" },
        { deviceId: "" },
        { deviceId: "A".repeat(65) },
        { challenge: CHALLENGE.slice(1) },
        { challenge: `${CHALLENGE.slice(1)}=` },
        { bodySha256: "x" },
        { method: "put" },
        { audience: "https://agentes.exemplo.org/" },
        { audience: "https://Agentes.exemplo.org" },
        { audience: "https://agentes.exemplo.org:443" },
        { audience: "agentes.exemplo.org" },
        { path: "/clawdia/agents/../session" },
        { kind: "other" as "write" },
    ];
    for (const overrides of bad)
        assert.equal(
            proofText(statement("@pessoa:lab.test", "ABCDEF", overrides)),
            undefined,
            JSON.stringify(overrides),
        );
});

void test("the path grammar refuses dot segments, empty segments, escapes, queries and the absolute form", () => {
    for (const path of ["/clawdia/agents", "/clawdia/agents/a1b2/soul", "/clawdia/session", "/clawdia/a.b/c~d/e_f-g"])
        assert.ok(isProofPath(path), path);
    for (const path of [
        "/clawdia/",
        "/clawdia",
        "/clawdia/agents/",
        "/clawdia//agents",
        "/clawdia/./agents",
        "/clawdia/agents/../session",
        "/clawdia/%61gents",
        "/clawdia/agents?x=1",
        "/clawdia/agents#frag",
        "http://outro/clawdia/agents",
        "/clawdiax/agents",
        "/clawdia/areas/1/members/@pessoa:lab.test",
        "/clawdia/agentes/ação",
        `/clawdia/${"a".repeat(600)}`,
    ])
        assert.equal(isProofPath(path), false, path);
    assert.ok(isAudience("http://localhost:8080"));
    assert.equal(isAudience("null"), false);
    assert.equal(isAudience("ftp://agentes.exemplo.org"), false);
});

void test("the header is v1, a 43-character challenge, an 86-character signature and a device ID, nothing else", () => {
    const signature = "A".repeat(85) + "g";
    assert.deepEqual(parseProofHeader(`v1.${CHALLENGE}.${signature}.ABCDEF`), {
        challenge: CHALLENGE,
        signature,
        deviceId: "ABCDEF",
    });
    for (const header of [
        undefined,
        ["a", "b"] as string[],
        [`v1.${CHALLENGE}.${signature}.ABCDEF`],
        `v2.${CHALLENGE}.${signature}.ABCDEF`,
        `v1.${CHALLENGE}.${signature}==.ABCDEF`,
        `v1.${CHALLENGE}.${signature}.ABC.DEF`,
        `v1.${CHALLENGE}.${signature}.ABCDEF.${signature}`, // the master key's signature along with the device's
        `v1.${CHALLENGE}.${signature}`,
        `v1.${CHALLENGE}.${signature.replace("A", "-")}.ABCDEF`,
        `v1.${CHALLENGE.replace(/./u, "+")}.${signature}.ABCDEF`,
        `v1.${CHALLENGE}.${signature}.ABCDEF, v1.${CHALLENGE}.${signature}.ABCDEF`, // a repeated header, as Node joins it
    ])
        assert.equal(parseProofHeader(header), undefined, String(header));
});

void test("a device verified by the person's own identity passes, and the published keys come back for the history", () => {
    const person = new Person("@pessoa:lab.test");
    const answer = person.answer({ VERIFIED: person.device("VERIFIED") });
    const check = verifiedDevice(answer, person.userId, "VERIFIED");
    assert.deepEqual(check, {
        verified: true,
        deviceKey: person.devices.get("VERIFIED")!.publicKey,
        masterKey: person.master.publicKey,
        selfSigningKey: person.selfSigning.publicKey,
    });
});

void test("the chain refuses each broken link, in order", () => {
    const person = new Person("@pessoa:lab.test");
    const reason = (answer: Json, deviceId = "DEV"): string | undefined => {
        const check = verifiedDevice(answer, person.userId, deviceId);
        return check.verified ? undefined : check.reason;
    };
    const good = (): Json => person.answer({ DEV: person.device("DEV") });

    assert.equal(reason(person.answer({ DEV: person.device("DEV") }, false)), "no_identity");
    assert.equal(
        reason(person.answer({ DEV: person.device("DEV", { crossSigned: false }) })),
        "device_not_cross_signed",
    );
    assert.equal(reason(good(), "OTHER"), "device_absent");

    const twoKeys = good();
    twoKeys.master_keys[person.userId].keys["ed25519:AAAA"] = "AAAA";
    assert.equal(reason(twoKeys), "master_malformed");
    const usage = good();
    usage.master_keys[person.userId].usage = ["master", "self_signing"];
    assert.equal(reason(usage), "master_malformed");
    const ssk = good();
    ssk.self_signing_keys[person.userId].usage = ["user_signing"];
    assert.equal(reason(ssk), "self_signing_malformed");
    const unsignedSsk = good();
    delete unsignedSsk.self_signing_keys[person.userId].signatures;
    assert.equal(reason(unsignedSsk), "self_signing_not_signed_by_master");

    const wrongId = good();
    wrongId.device_keys[person.userId].DEV.device_id = "DEV2";
    assert.equal(reason(wrongId), "device_malformed");
    const tampered = good();
    tampered.device_keys[person.userId].DEV.algorithms.push("m.extra");
    assert.equal(reason(tampered), "device_not_self_signed");
});

void test("keys of another person never verify a device of this person", () => {
    const person = new Person("@pessoa:lab.test");
    const other = new Person("@outra:lab.test");
    const check = (answer: Json, deviceId = "DEV"): string => {
        const result = verifiedDevice(answer, person.userId, deviceId);
        return result.verified ? "verified" : result.reason;
    };

    // The other person's whole answer, filed under this person's user ID by a homeserver that lies.
    const filed = other.answer({ DEV: other.device("DEV") });
    const moved = {
        device_keys: { [person.userId]: filed.device_keys[other.userId] },
        master_keys: { [person.userId]: filed.master_keys[other.userId] },
        self_signing_keys: { [person.userId]: filed.self_signing_keys[other.userId] },
    };
    assert.equal(check(moved), "master_malformed");

    // This person's identity, with a device of the other person under the same device ID.
    const answer = person.answer({});
    answer.device_keys[person.userId].DEV = other.device("DEV");
    assert.equal(check(answer), "device_malformed");

    // A device of this person signed by the other person's self-signing key, filed under this person.
    const crossed = person.device("DEV", { crossSigned: false });
    signObject(crossed, person.userId, `ed25519:${other.selfSigning.publicKey}`, other.selfSigning);
    assert.equal(check(person.answer({ DEV: crossed })), "device_not_cross_signed");

    // This person's master key with the other person's self-signing key (signed by the other master).
    const mixed = person.answer({ DEV: person.device("DEV") });
    const foreign = other.selfSigningKey();
    foreign.user_id = person.userId;
    mixed.self_signing_keys[person.userId] = foreign;
    assert.equal(check(mixed), "self_signing_not_signed_by_master");
});

void test("a dehydrated device is refused even when cross-signed, and the homeserver cannot strip the flag", () => {
    const person = new Person("@pessoa:lab.test");
    const dehydrated = person.device("DEHYDRATED", { extra: { dehydrated: true } });
    assert.deepEqual(verifiedDevice(person.answer({ DEHYDRATED: dehydrated }), person.userId, "DEHYDRATED"), {
        verified: false,
        reason: "dehydrated",
    });
    const stripped = structuredClone(dehydrated);
    delete stripped.dehydrated;
    assert.deepEqual(verifiedDevice(person.answer({ DEHYDRATED: stripped }), person.userId, "DEHYDRATED"), {
        verified: false,
        reason: "device_not_self_signed",
    });
    const truthy = person.device("ODD", { extra: { dehydrated: "true" } });
    assert.equal(verifiedDevice(person.answer({ ODD: truthy }), person.userId, "ODD").verified, false);
    for (const flag of [0, null, ""]) {
        const odd = person.device("ODD", { extra: { dehydrated: flag } });
        assert.equal(verifiedDevice(person.answer({ ODD: odd }), person.userId, "ODD").verified, false);
    }
    const explicitFalse = person.device("FALSE", { extra: { dehydrated: false } });
    assert.equal(verifiedDevice(person.answer({ FALSE: explicitFalse }), person.userId, "FALSE").verified, true);
});

void test("the signature is checked first, against the key published for that device, and binds every line", () => {
    const person = new Person("@pessoa:lab.test");
    const other = new Person("@outra:lab.test");
    const answer = person.answer({ DEV: person.device("DEV"), RAW: person.device("RAW", { crossSigned: false }) });
    const signed = statement(person.userId, "DEV");
    const signature = signText(proofText(signed)!, person.devices.get("DEV")!);
    assert.deepEqual(checkProof(answer, signed, signature), {
        ok: true,
        deviceId: "DEV",
        deviceKey: person.devices.get("DEV")!.publicKey,
        masterKey: person.master.publicKey,
    });

    // Each line is bound: the same signature fails for any other value.
    const changes: Partial<ProofStatement>[] = [
        { audience: "https://outra-instalacao.exemplo.org" },
        { challenge: sha256Base64Url("other") },
        { method: "POST" },
        { path: "/clawdia/agents/a1b2/name" },
        { bodySha256: sha256Base64Url('{"text":"oi","version":4}') },
        { kind: "session" },
    ];
    for (const change of changes)
        assert.deepEqual(
            checkProof(answer, { ...signed, ...change }, signature),
            { ok: false, error: "proof_invalid", reason: "signature" },
            JSON.stringify(change),
        );
    // Another person (with a device of the same ID) signing a text that names this person.
    other.device("DEV");
    assert.equal(checkProof(answer, signed, signText(proofText(signed)!, other.devices.get("DEV")!)).ok, false);
    // A device of another person, which this person's keys do not list.
    const foreign = statement(person.userId, "FOREIGN");
    other.device("FOREIGN");
    assert.deepEqual(checkProof(answer, foreign, signText(proofText(foreign)!, other.devices.get("FOREIGN")!)), {
        ok: false,
        error: "proof_invalid",
        reason: "device_absent",
    });
    // The master key's signature (which `olmMachine.sign` also returns) is not a device signature.
    assert.equal(checkProof(answer, signed, signText(proofText(signed)!, person.master)).ok, false);
    // Only after a good signature: not verified.
    const raw = statement(person.userId, "RAW");
    assert.deepEqual(checkProof(answer, raw, signText(proofText(raw)!, person.devices.get("RAW")!)), {
        ok: false,
        error: "device_not_verified",
        reason: "device_not_cross_signed",
    });
});

void test("whoever holds only the session gets the same answer for a verified device and a missing one", () => {
    const person = new Person("@pessoa:lab.test");
    const answer = person.answer({
        DEV: person.device("DEV"),
        NO_TRUST: person.device("NO_TRUST", { crossSigned: false }),
    });
    const garbage = unpadded(Buffer.alloc(64, 1));
    assert.deepEqual(checkProof(answer, statement(person.userId, "DEV"), garbage).ok, false);
    const verified = checkProof(answer, statement(person.userId, "DEV"), garbage);
    const missing = checkProof(answer, statement(person.userId, "NOSUCH"), garbage);
    assert.equal(verified.ok || verified.error, "proof_invalid");
    assert.equal(missing.ok || missing.error, "proof_invalid");
    const unverified = checkProof(answer, statement(person.userId, "NO_TRUST"), garbage);
    assert.equal(unverified.ok || unverified.error, "proof_invalid");
});

void test("verifyText refuses keys and signatures that are not exactly 32 and 64 bytes of canonical base64", () => {
    const key = pair();
    const signature = signText("x", key);
    assert.ok(verifyText("x", signature, key.publicKey));
    assert.equal(verifyText("x", `${signature}==`, key.publicKey), false);
    assert.equal(verifyText("x", signature, `${key.publicKey}=`), false);
    assert.equal(verifyText("x", signature, 42), false);
    // Same bytes, non-canonical last character.
    const last = signature.at(-1)!;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const sibling = alphabet[alphabet.indexOf(last) ^ 1];
    assert.equal(verifyText("x", signature.slice(0, -1) + sibling, key.publicKey), false);
});

function fixedKeys(answer: KeysAnswer | (() => Promise<KeysAnswer>)): KeysQuery & { calls: number } {
    const query = Object.assign(
        async (): Promise<KeysAnswer> => {
            query.calls++;
            return typeof answer === "function" ? answer() : answer;
        },
        { calls: 0 },
    );
    return query;
}

void test("a session proof uses the SHA-256 of the OpenID token as its challenge, recomputed by the API", async () => {
    const person = new Person("@pessoa:lab.test");
    const keys = fixedKeys({ ok: true, body: person.answer({ DEV: person.device("DEV") }), ms: 1 });
    const token = "abcdefghijklmnopqrstuvwx";
    const challenge = sessionChallenge(token);
    assert.equal(challenge, createHash("sha256").update(token).digest("base64url"));
    const text = proofText({
        kind: "session",
        audience: AUDIENCE,
        challenge,
        method: "POST",
        path: "/clawdia/session",
        bodySha256: EMPTY,
        userId: person.userId,
        deviceId: "DEV",
    })!;
    const header = parseProofHeader(`v1.${challenge}.${signText(text, person.devices.get("DEV")!)}.DEV`)!;
    assert.equal(
        (await proveSession({ header, openIdToken: token, audience: AUDIENCE, body: "", userId: person.userId }, keys))
            .ok,
        true,
    );

    // Another token (a proof replayed with a fresh token) never reaches the homeserver.
    const calls = keys.calls;
    assert.deepEqual(
        await proveSession(
            { header, openIdToken: "another-token-of-24-chars", audience: AUDIENCE, body: "", userId: person.userId },
            keys,
        ),
        {
            ok: false,
            error: "proof_invalid",
            reason: "challenge",
        },
    );
    assert.equal(keys.calls, calls);
    assert.deepEqual(
        await proveSession(
            { header, openIdToken: token, audience: AUDIENCE, body: "", userId: person.userId },
            fixedKeys({ ok: false, reason: "keys_person_missing", ms: 1 }),
        ),
        { ok: false, error: "proof_unavailable", reason: "keys_person_missing" },
    );
    assert.equal(
        (await proveSession({ header, openIdToken: token, audience: AUDIENCE, body: "x", userId: person.userId }, keys))
            .ok,
        false,
    );
    // A write proof is not a session proof, and the other way around.
    const writeText = proofText({
        kind: "write",
        audience: AUDIENCE,
        challenge,
        method: "POST",
        path: "/clawdia/session",
        bodySha256: EMPTY,
        userId: person.userId,
        deviceId: "DEV",
    })!;
    const writeHeader = parseProofHeader(`v1.${challenge}.${signText(writeText, person.devices.get("DEV")!)}.DEV`)!;
    assert.equal(
        (
            await proveSession(
                { header: writeHeader, openIdToken: token, audience: AUDIENCE, body: "", userId: person.userId },
                keys,
            )
        ).ok,
        false,
    );
});

/** A fake homeserver for `homeserverKeys`. */
async function homeserver(handler: (request: IncomingMessage, response: ServerResponse, body: string) => void) {
    const requests: { body: Json; authorization?: string }[] = [];
    const server = createServer(async (request, response) => {
        let body = "";
        for await (const part of request) body += part;
        requests.push({ body: JSON.parse(body || "{}"), authorization: request.headers.authorization });
        handler(request, response, body);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((done) => server.close(done)) };
}

void test("the keys query asks for one device, and anything but a complete 200 naming the person is unavailable", async () => {
    const person = new Person("@pessoa:lab.test");
    const complete = person.answer({ DEV: person.device("DEV") });
    let next: (response: ServerResponse) => void = () => undefined;
    const server = await homeserver((_request, response) => next(response));
    const json = (status: number, body: unknown) => (response: ServerResponse) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(body));
    };
    try {
        const query = homeserverKeys(server.url, "agent-token", { timeoutMs: 300 });
        next = json(200, complete);
        const ok = await query(person.userId, "DEV");
        assert.equal(ok.ok, true);
        assert.deepEqual(server.requests.at(-1), {
            body: { device_keys: { [person.userId]: ["DEV"] } },
            authorization: "Bearer agent-token",
        });

        const cases: [(response: ServerResponse) => void, string][] = [
            [json(200, { ...complete, failures: { "other.server": { errcode: "M_UNKNOWN" } } }), "keys_failures"],
            [json(200, { device_keys: {}, failures: {} }), "keys_person_missing"], // MSC4263 leaves the person out
            [json(200, { ...complete, failures: [] }), "keys_failures"],
            [json(200, { failures: {} }), "keys_invalid"],
            [json(429, { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 1000 }), "keys_http_error"],
            [json(502, {}), "keys_http_error"],
            [json(200, { ...complete, padding: "x".repeat(70 * 1024) }), "keys_too_large"],
            [
                (response) => {
                    response.writeHead(302, { Location: server.url + "/redirect-target" });
                    response.end();
                },
                "keys_unreachable",
            ],
            [() => undefined, "keys_unreachable"], // never answers: the 300 ms deadline
        ];
        for (const [answer, reason] of cases) {
            next = answer;
            const result = await query(person.userId, "DEV");
            assert.equal(result.ok ? "ok" : result.reason, reason);
        }
        // A person with no device at all is still named, with an empty object: the proof then fails as proof_invalid.
        next = json(200, { device_keys: { [person.userId]: {} }, failures: {} });
        assert.equal((await query(person.userId, "DEV")).ok, true);
    } finally {
        await server.close();
    }
});
