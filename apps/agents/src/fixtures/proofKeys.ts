/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
export type Json = Record<string, any>; // Synthetic /keys/query answers: their shapes are what the tests assert.

// A signer that shares no code with the module under test (sorted JSON.stringify, ASCII keys only).
function sorted(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sorted);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
        Object.keys(value)
            .sort()
            .map((key) => [key, sorted((value as Json)[key])]),
    );
}
function signedPart(object: Json): string {
    const rest = { ...object };
    delete rest.signatures;
    delete rest.unsigned;
    return JSON.stringify(sorted(rest));
}
export const unpadded = (bytes: Buffer): string => bytes.toString("base64").replace(/=+$/u, "");

interface Pair {
    publicKey: string;
    privateKey: KeyObject;
}
export function pair(): Pair {
    const keys = generateKeyPairSync("ed25519");
    return {
        publicKey: unpadded(keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32)),
        privateKey: keys.privateKey,
    };
}
export function signObject(object: Json, signer: string, keyId: string, key: Pair): Json {
    const signature = unpadded(sign(null, Buffer.from(signedPart(object)), key.privateKey));
    object.signatures ??= {};
    object.signatures[signer] ??= {};
    object.signatures[signer][keyId] = signature;
    return object;
}
export const signText = (text: string, key: Pair): string =>
    unpadded(sign(null, Buffer.from(text, "utf8"), key.privateKey));

/** A person with a cross-signing identity and devices, as Synapse would publish them. */
export class Person {
    public readonly master = pair();
    public readonly selfSigning = pair();
    public readonly devices = new Map<string, Pair>();
    public readonly userId: string;
    public constructor(userId: string) {
        this.userId = userId;
    }

    public masterKey(): Json {
        return {
            user_id: this.userId,
            usage: ["master"],
            keys: { [`ed25519:${this.master.publicKey}`]: this.master.publicKey },
        };
    }
    public selfSigningKey(): Json {
        const object = {
            user_id: this.userId,
            usage: ["self_signing"],
            keys: { [`ed25519:${this.selfSigning.publicKey}`]: this.selfSigning.publicKey },
        };
        return signObject(object, this.userId, `ed25519:${this.master.publicKey}`, this.master);
    }
    /** A device of this person, signed by itself and, when `crossSigned`, by the person's self-signing key. */
    public device(
        deviceId: string,
        { crossSigned = true, extra = {} }: { crossSigned?: boolean; extra?: Json } = {},
    ): Json {
        const key = this.devices.get(deviceId) ?? pair();
        this.devices.set(deviceId, key);
        const object: Json = {
            user_id: this.userId,
            device_id: deviceId,
            algorithms: ["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"],
            keys: { [`curve25519:${deviceId}`]: unpadded(Buffer.alloc(32, 7)), [`ed25519:${deviceId}`]: key.publicKey },
            ...extra,
        };
        signObject(object, this.userId, `ed25519:${deviceId}`, key);
        if (crossSigned) signObject(object, this.userId, `ed25519:${this.selfSigning.publicKey}`, this.selfSigning);
        object.unsigned = { device_display_name: "lab" };
        return object;
    }
    /** A `/keys/query` answer for this person, as the API asks for it (one device). */
    public answer(devices: Record<string, Json>, identity = true): Json {
        return {
            device_keys: { [this.userId]: devices },
            failures: {},
            ...(identity
                ? {
                      master_keys: { [this.userId]: this.masterKey() },
                      self_signing_keys: { [this.userId]: this.selfSigningKey() },
                  }
                : {}),
        };
    }
}
