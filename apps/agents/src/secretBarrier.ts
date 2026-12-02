/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import path from "node:path";
import { copyFileSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

/** Longest text field, in UTF-16 units, the service inspects or admits; a longer field drops the whole message. */
export const maxFieldLength = 20_000;

/** Body stored in place of a message the barrier blocked; the message itself is never stored. */
export const blockedBody = "[retida pela barreira de segredo]";

/** Credential formats with an unambiguous prefix or structure. Generic `password=` patterns are out of scope. */
export type SecretKind =
    | "private_key"
    | "aws"
    | "github"
    | "gitlab"
    | "anthropic"
    | "openai"
    | "google"
    | "slack"
    | "stripe"
    | "matrix"
    | "telegram"
    | "npm"
    | "pypi"
    | "digitalocean"
    | "jwt"
    | "url_password";

/** What the warning names: the kind, never the value. */
export const secretLabels: Readonly<Record<SecretKind, string>> = {
    private_key: "chave privada",
    aws: "chave de acesso da AWS",
    github: "token do GitHub",
    gitlab: "token do GitLab",
    anthropic: "chave da Anthropic",
    openai: "chave da OpenAI",
    google: "chave ou token do Google",
    slack: "token do Slack",
    stripe: "chave da Stripe",
    matrix: "token de acesso do Matrix",
    telegram: "token de bot do Telegram",
    npm: "token do npm",
    pypi: "token do PyPI",
    digitalocean: "token da DigitalOcean",
    jwt: "JWT",
    url_password: "URL com senha",
};

/**
 * One format. The `v` group is the random part that the entropy check reads. Delimiters follow each token's own
 * alphabet, not `\b`: a token may end in `-` or `_`, and may follow `_`. Every pattern is linear in its input:
 * quantifiers before a fixed suffix are bounded or stop at a character class the suffix cannot contain.
 */
const patterns: readonly { kind: SecretKind; regex: RegExp; entropy: boolean }[] = [
    { kind: "private_key", regex: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g, entropy: false },
    { kind: "aws", regex: /(?<![A-Za-z0-9])(?:AKIA|ASIA)(?<v>[0-9A-Z]{16})(?![0-9A-Z])/g, entropy: true },
    { kind: "github", regex: /(?<![A-Za-z0-9])gh[pousr]_(?<v>[A-Za-z0-9]{36,})/g, entropy: true },
    { kind: "github", regex: /(?<![A-Za-z0-9])github_pat_(?<v>[A-Za-z0-9_]{50,})/g, entropy: true },
    { kind: "gitlab", regex: /(?<![A-Za-z0-9])glpat-(?<v>[A-Za-z0-9_-]{20,})/g, entropy: true },
    {
        kind: "anthropic",
        regex: /(?<![A-Za-z0-9])sk-ant-(?:api|oat|admin)[0-9]{2}-(?<v>[A-Za-z0-9_-]{20,})/g,
        entropy: true,
    },
    { kind: "openai", regex: /(?<![A-Za-z0-9])sk-(?!ant-)(?:proj-|svcacct-)?(?<v>[A-Za-z0-9_-]{32,})/g, entropy: true },
    { kind: "google", regex: /(?<![A-Za-z0-9])AIza(?<v>[0-9A-Za-z_-]{35})(?![0-9A-Za-z_-])/g, entropy: true },
    { kind: "google", regex: /(?<![A-Za-z0-9])ya29\.(?<v>[0-9A-Za-z_-]{20,})/g, entropy: true },
    { kind: "slack", regex: /(?<![A-Za-z0-9])xox[abposr]-(?<v>[0-9A-Za-z-]{10,})/g, entropy: true },
    { kind: "stripe", regex: /(?<![A-Za-z0-9])(?:sk|rk)_live_(?<v>[0-9A-Za-z]{20,})/g, entropy: true },
    { kind: "matrix", regex: /(?<![A-Za-z0-9])syt_(?<v>[A-Za-z0-9]+_[A-Za-z0-9]+_[A-Za-z0-9]+)/g, entropy: true },
    { kind: "telegram", regex: /(?<![0-9])[0-9]{8,10}:AA(?<v>[0-9A-Za-z_-]{33})(?![0-9A-Za-z_-])/g, entropy: true },
    { kind: "npm", regex: /(?<![A-Za-z0-9])npm_(?<v>[A-Za-z0-9]{36})(?![A-Za-z0-9])/g, entropy: true },
    { kind: "pypi", regex: /(?<![A-Za-z0-9])pypi-AgE(?<v>[A-Za-z0-9_-]{50,})/g, entropy: true },
    { kind: "digitalocean", regex: /(?<![A-Za-z0-9])do[pro]_v1_(?<v>[a-f0-9]{64})(?![a-f0-9])/g, entropy: true },
];

/** Public documentation values that never block. */
const examples = new Set([
    "AKIAIOSFODNN7EXAMPLE",
    "ASIAIOSFODNN7EXAMPLE",
    // GitHub's documentation token, split so secret scanners do not flag this file.
    ["ghp_", "16C7e42F292c6912E7710c838347Ae178B4a"].join(""),
]);

/** A known prefix followed by few distinct characters is a placeholder, not a credential. */
function random(value: string): boolean {
    return new Set(value).size >= 6;
}

function placeholder(match: string): boolean {
    return examples.has(match) || /example/iu.test(match);
}

/** Password markers that a URL with a placeholder password carries instead of a value. */
function passwordMarker(password: string): boolean {
    return (
        /^(?:password|senha|pass|secret)$/iu.test(password) ||
        /^\*{3,}$/u.test(password) ||
        /^x{3,}$/iu.test(password) ||
        /^<[^>]*>$/u.test(password) ||
        /^\$\{[^}]*\}$/u.test(password) ||
        /^\{\{.*\}\}$/u.test(password) ||
        password === "%s"
    );
}

