/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import nodePath from "node:path";
import { isAlias, isCollection, isMap, isNode, isPair, isScalar, isSeq, parseDocument, visit } from "yaml";
import type { Document } from "yaml";
import type {
    Approver,
    Capability,
    Enforcer,
    FactoryDecision,
    FactoryErrorCode,
    FactoryGap,
    FactoryLimits,
    FactoryObjective,
    FactoryRisk,
    FactoryRole,
    FactorySources,
    FactoryStation,
    FactoryTrigger,
    Isolation,
    ModelTier,
    ResolvedFactory,
    RiskArea,
    RiskMatch,
    RoleKind,
} from "./factoryTypes.ts";

type Data = Record<string, unknown>;

/** Longest error path and error message kept; longer ones are cut so a manifest cannot flood the logs. */
const MAX_ERROR_PATH = 200;
const MAX_ERROR_MESSAGE = 300;

function cut(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Raised when a manifest breaks the contract. `code` is stable; `path` points at the offending field. Neither the
 * path nor the message carries raw manifest text, and both have a bounded length.
 */
export class FactoryManifestError extends Error {
    public readonly code: FactoryErrorCode;
    public readonly path: string;

    public constructor(code: FactoryErrorCode, path: string, detail: string) {
        const shown = cut(path, MAX_ERROR_PATH);
        super(cut(`${code} at ${shown}: ${detail}`, MAX_ERROR_MESSAGE));
        this.name = "FactoryManifestError";
        this.code = code;
        this.path = shown;
    }
}

const STATION_REQUIRED = ["id", "do", "stop_when", "needs", "enforced_by"];
const STATION_OPTIONAL = ["report", "role", "max_rounds", "checks", "when_relevant", "not_proof_of"];
/** Allowed range of each limit; depth is fixed at 1 because children may not delegate in v1. */
const LIMIT_RANGES: Readonly<Record<keyof FactoryLimits, readonly [number, number]>> = {
    max_depth: [1, 1],
    max_children_per_request: [1, 8],
    max_parallel_children: [1, 4],
    max_child_turns: [1, 32],
};
const LIMIT_KEYS = Object.keys(LIMIT_RANGES) as (keyof FactoryLimits)[];
const MODEL_KEYS: readonly ModelTier[] = ["orchestrator", "hard", "simple", "search"];
const TRIGGER_KEYS = ["id", "do", "cadence", "max_proposals", "needs", "output"];
const ROLE_KEYS = ["kind", "purpose", "model", "capabilities", "isolation", "create_needs", "may_delegate"];
const APPROVERS: readonly Approver[] = ["agent", "owner"];
const ENFORCERS: readonly Enforcer[] = ["agent", "backend", "ci", "owner"];
const KINDS: readonly RoleKind[] = ["temporary", "persistent"];
const CAPABILITIES: readonly Capability[] = ["text", "workspace_files"];
const ISOLATIONS: readonly Isolation[] = ["none", "container", "microvm"];

/** Mapping keys that may appear in an error path as written; any other key is replaced by a fixed label. */
const SAFE_KEY = /^[A-Za-z0-9_.-]{1,64}$/;

/** A key chosen by the manifest author as it may appear in an error path: itself if safe, else its position. */
function keyLabel(key: string, index: number): string {
    return SAFE_KEY.test(key) ? key : `<invalid key #${index}>`;
}

/** Appends a key or list index to a field path such as `core.yaml:stations[1].do`. */
function join(base: string, key: string | number): string {
    if (typeof key === "number") return `${base}[${key}]`;
    return base.includes(":") ? `${base}.${key}` : `${base}:${key}`;
}

function wrongType(path: string, expected: string): FactoryManifestError {
    return new FactoryManifestError("wrong_type", path, `expected ${expected}`);
}

function isMapping(value: unknown): value is Data {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a mapping whose keys must come from `required` (all present) and `optional`. */
function readObject(value: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Data {
    if (!isMapping(value)) throw wrongType(path, "a mapping");
    Object.keys(value).forEach((key, index) => {
        if (!required.includes(key) && !optional.includes(key)) {
            throw new FactoryManifestError("unknown_key", join(path, keyLabel(key, index)), "key not in contract");
        }
    });
    for (const key of required) {
        if (!Object.hasOwn(value, key)) {
            throw new FactoryManifestError("missing_key", join(path, key), "required key is missing");
        }
    }
    return value;
}

function readMap(value: unknown, path: string): Data {
    if (!isMapping(value)) throw wrongType(path, "a mapping");
    return value;
}

/** Longest text accepted in any field, in code points. */
const MAX_TEXT_LENGTH = 2000;
/** Longest owner name accepted, in code points. */
const MAX_OWNER_LENGTH = 64;
/** Control, format, surrogate, private-use and unassigned characters: invisible or ambiguous when read. */
const HIDDEN_CHARACTER = /\p{C}/u;
/** Line and paragraph separators, which break a line in many renderers just like `\n`. */
const LINE_SEPARATOR = /[\p{Zl}\p{Zp}]/u;
/** A letter or digit that shows on screen; filler letters such as U+3164 are default-ignorable and do not count. */
const VISIBLE_LETTER_OR_DIGIT = /(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}]/u;

/**
 * Reads text that reads the same to a person as to the loader: not blank, no spaces at either end, no hidden
 * characters and not too long. Long texts may contain plain line breaks (`\n`).
 */
function readText(value: unknown, path: string, multiline: boolean, max = MAX_TEXT_LENGTH): string {
    if (typeof value !== "string") throw wrongType(path, "text");
    if (value.normalize("NFC").trim() === "") throw new FactoryManifestError("empty_text", path, "text is blank");
    if (value.trim() !== value) throw new FactoryManifestError("untrimmed_text", path, "spaces at the start or end");
    if (HIDDEN_CHARACTER.test(multiline ? value.replaceAll("\n", "") : value)) {
        throw new FactoryManifestError("invalid_character", path, "control, format or private character");
    }
    if (!multiline && LINE_SEPARATOR.test(value)) {
        throw new FactoryManifestError("invalid_character", path, "line break in a single-line text");
    }
    if ([...value].length > max) throw new FactoryManifestError("text_too_long", path, `longer than ${max} characters`);
    return value;
}

/** Reads a single-line text value. */
function readString(value: unknown, path: string): string {
    return readText(value, path, false);
}

/** Reads a long text value that may span lines. */
function readLongText(value: unknown, path: string): string {
    return readText(value, path, true);
}

/** Reads a string that must be one of `allowed`. */
function readChoice<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
    const text = readString(value, path);
    if (!(allowed as readonly string[]).includes(text)) {
        throw new FactoryManifestError("not_allowed", path, `expected one of ${allowed.join(", ")}`);
    }
    return text as T;
}

function readInteger(value: unknown, path: string): number {
    if (typeof value !== "number" || !Number.isInteger(value)) throw wrongType(path, "an integer");
    return value;
}

function readRange(value: unknown, path: string, min: number, max: number): number {
    const number = readInteger(value, path);
    if (number < min || number > max) throw new FactoryManifestError("out_of_range", path, `expected ${min}..${max}`);
    return number;
}

/** Manifest format version this loader understands. */
const CONTRACT_VERSION = 1;

function readVersion(value: unknown, path: string): number {
    const version = readInteger(value, path);
    if (version !== CONTRACT_VERSION) {
        throw new FactoryManifestError("unsupported_version", path, `expected ${CONTRACT_VERSION}`);
    }
    return version;
}

function readOwner(value: unknown, path: string): string {
    if (typeof value === "string" && value.normalize("NFC").trim() === "") {
        throw new FactoryManifestError("owner_empty", path, "the owner must be named");
    }
    const owner = readText(value, path, false, MAX_OWNER_LENGTH);
    if (!VISIBLE_LETTER_OR_DIGIT.test(owner)) {
        throw new FactoryManifestError("owner_not_visible", path, "the owner needs a visible letter or digit");
    }
    return owner;
}

/**
 * Pattern for every id: the factory id and the ids chosen by the manifest author (roles, stations, triggers, risk
 * areas, decisions and gaps). It also keeps a factory id safe to use as a directory name.
 */
export const ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

function readFactoryId(value: unknown, path: string): string {
    const id = readString(value, path);
    if (!ID_PATTERN.test(id)) {
        throw new FactoryManifestError("invalid_factory_id", path, "expected [a-z][a-z0-9-]{0,31}");
    }
    return id;
}

/** Reads an author-defined id. The pattern also rules out names such as `__proto__` that objects treat specially. */
function readId(value: unknown, path: string): string {
    const id = readString(value, path);
    if (!ID_PATTERN.test(id)) throw new FactoryManifestError("invalid_id", path, "expected [a-z][a-z0-9-]{0,31}");
    return id;
}

/** Reads a `YYYY-MM-DD` date and checks that the day exists in the calendar. */
function readDate(value: unknown, path: string): string {
    const text = readString(value, path);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00Z`) : undefined;
    if (day === undefined || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== text) {
        throw new FactoryManifestError("invalid_date", path, "expected a real date as YYYY-MM-DD");
    }
    return text;
}

function readBoolean(value: unknown, path: string): boolean {
    if (typeof value !== "boolean") throw wrongType(path, "true or false");
    return value;
}

function readList(value: unknown, path: string): unknown[] {
    if (!Array.isArray(value)) throw wrongType(path, "a list");
    return value;
}

/** Most items accepted in a list of texts, capabilities, decisions or gaps. */
const MAX_LIST_ITEMS = 64;

/** Reads a list of at most {@link MAX_LIST_ITEMS} items. */
function readBoundedList(value: unknown, path: string): unknown[] {
    const items = readList(value, path);
    if (items.length > MAX_LIST_ITEMS) {
        throw new FactoryManifestError("too_many_items", path, `more than ${MAX_LIST_ITEMS} items`);
    }
    return items;
}

function readLongTextList(value: unknown, path: string): string[] {
    return readBoundedList(value, path).map((item, index) => readLongText(item, join(path, index)));
}

/** Reads a bounded list used as a set: no item may repeat. */
function readSet<T>(value: unknown, path: string, read: (value: unknown, path: string) => T): T[] {
    const items = readBoundedList(value, path).map((item, index) => read(item, join(path, index)));
    const seen = new Set<T>();
    items.forEach((item, index) => {
        if (seen.has(item)) {
            throw new FactoryManifestError("duplicate_item", join(path, index), "item repeated in this list");
        }
        seen.add(item);
    });
    return items;
}

/** A list item together with the path of the manifest entry that last defined it. */
interface Located<T> {
    value: T;
    path: string;
}

/** Reads every item of a list with an `id`, remembering where each one came from; ids must be unique. */
function readItems<T extends { readonly id: string }>(
    value: unknown,
    path: string,
    read: (value: unknown, path: string) => T,
): Located<T>[] {
    const items = readList(value, path).map((item, index) => ({
        value: read(item, join(path, index)),
        path: join(path, index),
    }));
    const seen = new Set<string>();
    for (const item of items) {
        if (seen.has(item.value.id)) throw duplicateId(item.path);
        seen.add(item.value.id);
    }
    return items;
}

function values<T>(items: readonly Located<T>[]): T[] {
    return items.map((item) => item.value);
}

function duplicateId(itemPath: string): FactoryManifestError {
    return new FactoryManifestError("duplicate_id", join(itemPath, "id"), "id already used in this list");
}

/** Copies the optional keys that are present, reading each with `read`. */
function readOptional<T>(
    data: Data,
    path: string,
    keys: readonly string[],
    read: (value: unknown, path: string) => T,
): Data {
    const out: Data = {};
    for (const key of keys) if (Object.hasOwn(data, key)) out[key] = read(data[key], join(path, key));
    return out;
}

function readStation(value: unknown, path: string): FactoryStation {
    const data = readObject(value, path, STATION_REQUIRED, STATION_OPTIONAL);
    return {
        id: readId(data.id, join(path, "id")),
        do: readLongText(data.do, join(path, "do")),
        stop_when: readLongText(data.stop_when, join(path, "stop_when")),
        needs: readChoice(data.needs, join(path, "needs"), APPROVERS),
        enforced_by: readChoice(data.enforced_by, join(path, "enforced_by"), ENFORCERS),
        ...readOptional(data, path, ["role"], readString),
        ...readOptional(data, path, ["report", "when_relevant"], readLongText),
        ...readOptional(data, path, ["max_rounds"], (v, p) => readRange(v, p, 1, 10)),
        ...readOptional(data, path, ["checks", "not_proof_of"], readLongTextList),
    };
}

function readTrigger(value: unknown, path: string): FactoryTrigger {
    const data = readObject(value, path, TRIGGER_KEYS);
    return {
        id: readId(data.id, join(path, "id")),
        do: readLongText(data.do, join(path, "do")),
        cadence: readChoice(data.cadence, join(path, "cadence"), ["weekly"]),
        max_proposals: readRange(data.max_proposals, join(path, "max_proposals"), 1, 3),
        needs: readChoice(data.needs, join(path, "needs"), ["owner"]),
        output: readLongText(data.output, join(path, "output")),
    };
}

/** A tier value is `<provider> <model>`: two tokens separated by one space. */
const MODEL_FORMAT = /^[a-z][a-z0-9-]* [A-Za-z0-9][A-Za-z0-9._:-]*$/;

function readModel(value: unknown, path: string): string {
    const text = readString(value, path);
    if (!MODEL_FORMAT.test(text)) throw new FactoryManifestError("model_format", path, `expected "<provider> <model>"`);
    return text;
}

function readModels(value: unknown, path: string, all: boolean): Partial<Record<ModelTier, string>> {
    const data = readObject(value, path, all ? MODEL_KEYS : [], all ? [] : MODEL_KEYS);
    return readOptional(data, path, MODEL_KEYS, readModel);
}

function readLimits(value: unknown, path: string, all: boolean): Partial<FactoryLimits> {
    const data = readObject(value, path, all ? LIMIT_KEYS : [], all ? [] : LIMIT_KEYS);
    const limits: Partial<Record<keyof FactoryLimits, number>> = {};
    for (const key of LIMIT_KEYS) {
        if (Object.hasOwn(data, key)) limits[key] = readRange(data[key], join(path, key), ...LIMIT_RANGES[key]);
    }
    return limits;
}

function readTier(value: unknown, path: string): ModelTier {
    const text = readString(value, path);
    if (!(MODEL_KEYS as readonly string[]).includes(text)) {
        throw new FactoryManifestError("unknown_model_tier", path, `expected one of ${MODEL_KEYS.join(", ")}`);
    }
    return text as ModelTier;
}

function readRole(value: unknown, path: string): FactoryRole {
    const data = readObject(value, path, ROLE_KEYS);
    const role = {
        kind: readChoice(data.kind, join(path, "kind"), KINDS),
        purpose: readLongText(data.purpose, join(path, "purpose")),
        model: readTier(data.model, join(path, "model")),
        capabilities: readSet(data.capabilities, join(path, "capabilities"), (item, itemPath) =>
            readChoice(item, itemPath, CAPABILITIES),
        ),
        isolation: readChoice(data.isolation, join(path, "isolation"), ISOLATIONS),
        create_needs: readChoice(data.create_needs, join(path, "create_needs"), APPROVERS),
        may_delegate: readBoolean(data.may_delegate, join(path, "may_delegate")),
    };
    if (role.capabilities.length === 0) {
        throw new FactoryManifestError("empty_list", join(path, "capabilities"), "a role needs a capability");
    }
    if (
        role.capabilities.includes("workspace_files") &&
        ISOLATIONS.indexOf(role.isolation) < ISOLATIONS.indexOf("container")
    ) {
        throw new FactoryManifestError(
            "isolation_too_weak",
            join(path, "isolation"),
            "workspace_files needs a container",
        );
    }
    if (role.kind === "persistent" && role.create_needs !== "owner") {
        throw new FactoryManifestError(
            "persistent_needs_owner",
            join(path, "create_needs"),
            "persistent roles need owner",
        );
    }
    // v1 allows only one level of delegation, so a child can never create its own children.
    if (role.may_delegate) {
        throw new FactoryManifestError("delegation_not_allowed", join(path, "may_delegate"), "must be false in v1");
    }
    return { ...role, may_delegate: false };
}

function readDecision(value: unknown, path: string): FactoryDecision {
    const data = readObject(value, path, ["id", "date", "said", "means"]);
    return {
        id: readId(data.id, join(path, "id")),
        date: readDate(data.date, join(path, "date")),
        said: readLongText(data.said, join(path, "said")),
        means: readLongText(data.means, join(path, "means")),
    };
}

function readGap(value: unknown, path: string): FactoryGap {
    const data = readObject(value, path, ["id", "text"]);
    return { id: readId(data.id, join(path, "id")), text: readLongText(data.text, join(path, "text")) };
}

/** Most risk areas, patterns per area and actions per area accepted. */
const MAX_RISK_ITEMS = 32;
/** Longest risk path pattern accepted. */
const MAX_RISK_PATH_LENGTH = 200;
/** A pattern segment: plain path characters and `*`, which never crosses `/`. A segment of `**` spans directories. */
const RISK_PATH_SEGMENT = /^[A-Za-z0-9._*-]+$/;
const RISK_ACTION = /^[a-z][a-z0-9_]{0,63}$/;

/** Reads one risk path pattern: a repository-relative POSIX path in the closed grammar described above. */
function readRiskPath(value: unknown, path: string): string {
    const pattern = readString(value, path);
    const valid =
        pattern.length <= MAX_RISK_PATH_LENGTH &&
        pattern
            .split("/")
            .every(
                (segment) =>
                    segment === "**" || (RISK_PATH_SEGMENT.test(segment) && segment !== "." && segment !== ".."),
            );
    if (!valid) throw new FactoryManifestError("invalid_risk_path", path, "not a relative path pattern in the grammar");
    return pattern;
}

function readRiskAction(value: unknown, path: string): string {
    const action = readString(value, path);
    if (!RISK_ACTION.test(action))
        throw new FactoryManifestError("invalid_risk_action", path, "expected [a-z][a-z0-9_]{0,63}");
    return action;
}

/** Reads a bounded set; `code` is reported when the list has too many items. */
function readBoundedSet(
    value: unknown,
    path: string,
    code: FactoryErrorCode,
    read: (value: unknown, path: string) => string,
): string[] {
    if (readList(value, path).length > MAX_RISK_ITEMS) {
        throw new FactoryManifestError(code, path, `more than ${MAX_RISK_ITEMS} items`);
    }
    return readSet(value, path, read);
}

function readArea(value: unknown, path: string): RiskArea {
    const data = readObject(value, path, ["id", "why", "evidence", "match"]);
    const matchPath = join(path, "match");
    const matchData = readObject(data.match, matchPath, [], ["paths", "actions"]);
    const match: RiskMatch = {
        ...(Object.hasOwn(matchData, "paths") && {
            paths: readBoundedSet(matchData.paths, join(matchPath, "paths"), "invalid_risk_path", readRiskPath),
        }),
        ...(Object.hasOwn(matchData, "actions") && {
            actions: readBoundedSet(
                matchData.actions,
                join(matchPath, "actions"),
                "invalid_risk_action",
                readRiskAction,
            ),
        }),
    };
    if (!match.paths?.length && !match.actions?.length) {
        throw new FactoryManifestError("risk_match_empty", matchPath, "needs at least one path or action");
    }
    return {
        id: readId(data.id, join(path, "id")),
        why: readLongText(data.why, join(path, "why")),
        evidence: readLongText(data.evidence, join(path, "evidence")),
        match,
    };
}

/** Matches one path segment against a pattern segment where `*` stands for any run of characters. */
function matchSegment(pattern: string, text: string): boolean {
    // Greedy scan that only returns to the last star: at most pattern length times text length steps.
    let p = 0;
    let t = 0;
    let star = -1;
    let mark = 0;
    while (t < text.length) {
        if (p < pattern.length && pattern[p] === "*") {
            star = p++;
            mark = t;
        } else if (p < pattern.length && pattern[p] === text[t]) {
            p++;
            t++;
        } else if (star >= 0) {
            p = star + 1;
            t = ++mark;
        } else {
            return false;
        }
    }
    while (pattern[p] === "*") p++;
    return p === pattern.length;
}

/**
 * Matches a repository path against a risk path pattern. `reach[j]` says whether the pattern segments seen so far
 * can consume the first `j` path segments, so the cost is bounded by segments times segment length.
 */
function matchRiskPath(pattern: string, file: string): boolean {
    const parts = file.split("/");
    let reach = parts.map((_, index) => index === 0).concat(parts.length === 0);
    for (const segment of pattern.split("/")) {
        const next = new Array<boolean>(parts.length + 1).fill(false);
        let any = false;
        for (let j = 0; j <= parts.length; j++) {
            if (segment === "**") {
                any ||= reach[j];
                next[j] = any;
            } else if (j > 0) {
                next[j] = reach[j - 1] && matchSegment(segment, parts[j - 1]);
            }
        }
        reach = next;
    }
    return reach[parts.length];
}

/**
 * Merges factory entries into a core list by `id`: a known id overrides the given fields, `remove: true` drops it,
 * and a new id is inserted after `after` or appended. Entries apply in order, so later ones see earlier changes.
 * An item the core gates with `needs: owner` is locked: no factory entry may name it. Items gated by the agent may
 * still be tightened to `needs: owner`.
 */
function mergeById<T extends { readonly id: string; readonly needs: string }>(
    base: readonly Located<T>[],
    entries: readonly unknown[],
    path: string,
    read: (value: unknown, path: string) => T,
): Located<T>[] {
    const merged = [...base];
    const seen = new Set<string>();
    entries.forEach((entry, index) => {
        const entryPath = join(path, index);
        const { after, remove, ...fields } = readMap(entry, entryPath);
        const id = readId(fields.id, join(entryPath, "id"));
        if (seen.has(id)) throw duplicateId(entryPath);
        seen.add(id);
        const position = merged.findIndex((item) => item.value.id === id);
        if (base.some((item) => item.value.id === id && item.value.needs === "owner")) {
            throw new FactoryManifestError("overrides_owner_gate", join(entryPath, "id"), "the core locks this item");
        }
        if (remove !== undefined) {
            if (readBoolean(remove, join(entryPath, "remove")) !== true) {
                throw new FactoryManifestError(
                    "not_allowed",
                    join(entryPath, "remove"),
                    "only remove: true is allowed",
                );
            }
            const keys = Object.keys(readMap(entry, entryPath));
            const extra = after !== undefined ? "after" : keys.find((key) => key !== "id" && key !== "remove");
            if (extra !== undefined) {
                const label = keyLabel(extra, keys.indexOf(extra));
                throw new FactoryManifestError("remove_with_fields", join(entryPath, label), "remove takes only id");
            }
            if (position < 0) throw new FactoryManifestError("remove_unknown", join(entryPath, "id"), "unknown id");
            merged.splice(position, 1);
        } else if (position >= 0) {
            if (after !== undefined) {
                throw new FactoryManifestError(
                    "after_on_existing",
                    join(entryPath, "after"),
                    "after is only for new ids",
                );
            }
            merged[position] = { value: read({ ...merged[position].value, ...fields }, entryPath), path: entryPath };
        } else if (after !== undefined) {
            const anchor = readString(after, join(entryPath, "after"));
            const anchorPosition = merged.findIndex((item) => item.value.id === anchor);
            if (anchorPosition < 0) {
                throw new FactoryManifestError("after_unknown", join(entryPath, "after"), "unknown id");
            }
            merged.splice(anchorPosition + 1, 0, { value: read(fields, entryPath), path: entryPath });
        } else {
            merged.push({ value: read(fields, entryPath), path: entryPath });
        }
    });
    return merged;
}

/** core.yaml after validation; list items keep their source path for later error messages. */
interface CoreManifest {
    version: number;
    trivial: string[];
    models: Partial<Record<ModelTier, string>>;
    limits: Partial<FactoryLimits>;
    stations: Located<FactoryStation>[];
    triggers: Located<FactoryTrigger>[];
}

/** factory.yaml after validation; station and trigger entries stay raw until merged over the core. */
interface FactoryManifestData {
    extends: string;
    factory: string;
    owner: string;
    as_of: string;
    objective: FactoryObjective;
    roles: Record<string, FactoryRole>;
    stations: unknown[];
    trivial?: string[];
    triggers: unknown[];
    decisions: FactoryDecision[];
    gaps: FactoryGap[];
    models: Partial<Record<ModelTier, string>>;
    limits: Partial<FactoryLimits>;
}

function readCore(data: unknown): CoreManifest {
    const path = "core.yaml";
    const core = readObject(data, path, ["version", "trivial", "models", "limits", "stations", "triggers"]);
    return {
        version: readVersion(core.version, join(path, "version")),
        trivial: readLongTextList(core.trivial, join(path, "trivial")),
        models: readModels(core.models, join(path, "models"), true),
        limits: readLimits(core.limits, join(path, "limits"), true),
        stations: readItems(core.stations, join(path, "stations"), readStation),
        triggers: readItems(core.triggers, join(path, "triggers"), readTrigger),
    };
}

function readFactory(data: unknown): FactoryManifestData {
    const path = "factory.yaml";
    const factory = readObject(
        data,
        path,
        ["extends", "factory", "owner", "as_of", "objective", "roles", "stations"],
        ["trivial", "models", "limits", "triggers", "decisions", "gaps"],
    );
    const objectivePath = join(path, "objective");
    const objective = readObject(factory.objective, objectivePath, ["outcome", "measure", "guards"]);
    const rolesPath = join(path, "roles");
    // Without a prototype, `roles[name]` and `name in roles` only ever see roles written in the manifest.
    const roles = Object.create(null) as Record<string, FactoryRole>;
    Object.entries(readMap(factory.roles, rolesPath)).forEach(([id, role], index) => {
        const rolePath = join(rolesPath, keyLabel(id, index));
        roles[readId(id, rolePath)] = readRole(role, rolePath);
    });
    return {
        extends: readString(factory.extends, join(path, "extends")),
        factory: readFactoryId(factory.factory, join(path, "factory")),
        owner: readOwner(factory.owner, join(path, "owner")),
        as_of: readDate(factory.as_of, join(path, "as_of")),
        objective: {
            outcome: readLongText(objective.outcome, join(objectivePath, "outcome")),
            measure: readString(objective.measure, join(objectivePath, "measure")),
            guards: readSet(objective.guards, join(objectivePath, "guards"), readString),
        },
        roles,
        stations: readList(factory.stations, join(path, "stations")),
        trivial: Object.hasOwn(factory, "trivial")
            ? readLongTextList(factory.trivial, join(path, "trivial"))
            : undefined,
        triggers: Object.hasOwn(factory, "triggers") ? readList(factory.triggers, join(path, "triggers")) : [],
        decisions: Object.hasOwn(factory, "decisions")
            ? values(
                  readItems(
                      readBoundedList(factory.decisions, join(path, "decisions")),
                      join(path, "decisions"),
                      readDecision,
                  ),
              )
            : [],
        gaps: Object.hasOwn(factory, "gaps")
            ? values(readItems(readBoundedList(factory.gaps, join(path, "gaps")), join(path, "gaps"), readGap))
            : [],
        models: Object.hasOwn(factory, "models") ? readModels(factory.models, join(path, "models"), false) : {},
        limits: Object.hasOwn(factory, "limits") ? readLimits(factory.limits, join(path, "limits"), false) : {},
    };
}

function readRiskAreas(value: unknown, path: string): unknown[] {
    const areas = readList(value, path);
    if (areas.length > MAX_RISK_ITEMS) {
        throw new FactoryManifestError("too_many_risk_areas", path, `more than ${MAX_RISK_ITEMS} areas`);
    }
    return areas;
}

function readRisk(data: unknown): FactoryRisk {
    const path = "risk.yaml";
    const risk = readObject(data, path, ["version", "owner", "areas"]);
    return {
        version: readVersion(risk.version, join(path, "version")),
        owner: readOwner(risk.owner, join(path, "owner")),
        areas: values(readItems(readRiskAreas(risk.areas, join(path, "areas")), join(path, "areas"), readArea)),
    };
}

/** Largest manifest accepted, in bytes. */
const MAX_MANIFEST_BYTES = 64 * 1024;

const YAML_ERROR_CODES: Readonly<Record<string, FactoryErrorCode>> = {
    MULTIPLE_DOCS: "yaml_multiple_documents",
};

/** A mapping key for error paths: its source text if that is safe to show, else a label with its position. */
function keyText(key: unknown, index: number): string {
    return keyLabel(isScalar(key) ? (key.source ?? String(key.value)) : "", index);
}

/** Field path of a node in the document tree, in the same form the readers use (`core.yaml:stations[1].do`). */
function treePath(file: string, ancestors: readonly unknown[], node: unknown): string {
    const chain = [...ancestors, node];
    let out = file;
    for (let index = 0; index < chain.length - 1; index++) {
        const parent = chain[index];
        const child = chain[index + 1];
        const map = chain[index - 1];
        if (isPair(parent) && child === parent.value) {
            out = join(out, keyText(parent.key, isMap(map) ? map.items.indexOf(parent) : 0));
        } else if (isSeq(parent)) out = join(out, parent.items.indexOf(child));
    }
    return out;
}

/**
 * Checks the document tree before it becomes plain data. Every mapping key must be a string scalar so that `true`
 * and `"true"` cannot both become the key `"true"`, and keys are compared by that text.
 */
function checkTree(document: Document, file: string): void {
    visit(document, (_key, node, ancestors) => {
        const where = isNode(node) && node.range ? `offset ${node.range[0]}` : "";
        if (isAlias(node) || ((isScalar(node) || isCollection(node)) && node.anchor)) {
            throw new FactoryManifestError("yaml_anchor", file, `anchor or alias at ${where}`);
        }
        if ((isScalar(node) || isCollection(node)) && node.tag) {
            throw new FactoryManifestError("yaml_tag", file, `explicit tag at ${where}`);
        }
        // The core schema also reads 0x8, 0o10, +8, 8e0 and 010 as numbers; only plain decimal digits without a
        // leading zero read the same to every person and YAML version.
        if (isScalar(node) && typeof node.value === "number") {
            if (node.type !== "PLAIN" || !/^(0|[1-9][0-9]*)$/.test(node.source ?? "")) {
                throw wrongType(treePath(file, ancestors, node), "an integer written as plain digits");
            }
        }
        if (isMap(node)) {
            const seen = new Set<string>();
            for (const [index, pair] of node.items.entries()) {
                const at = join(treePath(file, ancestors, node), keyText(pair.key, index));
                if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
                    throw new FactoryManifestError("yaml_non_string_key", at, "mapping keys must be text");
                }
                if (seen.has(pair.key.value)) throw new FactoryManifestError("yaml_duplicate_key", at, "key repeated");
                seen.add(pair.key.value);
            }
        }
        return undefined;
    });
}

/**
 * Parses one manifest as a single plain YAML 1.2 document. Anchors, aliases and explicit tags are refused so the
 * text reads the same to a person as it does to the loader.
 */
function parseManifest(text: string, file: string): unknown {
    if (Buffer.byteLength(text, "utf8") > MAX_MANIFEST_BYTES) {
        throw new FactoryManifestError("file_too_large", file, `larger than ${MAX_MANIFEST_BYTES} bytes`);
    }
    // Duplicate keys are checked in checkTree by key text, which also covers keys the library treats as distinct.
    const document = parseDocument(text, { schema: "core", uniqueKeys: false, merge: false });
    const [error] = document.errors;
    if (error !== undefined) {
        const line = error.linePos?.[0].line ?? 0;
        throw new FactoryManifestError(
            YAML_ERROR_CODES[error.code] ?? "yaml_syntax",
            file,
            `line ${line}: ${error.code}`,
        );
    }
    checkTree(document, file);
    return document.toJS();
}

/** JSON with mapping keys sorted at every level, so equal content always serializes to the same text. */
function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (typeof value === "object" && value !== null) {
        const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
    }
    return JSON.stringify(value);
}

function deepFreeze<T>(value: T): T {
    if (typeof value === "object" && value !== null) {
        for (const item of Object.values(value)) deepFreeze(item);
        Object.freeze(value);
    }
    return value;
}

/** Repository directory holding the factory manifests; risk paths are relative to the repository root. */
const FACTORY_SOURCE_DIR = "apps/agents/src/factories";

/** Requires the `factory` risk area and checks that its paths cover the three manifests of this factory. */
function checkFactoryArea(areas: readonly RiskArea[], id: string): void {
    const index = areas.findIndex((area) => area.id === "factory");
    if (index < 0) {
        throw new FactoryManifestError("risk_factory_area_missing", "risk.yaml:areas", "add an area with id factory");
    }
    const patterns = areas[index].match.paths ?? [];
    const files = ["core.yaml", `${id}/factory.yaml`, `${id}/risk.yaml`].map((file) => `${FACTORY_SOURCE_DIR}/${file}`);
    const uncovered = files.find((file) => !patterns.some((pattern) => matchRiskPath(pattern, file)));
    if (uncovered !== undefined) {
        throw new FactoryManifestError(
            "risk_factory_area_uncovered",
            `risk.yaml:areas[${index}].match.paths`,
            `${uncovered} not covered`,
        );
    }
}

/** Validates and merges the three manifest texts of one factory. */
export function resolveFactory({ core, factory, risk }: FactorySources): ResolvedFactory {
    const coreData = readCore(parseManifest(core, "core.yaml"));
    const factoryData = readFactory(parseManifest(factory, "factory.yaml"));
    const riskData = readRisk(parseManifest(risk, "risk.yaml"));
    if (factoryData.extends !== `core@${coreData.version}`) {
        throw new FactoryManifestError("extends_mismatch", "factory.yaml:extends", `expected core@${coreData.version}`);
    }
    if (riskData.owner !== factoryData.owner) {
        throw new FactoryManifestError("owner_mismatch", "risk.yaml:owner", "must match the owner in factory.yaml");
    }
    checkFactoryArea(riskData.areas, factoryData.factory);
    const stations = mergeById(coreData.stations, factoryData.stations, "factory.yaml:stations", readStation);
    for (const { value, path } of stations) {
        if (value.role !== undefined && !Object.hasOwn(factoryData.roles, value.role)) {
            throw new FactoryManifestError("unknown_role", join(path, "role"), "no such role in factory.yaml");
        }
    }
    const triggers = mergeById(coreData.triggers, factoryData.triggers, "factory.yaml:triggers", readTrigger);
    // core.yaml must list every tier and limit, so the merged maps are complete.
    const limits = { ...coreData.limits, ...factoryData.limits } as FactoryLimits;
    if (limits.max_parallel_children > limits.max_children_per_request) {
        const file = Object.hasOwn(factoryData.limits, "max_parallel_children") ? "factory.yaml" : "core.yaml";
        throw new FactoryManifestError(
            "parallel_exceeds_children",
            `${file}:limits.max_parallel_children`,
            "more than max_children_per_request",
        );
    }
    // Without a prototype, `models[tier]` only ever sees tiers written in the manifests.
    const models = Object.assign(Object.create(null), coreData.models, factoryData.models) as Record<ModelTier, string>;
    const content: Omit<ResolvedFactory, "hash"> = {
        core_version: coreData.version,
        factory: factoryData.factory,
        owner: factoryData.owner,
        as_of: factoryData.as_of,
        objective: factoryData.objective,
        trivial: factoryData.trivial ?? coreData.trivial,
        models,
        limits,
        roles: factoryData.roles,
        stations: values(stations),
        triggers: values(triggers),
        decisions: factoryData.decisions,
        gaps: factoryData.gaps,
        risk: riskData,
    };
    const hash = createHash("sha256").update(canonicalJson(content)).digest("hex");
    return deepFreeze({ ...content, hash });
}

/** Turns a failed filesystem call into a manifest error that names only the path relative to the root. */
function unreadable(relative: string, error: unknown): FactoryManifestError {
    if (error instanceof FactoryManifestError) return error;
    // Only the error code is kept: the system message contains the absolute host path.
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";
    return new FactoryManifestError("manifest_unreadable", relative, code);
}

/** Reads one manifest below `root` without following a symlink, refusing anything but a small regular file. */
async function readManifest(root: string, relative: string): Promise<string> {
    // O_NOFOLLOW refuses a symlink at the last step; O_NONBLOCK keeps a FIFO from blocking the open.
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    let handle: FileHandle;
    try {
        handle = await open(nodePath.join(root, relative), flags);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ELOOP") {
            throw new FactoryManifestError("unsafe_file", relative, "symlinks are not followed");
        }
        throw unreadable(relative, error);
    }
    try {
        const info = await handle.stat();
        if (!info.isFile()) throw new FactoryManifestError("not_regular_file", relative, "not a regular file");
        if (info.size > MAX_MANIFEST_BYTES) {
            throw new FactoryManifestError("file_too_large", relative, `larger than ${MAX_MANIFEST_BYTES} bytes`);
        }
        // Read at most one byte past the limit: more than the limit means the file grew after the size check.
        const buffer = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
        let length = 0;
        while (length < buffer.length) {
            const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
            if (bytesRead === 0) break;
            length += bytesRead;
        }
        if (length > MAX_MANIFEST_BYTES) {
            throw new FactoryManifestError("file_changed", relative, "the file grew while it was read");
        }
        return buffer.toString("utf8", 0, length);
    } catch (error) {
        throw unreadable(relative, error);
    } finally {
        await handle.close();
    }
}

/**
 * Resolves `root` and `root/<id>` and checks that the factory directory is exactly `<resolved root>/<id>`, so it
 * is neither a symlink nor reached through one. Returns the resolved root.
 */
async function resolveDirectory(root: string, id: string): Promise<string> {
    const realRoot = await realpath(root).catch((error: unknown) => {
        throw unreadable(".", error);
    });
    const expected = nodePath.join(realRoot, id);
    const realDirectory = await realpath(expected).catch((error: unknown) => {
        throw unreadable(id, error);
    });
    if (realDirectory !== expected) {
        throw new FactoryManifestError("unsafe_file", id, "the factory directory must be a real directory in root");
    }
    return realRoot;
}

/** Rewrites an error from {@link resolveFactory} so its path is relative to the root (`<id>/factory.yaml:…`). */
function fromRoot(error: unknown, id: string): unknown {
    if (!(error instanceof FactoryManifestError) || error.path.startsWith("core.yaml")) return error;
    const detail = error.message.slice(`${error.code} at ${error.path}: `.length);
    return new FactoryManifestError(error.code, `${id}/${error.path}`, detail);
}

/**
 * Reads `root/core.yaml`, `root/<id>/factory.yaml` and `root/<id>/risk.yaml` and resolves them. The id must match
 * {@link ID_PATTERN}, no manifest may be a symlink, and the factory directory must resolve to `<root>/<id>` both
 * before and after the three files are read. Those two checks only see a swap that is still in place when they run:
 * a directory swapped for a symlink and swapped back between them is not detected. The defence against that is that
 * `root` must be a directory that only the service writes. Every failure is a {@link FactoryManifestError} whose
 * path is relative to `root`.
 */
export async function loadFactory(root: string, id: string): Promise<ResolvedFactory> {
    if (!ID_PATTERN.test(id)) {
        throw new FactoryManifestError("invalid_factory_id", "id", "expected [a-z][a-z0-9-]{0,31}");
    }
    const realRoot = await resolveDirectory(root, id);
    const sources: FactorySources = {
        core: await readManifest(realRoot, "core.yaml"),
        factory: await readManifest(realRoot, `${id}/factory.yaml`),
        risk: await readManifest(realRoot, `${id}/risk.yaml`),
    };
    // Catches a swap of the root or the factory directory that is still in place after reading; a swap undone
    // before this point goes unnoticed, which is why root must be written only by the service.
    if ((await resolveDirectory(root, id)) !== realRoot) {
        throw new FactoryManifestError("unsafe_file", ".", "the root changed while it was read");
    }
    let resolved: ResolvedFactory;
    try {
        resolved = resolveFactory(sources);
    } catch (error) {
        throw fromRoot(error, id);
    }
    if (resolved.factory !== id) {
        throw new FactoryManifestError(
            "factory_id_mismatch",
            `${id}/factory.yaml:factory`,
            `expected ${id} to match its directory`,
        );
    }
    return resolved;
}