const schemeChar = /[A-Za-z0-9+.-]/u;

/**
 * `scheme://user:password@` with a scheme of any length and a password of any length. A scan from each `://`: the
 * scheme run is read backwards and the credentials forwards with a sticky expression; both stop at a character that
 * a neighbouring `://` contains, so the whole text is read a bounded number of times.
 */
function urlPasswords(text: string): SecretMatch[] {
    const found: SecretMatch[] = [];
    const credentials = /[^\s/:@]+:([^\s/@]+)@/uy;
    for (let at = text.indexOf("://"); at >= 0; at = text.indexOf("://", at + 3)) {
        let start = at;
        while (start > 0 && schemeChar.test(text[start - 1])) start--;
        // A scheme starts with a letter; any letter in the run can start it.
        const letter = text.slice(start, at).search(/[A-Za-z]/u);
        if (letter < 0) continue;
        credentials.lastIndex = at + 3;
        const match = credentials.exec(text);
        if (match && !passwordMarker(match[1]))
            found.push({ kind: "url_password", start: start + letter, end: credentials.lastIndex });
    }
    return found;
}

/**
 * `eyJ…{5,}.eyJ…{5,}.…{16,}` starting at a word boundary, with no condition on the payload. A regular expression
 * would backtrack quadratically over runs such as `eyJ-eyJ-…`; this scan reads each maximal run of the token alphabet
 * once.
 */
function jwts(text: string): SecretMatch[] {
    const found: SecretMatch[] = [];
    for (const run of text.matchAll(/[A-Za-z0-9_.-]+/gu)) {
        const segments = run[0].split(".");
        let offset = run.index;
        for (let i = 0; i + 2 < segments.length; i++) {
            const [first, second, third] = segments.slice(i, i + 3);
            const here = offset;
            offset += first.length + 1;
            // In the first segment the header starts at a boundary: the segment start or right after a hyphen.
            let start = first.indexOf("eyJ");
            while (start > 0 && first[start - 1] !== "-") start = first.indexOf("eyJ", start + 1);
            if (start < 0 || first.length - start - 3 < 5) continue;
            if (!second.startsWith("eyJ") || second.length - 3 < 5) continue;
            if (third.length < 16) continue;
            const token = `${first.slice(start)}.${second}.${third}`;
            if (!placeholder(token) && random(token))
                found.push({ kind: "jwt", start: here + start, end: here + start + token.length });
        }
    }
    return found;
}

/**
 * A private key block runs from its BEGIN line to the next END line with the same label; `end` is -1 when none
 * follows. An END of another type never closes it.
 */
function privateKeys(text: string): SecretMatch[] {
    const found: SecretMatch[] = [];
    for (const match of text.matchAll(/-----BEGIN (?<label>[A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?)-----/g)) {
        const close = `-----END ${match.groups!.label}-----`;
        const at = text.indexOf(close, match.index + match[0].length);
        found.push({ kind: "private_key", start: match.index, end: at < 0 ? -1 : at + close.length });
    }
    return found;
}

/** Where one detected credential sits in a text. Used to redact command output; never logged. */
export interface SecretMatch {
    kind: SecretKind;
    start: number;
    /** Exclusive; -1 for a private key block without its END line. */
    end: number;
}

/** Every match of the same recognizers the barrier uses, with its position, in text order. */
export function secretMatches(text: string): SecretMatch[] {
    const found: SecretMatch[] = privateKeys(text);
    for (const { kind, regex, entropy } of patterns) {
        if (kind === "private_key") continue;
        for (const match of text.matchAll(regex)) {
            if (placeholder(match[0])) continue;
            if (entropy && !random(match.groups!.v)) continue;
            found.push({ kind, start: match.index, end: match.index + match[0].length });
        }
    }
    found.push(...jwts(text), ...urlPasswords(text));
    return found.sort((a, b) => a.start - b.start);
}

/** Kinds found in one text, in a stable order. Never returns or logs the matched value. */
export function secretKinds(text: string): SecretKind[] {
    const found = new Set(secretMatches(text).map((match) => match.kind));
    const order: SecretKind[] = [...new Set(patterns.map((pattern) => pattern.kind)), "jwt", "url_password"];
    return order.filter((kind) => found.has(kind));
}

/** The four text fields of a Matrix message, as sent; absent or non-text fields are skipped. */
export interface InspectedContent {
    "body"?: unknown;
    "formatted_body"?: unknown;
    "m.new_content"?: unknown;
}

function fields(content: InspectedContent): string[] {
    const inner =
        typeof content["m.new_content"] === "object" && content["m.new_content"] !== null
            ? (content["m.new_content"] as Record<string, unknown>)
            : {};
    return [content.body, content.formatted_body, inner.body, inner.formatted_body].filter(
        (value): value is string => typeof value === "string",
    );
}

/** True when any inspected field is longer than the service admits; such a message is ignored as a whole. */
export function oversized(content: InspectedContent): boolean {
    return fields(content).some((value) => value.length > maxFieldLength);
}

/** Kinds found in `body`, `formatted_body` and both fields of `m.new_content`, or undefined when none. */
export function detectSecrets(content: InspectedContent): { kinds: SecretKind[] } | undefined {
    const kinds = new Set<SecretKind>();
    for (const value of fields(content)) for (const kind of secretKinds(value)) kinds.add(kind);
    return kinds.size ? { kinds: [...kinds] } : undefined;
}

function named(kinds: readonly SecretKind[]): string {
    return `${kinds.length > 1 ? "tipos" : "tipo"}: ${kinds.map((kind) => secretLabels[kind]).join(", ")}`;
}

/** Fixed DM answer to a blocked owner message. */
export function dmWarning(kinds: readonly SecretKind[]): string {
    return (
        `Recebi uma mensagem com o que parece ser um segredo (${named(kinds)}). Não a li nem a enviei ao modelo. ` +
        "A mensagem continua no histórico da sala: troque essa credencial. Para eu usar uma credencial, ela precisa " +
        "estar cadastrada no cofre, não no chat. Reenvie o pedido sem o valor."
    );
}

/** Fixed answer, in the shared room itself, to a blocked room turn. */
export function roomWarning(kinds: readonly SecretKind[]): string {
    return (
        `Recebi uma mensagem com o que parece ser um segredo (${named(kinds)}). Não a li nem a enviei ao modelo. ` +
        "A mensagem continua visível a todos os membros: troque essa credencial. Reenvie o pedido sem o valor."
    );
}

/** Fixed answer to a blocked owner command (room control or delegation decision). */
export function commandWarning(kinds: readonly SecretKind[]): string {
    return `Comando ignorado: ele contém o que parece ser um segredo (${named(kinds)}). Troque essa credencial.`;
}

/** Off only when the operator sets `ELEMENT_AGENTS_SECRET_BARRIER=0`, for an emergency. */
export function secretBarrierEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.ELEMENT_AGENTS_SECRET_BARRIER !== "0";
}

/**
 * Count, per kind, stored rows written before the barrier that match the detector, for a stopped service. It reads
 * a private temporary copy of the database and its WAL, so the inspected directory is left exactly as it was, and
 * removes the copy; it prints neither values nor IDs.
 */
export function countStoredSecrets(folder: string): Record<string, number> {
    const file = path.join(folder, "agents.sqlite");
    if (!lstatSync(file).isFile()) throw new Error("invalid_store");
    const wal = lstatSync(file + "-wal", { throwIfNoEntry: false });
    if (wal && !wal.isFile()) throw new Error("invalid_store");
    const copy = mkdtempSync(path.join(tmpdir(), "secret-count-"));
    let db: DatabaseSync | undefined;
    try {
        const target = path.join(copy, "agents.sqlite");
        copyFileSync(file, target);
        if (wal) copyFileSync(file + "-wal", target + "-wal");
        db = new DatabaseSync(target);
        const counts: Record<string, number> = {};
        const sources = [
            ["messages", "SELECT body AS text FROM messages"],
            ["room_turns", "SELECT body AS text FROM room_turns"],
            ["room_controls", "SELECT room_id AS text FROM room_controls"],
            ["room_grants", "SELECT room_id AS text FROM room_grants"],
        ] as const;
        for (const [table, query] of sources) {
            if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
            for (const row of db.prepare(query).iterate()) {
                if (typeof row.text !== "string") continue;
                for (const kind of secretKinds(row.text)) {
                    const key = `${table}:${kind}`;
                    counts[key] = (counts[key] ?? 0) + 1;
                }
            }
        }
        return counts;
    } finally {
        db?.close();
        rmSync(copy, { recursive: true, force: true });
    }
}

function main(): void {
    try {
        const [command, folder, ...extra] = process.argv.slice(2);
        if (command !== "count" || !folder || extra.length) throw new Error("invalid_arguments");
        console.log(JSON.stringify(countStoredSecrets(folder)));
    } catch {
        console.error("Secret count refused");
        process.exitCode = 1;
    }
}
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) main();
