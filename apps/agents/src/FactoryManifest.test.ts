/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    closeSync,
    constants,
    mkdirSync,
    mkdtempSync,
    openSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import * as factoryModule from "./FactoryManifest.ts";
import { FactoryManifestError, loadFactory, resolveFactory } from "./FactoryManifest.ts";
import type { ResolvedFactory } from "./factoryTypes.ts";

type Manifest = Record<string, unknown>;
type Edits = Record<string, unknown>;

interface Fixture {
    core: Manifest;
    factory: Manifest;
    risk: Manifest;
}

function station(id: string, extra: Manifest = {}): Manifest {
    return { id, do: `fazer ${id}`, stop_when: `${id} pronto`, needs: "agent", enforced_by: "agent", ...extra };
}

function fixture(): Fixture {
    return {
        core: {
            version: 1,
            trivial: ["texto curto"],
            models: {
                orchestrator: "anthropic modelo-a",
                hard: "anthropic modelo-b",
                simple: "anthropic modelo-c",
                search: "anthropic modelo-d",
            },
            limits: { max_depth: 1, max_children_per_request: 4, max_parallel_children: 2, max_child_turns: 8 },
            stations: [
                station("pedido"),
                station("provar"),
                station("entregar", { needs: "owner", enforced_by: "owner" }),
            ],
            triggers: [
                { id: "revisao", do: "rever", cadence: "weekly", max_proposals: 1, needs: "owner", output: "lista" },
            ],
        },
        factory: {
            extends: "core@1",
            factory: "demo",
            owner: "Dona",
            as_of: "2026-11-25",
            objective: { outcome: "entregar", measure: "entregas", guards: ["privacidade"] },
            roles: {
                revisor: {
                    kind: "temporary",
                    purpose: "revisar",
                    model: "hard",
                    capabilities: ["text"],
                    isolation: "none",
                    create_needs: "agent",
                    may_delegate: false,
                },
            },
            stations: [],
        },
        risk: {
            version: 1,
            owner: "Dona",
            areas: [
                {
                    id: "factory",
                    why: "muda as regras",
                    evidence: "diff revisado",
                    match: { paths: ["apps/agents/src/factories/**"] },
                },
            ],
        },
    };
}

/** Applies dotted-path edits ("stations.0.needs") to a manifest; `undefined` deletes the key. */
function edit(target: Manifest, edits: Edits): void {
    for (const [dotted, value] of Object.entries(edits)) {
        const parts = dotted.split(".");
        let node = target as Record<string, unknown>;
        for (const part of parts.slice(0, -1)) node = node[part] as Record<string, unknown>;
        const last = parts[parts.length - 1];
        if (value === undefined) delete node[last];
        else node[last] = value;
    }
}

function resolveWith(edits: { core?: Edits; factory?: Edits; risk?: Edits } = {}): ResolvedFactory {
    const manifests = fixture();
    edit(manifests.core, edits.core ?? {});
    edit(manifests.factory, edits.factory ?? {});
    edit(manifests.risk, edits.risk ?? {});
    return resolveFactory({
        core: stringify(manifests.core),
        factory: stringify(manifests.factory),
        risk: stringify(manifests.risk),
    });
}

void test("a minimal factory resolves with the core stations in order", () => {
    const resolved = resolveWith();
    assert.equal(resolved.factory, "demo");
    assert.equal(resolved.owner, "Dona");
    assert.deepEqual(
        resolved.stations.map((s) => s.id),
        ["pedido", "provar", "entregar"],
    );
});

function rejects(edits: Parameters<typeof resolveWith>[0], code: string, path: string): void {
    assert.throws(
        () => resolveWith(edits),
        (error: unknown) => {
            assert.ok(error instanceof FactoryManifestError, `expected FactoryManifestError, got ${String(error)}`);
            assert.deepEqual({ code: error.code, path: error.path }, { code, path });
            return true;
        },
    );
}

void test("an unknown key is rejected at any level with its path", () => {
    rejects({ core: { extra: 1 } }, "unknown_key", "core.yaml:extra");
    rejects({ core: { "stations.1.colour": "azul" } }, "unknown_key", "core.yaml:stations[1].colour");
    rejects({ core: { "limits.max_cost": 3 } }, "unknown_key", "core.yaml:limits.max_cost");
    rejects({ factory: { "roles.revisor.color": "azul" } }, "unknown_key", "factory.yaml:roles.revisor.color");
    rejects({ factory: { "objective.extra": "x" } }, "unknown_key", "factory.yaml:objective.extra");
    rejects({ risk: { "areas.0.match.globs": ["x"] } }, "unknown_key", "risk.yaml:areas[0].match.globs");
});

void test("a value of the wrong type is rejected with its path", () => {
    rejects({ core: { version: "1" } }, "wrong_type", "core.yaml:version");
    rejects({ core: { version: 1.5 } }, "wrong_type", "core.yaml:version");
    rejects({ core: { trivial: "texto" } }, "wrong_type", "core.yaml:trivial");
    rejects({ core: { trivial: [1] } }, "wrong_type", "core.yaml:trivial[0]");
    rejects({ core: { "limits.max_depth": "1" } }, "wrong_type", "core.yaml:limits.max_depth");
    rejects({ core: { "stations.0.needs": 3 } }, "wrong_type", "core.yaml:stations[0].needs");
    rejects({ core: { stations: { pedido: {} } } }, "wrong_type", "core.yaml:stations");
    rejects({ factory: { roles: [] } }, "wrong_type", "factory.yaml:roles");
    rejects(
        { factory: { "roles.revisor.may_delegate": "false" } },
        "wrong_type",
        "factory.yaml:roles.revisor.may_delegate",
    );
    rejects(
        { factory: { "roles.revisor.capabilities": "text" } },
        "wrong_type",
        "factory.yaml:roles.revisor.capabilities",
    );
    rejects({ risk: { areas: {} } }, "wrong_type", "risk.yaml:areas");
    rejects({ risk: { "areas.0.why": 3 } }, "wrong_type", "risk.yaml:areas[0].why");
});

void test("a missing required key is rejected with its path", () => {
    rejects({ core: { limits: undefined } }, "missing_key", "core.yaml:limits");
    rejects({ core: { "stations.1.stop_when": undefined } }, "missing_key", "core.yaml:stations[1].stop_when");
    rejects(
        { factory: { "roles.revisor.isolation": undefined } },
        "missing_key",
        "factory.yaml:roles.revisor.isolation",
    );
    rejects({ risk: { "areas.0.evidence": undefined } }, "missing_key", "risk.yaml:areas[0].evidence");
});

void test("a manifest whose document is not a mapping is rejected", () => {
    assert.throws(() => resolveFactory({ core: "- 1\n", factory: "a: 1\n", risk: "a: 1\n" }), {
        code: "wrong_type",
        path: "core.yaml",
    });
});

void test("a value outside its closed set is rejected", () => {
    rejects({ core: { "stations.0.needs": "anyone" } }, "not_allowed", "core.yaml:stations[0].needs");
    rejects({ core: { "stations.0.enforced_by": "magic" } }, "not_allowed", "core.yaml:stations[0].enforced_by");
    rejects({ factory: { "roles.revisor.kind": "forever" } }, "not_allowed", "factory.yaml:roles.revisor.kind");
    rejects({ factory: { "roles.revisor.isolation": "vm" } }, "not_allowed", "factory.yaml:roles.revisor.isolation");
    rejects(
        { factory: { "roles.revisor.capabilities": ["text", "shell"] } },
        "not_allowed",
        "factory.yaml:roles.revisor.capabilities[1]",
    );
    rejects(
        { factory: { "roles.revisor.create_needs": "nobody" } },
        "not_allowed",
        "factory.yaml:roles.revisor.create_needs",
    );
    rejects({ core: { "triggers.0.cadence": "daily" } }, "not_allowed", "core.yaml:triggers[0].cadence");
    rejects({ core: { "triggers.0.needs": "agent" } }, "not_allowed", "core.yaml:triggers[0].needs");
});

void test("role policy: files need a container, persistent roles need the owner and nobody delegates", () => {
    rejects(
        { factory: { "roles.revisor.capabilities": ["text", "workspace_files"] } },
        "isolation_too_weak",
        "factory.yaml:roles.revisor.isolation",
    );
    rejects(
        { factory: { "roles.revisor.kind": "persistent" } },
        "persistent_needs_owner",
        "factory.yaml:roles.revisor.create_needs",
    );
    rejects(
        { factory: { "roles.revisor.may_delegate": true } },
        "delegation_not_allowed",
        "factory.yaml:roles.revisor.may_delegate",
    );
    const allowed = resolveWith({
        factory: {
            "roles.revisor.capabilities": ["text", "workspace_files"],
            "roles.revisor.isolation": "container",
            "roles.revisor.kind": "persistent",
            "roles.revisor.create_needs": "owner",
        },
    });
    assert.equal(allowed.roles.revisor.isolation, "container");
});

void test("a number outside its range is rejected", () => {
    rejects({ core: { "limits.max_depth": 2 } }, "out_of_range", "core.yaml:limits.max_depth");
    rejects(
        { core: { "limits.max_children_per_request": 0 } },
        "out_of_range",
        "core.yaml:limits.max_children_per_request",
    );
    rejects(
        { core: { "limits.max_children_per_request": 9 } },
        "out_of_range",
        "core.yaml:limits.max_children_per_request",
    );
    rejects({ core: { "limits.max_parallel_children": 5 } }, "out_of_range", "core.yaml:limits.max_parallel_children");
    rejects({ core: { "limits.max_child_turns": 33 } }, "out_of_range", "core.yaml:limits.max_child_turns");
    rejects(
        { factory: { limits: { max_parallel_children: 0 } } },
        "out_of_range",
        "factory.yaml:limits.max_parallel_children",
    );
    rejects({ core: { "stations.1.max_rounds": 0 } }, "out_of_range", "core.yaml:stations[1].max_rounds");
    rejects({ core: { "stations.1.max_rounds": 11 } }, "out_of_range", "core.yaml:stations[1].max_rounds");
    rejects({ core: { "triggers.0.max_proposals": 4 } }, "out_of_range", "core.yaml:triggers[0].max_proposals");
});

void test("models and limits merge key by key over the core", () => {
    const resolved = resolveWith({
        factory: { models: { simple: "openai modelo-x" }, limits: { max_parallel_children: 1 } },
    });
    assert.deepEqual(
        { ...resolved.models },
        {
            orchestrator: "anthropic modelo-a",
            hard: "anthropic modelo-b",
            simple: "openai modelo-x",
            search: "anthropic modelo-d",
        },
    );
    assert.deepEqual(resolved.limits, {
        max_depth: 1,
        max_children_per_request: 4,
        max_parallel_children: 1,
        max_child_turns: 8,
    });
});

void test("a model tier value must read as provider and model", () => {
    rejects({ core: { "models.hard": "claude" } }, "model_format", "core.yaml:models.hard");
    rejects({ core: { "models.hard": "anthropic claude extra" } }, "model_format", "core.yaml:models.hard");
    rejects({ factory: { models: { search: "Anthropic  x" } } }, "model_format", "factory.yaml:models.search");
});

void test("a role must use a known model tier", () => {
    rejects({ factory: { "roles.revisor.model": "giant" } }, "unknown_model_tier", "factory.yaml:roles.revisor.model");
});

void test("factory stations override by id, insert after an id, append at the end and remove", () => {
    const resolved = resolveWith({
        factory: {
            stations: [
                { id: "provar", do: "provar com teste", max_rounds: 2 },
                { ...station("revisar"), after: "provar" },
                station("relatar"),
                { id: "pedido", remove: true },
            ],
        },
    });
    assert.deepEqual(
        resolved.stations.map((s) => s.id),
        ["provar", "revisar", "entregar", "relatar"],
    );
    assert.deepEqual(resolved.stations[0], {
        id: "provar",
        do: "provar com teste",
        stop_when: "provar pronto",
        needs: "agent",
        enforced_by: "agent",
        max_rounds: 2,
    });
    assert.equal("after" in resolved.stations[1], false);
});

void test("station merge controls are rejected when they do not fit", () => {
    rejects(
        { factory: { stations: [{ id: "provar", after: "pedido" }] } },
        "after_on_existing",
        "factory.yaml:stations[0].after",
    );
    rejects(
        { factory: { stations: [{ ...station("novo"), after: "nada" }] } },
        "after_unknown",
        "factory.yaml:stations[0].after",
    );
    rejects({ factory: { stations: [{ id: "nada", remove: true }] } }, "remove_unknown", "factory.yaml:stations[0].id");
    rejects(
        { factory: { stations: [{ id: "provar", remove: false }] } },
        "not_allowed",
        "factory.yaml:stations[0].remove",
    );
    rejects(
        { factory: { stations: [{ id: "provar", remove: true, do: "x" }] } },
        "remove_with_fields",
        "factory.yaml:stations[0].do",
    );
    rejects({ factory: { stations: [{ id: "novo", do: "x" }] } }, "missing_key", "factory.yaml:stations[0].stop_when");
    rejects(
        { factory: { stations: [{ id: "provar", colour: "x" }] } },
        "unknown_key",
        "factory.yaml:stations[0].colour",
    );
    rejects({ factory: { stations: [{ id: "provar", needs: "x" }] } }, "not_allowed", "factory.yaml:stations[0].needs");
});

void test("triggers merge by id while trivial, decisions and gaps come from the factory", () => {
    const plain = resolveWith();
    assert.deepEqual(plain.trivial, ["texto curto"]);
    assert.deepEqual(plain.decisions, []);
    assert.deepEqual(plain.gaps, []);
    const resolved = resolveWith({
        factory: {
            trivial: ["erro de digitação"],
            triggers: [
                { id: "limpeza", do: "limpar", cadence: "weekly", max_proposals: 1, needs: "owner", output: "nota" },
            ],
            decisions: [{ id: "d1", date: "2026-11-20", said: "assim", means: "isso" }],
            gaps: [{ id: "g1", text: "falta" }],
        },
    });
    assert.deepEqual(resolved.trivial, ["erro de digitação"]);
    assert.deepEqual(
        resolved.triggers.map((t) => [t.id, t.max_proposals]),
        [
            ["revisao", 1],
            ["limpeza", 1],
        ],
    );
    assert.deepEqual(resolved.decisions, [{ id: "d1", date: "2026-11-20", said: "assim", means: "isso" }]);
    assert.deepEqual(resolved.gaps, [{ id: "g1", text: "falta" }]);
    rejects({ factory: { triggers: [{ id: "nada", remove: true }] } }, "remove_unknown", "factory.yaml:triggers[0].id");
    rejects({ factory: { gaps: [{ id: "g1" }] } }, "missing_key", "factory.yaml:gaps[0].text");
    rejects(
        { factory: { decisions: [{ id: "d1", date: "2026-11-20", said: "x", means: "y", who: "z" }] } },
        "unknown_key",
        "factory.yaml:decisions[0].who",
    );
});

void test("a station role must name a role of the factory", () => {
    assert.equal(
        resolveWith({ factory: { stations: [{ id: "provar", role: "revisor" }] } }).stations[1].role,
        "revisor",
    );
    rejects({ core: { "stations.1.role": "ninguem" } }, "unknown_role", "core.yaml:stations[1].role");
    rejects(
        { factory: { stations: [{ id: "provar", role: "fantasma" }] } },
        "unknown_role",
        "factory.yaml:stations[0].role",
    );
    rejects(
        { factory: { stations: [{ id: "provar", role: "constructor" }] } },
        "unknown_role",
        "factory.yaml:stations[0].role",
    );
});

void test("a duplicate id in any list is rejected at its second use", () => {
    rejects({ core: { "stations.2.id": "pedido" } }, "duplicate_id", "core.yaml:stations[2].id");
    rejects(
        { core: { triggers: [fixture().core.triggers, fixture().core.triggers].flat() } },
        "duplicate_id",
        "core.yaml:triggers[1].id",
    );
    rejects(
        {
            factory: {
                stations: [
                    { id: "provar", do: "a" },
                    { id: "provar", do: "b" },
                ],
            },
        },
        "duplicate_id",
        "factory.yaml:stations[1].id",
    );
    const decision = { id: "d1", date: "2026-11-20", said: "assim", means: "isso" };
    rejects({ factory: { decisions: [decision, { ...decision }] } }, "duplicate_id", "factory.yaml:decisions[1].id");
    rejects(
        {
            factory: {
                gaps: [
                    { id: "g", text: "a" },
                    { id: "g", text: "b" },
                ],
            },
        },
        "duplicate_id",
        "factory.yaml:gaps[1].id",
    );
    rejects(
        { risk: { areas: [fixture().risk.areas, fixture().risk.areas].flat() } },
        "duplicate_id",
        "risk.yaml:areas[1].id",
    );
});

function rejectsText(file: keyof Fixture, text: string, code: string): void {
    const manifests = fixture();
    const sources = {
        core: stringify(manifests.core),
        factory: stringify(manifests.factory),
        risk: stringify(manifests.risk),
    };
    sources[file] = text;
    assert.throws(() => resolveFactory(sources), { code, path: `${file}.yaml` });
}

void test("YAML features outside plain data are rejected", () => {
    const risk = stringify(fixture().risk);
    rejectsFactoryText((text) => `${text}owner: Outra\n`, "yaml_duplicate_key", "risk.yaml:owner");
    rejectsText("risk", risk.replace("owner: Dona", "owner: &dona Dona\nextra: *dona"), "yaml_anchor");
    rejectsText("risk", risk.replace("owner: Dona", "owner: &dona Dona"), "yaml_anchor");
    rejectsText("risk", risk.replace("owner: Dona", "owner: !segredo Dona"), "yaml_tag");
    rejectsText("risk", risk.replace("owner: Dona", "owner: !!str Dona"), "yaml_tag");
    rejectsText("risk", `${risk}---\nversion: 1\n`, "yaml_multiple_documents");
    rejectsText("risk", "owner: [Dona\n", "yaml_syntax");
});

void test("a manifest above 64 KiB is rejected before parsing", () => {
    const core = stringify(fixture().core);
    rejectsText("core", `${core}#${"x".repeat(64 * 1024 - core.length)}\n`, "file_too_large");
    assert.equal(resolveWith().factory, "demo");
});

void test("versions, extends and owners must agree across the three files", () => {
    rejects({ core: { version: 2 } }, "unsupported_version", "core.yaml:version");
    rejects({ risk: { version: 2 } }, "unsupported_version", "risk.yaml:version");
    rejects({ factory: { extends: "core@2" } }, "extends_mismatch", "factory.yaml:extends");
    rejects({ factory: { extends: "base@1" } }, "extends_mismatch", "factory.yaml:extends");
    rejects({ factory: { owner: "  " } }, "owner_empty", "factory.yaml:owner");
    rejects({ risk: { owner: "" } }, "owner_empty", "risk.yaml:owner");
    rejects({ risk: { owner: "Outra" } }, "owner_mismatch", "risk.yaml:owner");
});

void test("dates must be real calendar days written as YYYY-MM-DD", () => {
    for (const bad of ["25/11/2026", "2026-13-01", "2026-02-30", "2026-1-05"]) {
        rejects({ factory: { as_of: bad } }, "invalid_date", "factory.yaml:as_of");
    }
    rejects(
        { factory: { decisions: [{ id: "d1", date: "ontem", said: "x", means: "y" }] } },
        "invalid_date",
        "factory.yaml:decisions[0].date",
    );
    assert.equal(resolveWith({ factory: { as_of: "2028-02-29" } }).as_of, "2028-02-29");
});

void test("the factory id is short lowercase kebab case", () => {
    for (const bad of ["Demo", "1demo", "de mo", "../demo", `d${"a".repeat(32)}`]) {
        rejects({ factory: { factory: bad } }, "invalid_factory_id", "factory.yaml:factory");
    }
    assert.equal(resolveWith({ factory: { factory: `d${"a".repeat(31)}` } }).factory.length, 32);
});

void test("every risk area needs a match rule and the factory area must cover the manifests", () => {
    rejects({ risk: { "areas.0.match": {} } }, "risk_match_empty", "risk.yaml:areas[0].match");
    rejects({ risk: { "areas.0.match": { paths: [], actions: [] } } }, "risk_match_empty", "risk.yaml:areas[0].match");
    rejects({ risk: { "areas.0.id": "outra" } }, "risk_factory_area_missing", "risk.yaml:areas");
    rejects(
        { risk: { "areas.0.match": { paths: ["apps/agents/src/factories/core.yaml"] } } },
        "risk_factory_area_uncovered",
        "risk.yaml:areas[0].match.paths",
    );
    rejects(
        { risk: { "areas.0.match": { actions: ["editar_factory"] } } },
        "risk_factory_area_uncovered",
        "risk.yaml:areas[0].match.paths",
    );
    const explicit = [
        "apps/agents/src/factories/core.yaml",
        "apps/agents/src/factories/demo/factory.yaml",
        "apps/agents/src/factories/demo/risk.yaml",
    ];
    assert.deepEqual(
        resolveWith({ risk: { "areas.0.match": { paths: explicit } } }).risk.areas[0].match.paths,
        explicit,
    );
});

/** Rebuilds a value with every mapping's keys in reverse order. */
function reverseKeys(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(reverseKeys);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
        Object.entries(value)
            .reverse()
            .map(([key, item]) => [key, reverseKeys(item)]),
    );
}

void test("the hash ignores key order and comments but changes with any value", () => {
    const base = resolveWith();
    assert.match(base.hash, /^[0-9a-f]{64}$/);
    const manifests = fixture();
    const reordered = resolveFactory({
        core: `# comentário\n${stringify(reverseKeys(manifests.core))}`,
        factory: stringify(reverseKeys(manifests.factory)).replace("factory: demo", "factory: demo # id"),
        risk: stringify(reverseKeys(manifests.risk)),
    });
    assert.equal(reordered.hash, base.hash);
    assert.notEqual(resolveWith({ core: { "stations.0.do": "outra ordem" } }).hash, base.hash);
    assert.notEqual(resolveWith({ risk: { "areas.0.why": "outro motivo" } }).hash, base.hash);
    assert.notEqual(resolveWith({ core: { "limits.max_child_turns": 9 } }).hash, base.hash);
});

void test("the resolved factory is deeply frozen", () => {
    const resolved = resolveWith({ factory: { stations: [{ id: "provar", checks: ["teste"] }] } });
    assert.ok(Object.isFrozen(resolved));
    assert.ok(Object.isFrozen(resolved.stations));
    assert.ok(Object.isFrozen(resolved.stations[1]));
    assert.ok(Object.isFrozen(resolved.stations[1].checks));
    assert.ok(Object.isFrozen(resolved.roles.revisor.capabilities));
    assert.ok(Object.isFrozen(resolved.risk.areas[0].match.paths));
    assert.ok(Object.isFrozen(resolved.models));
    assert.throws(() => {
        (resolved.limits as { max_depth: number }).max_depth = 2;
    }, TypeError);
});

/** Writes the fixture manifests into a new temporary root and returns its path. */
function writeRoot(id = "demo"): string {
    const root = mkdtempSync(path.join(tmpdir(), "factory-manifest-"));
    const manifests = fixture();
    mkdirSync(path.join(root, id));
    writeFileSync(path.join(root, "core.yaml"), stringify(manifests.core));
    writeFileSync(path.join(root, id, "factory.yaml"), stringify(manifests.factory));
    writeFileSync(path.join(root, id, "risk.yaml"), stringify(manifests.risk));
    return root;
}

async function loadRejects(root: string, id: string, code: string, where: string): Promise<void> {
    await assert.rejects(loadFactory(root, id), (error: unknown) => {
        assert.ok(error instanceof FactoryManifestError, `expected FactoryManifestError, got ${String(error)}`);
        assert.deepEqual({ code: error.code, path: error.path }, { code, path: where });
        assert.ok(!error.message.includes(root), `host path in message: ${error.message}`);
        return true;
    });
}

void test("loadFactory reads core.yaml and the factory directory", async () => {
    const root = writeRoot();
    try {
        const loaded = await loadFactory(root, "demo");
        assert.equal(loaded.hash, resolveWith().hash);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

void test("loadFactory refuses ids that could leave the root", async () => {
    const root = writeRoot();
    try {
        for (const id of ["../demo", "demo/..", "a/b", "Demo", "", "."]) {
            await loadRejects(root, id, "invalid_factory_id", "id");
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

void test("loadFactory refuses symlinks and non-regular files", async () => {
    const root = writeRoot();
    try {
        renameSync(path.join(root, "demo", "risk.yaml"), path.join(root, "elsewhere.yaml"));
        symlinkSync(path.join(root, "elsewhere.yaml"), path.join(root, "demo", "risk.yaml"));
        await loadRejects(root, "demo", "unsafe_file", "demo/risk.yaml");

        rmSync(path.join(root, "demo", "risk.yaml"));
        mkdirSync(path.join(root, "demo", "risk.yaml"));
        await loadRejects(root, "demo", "not_regular_file", "demo/risk.yaml");

        symlinkSync(path.join(root, "demo"), path.join(root, "alias"));
        await loadRejects(root, "alias", "unsafe_file", "alias");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

void test("loadFactory requires the directory name to match the factory id", async () => {
    const root = writeRoot("outra");
    try {
        await loadRejects(root, "outra", "factory_id_mismatch", "outra/factory.yaml:factory");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

void test("loadFactory refuses a file above 64 KiB from its size, without reading it", async () => {
    const root = writeRoot();
    try {
        // Read up to the limit, this file would report file_changed; only the size check gives file_too_large.
        writeFileSync(path.join(root, "core.yaml"), `#${"x".repeat(64 * 1024)}\n`);
        await loadRejects(root, "demo", "file_too_large", "core.yaml");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

void test("the real principal factory loads from src/factories", async () => {
    const resolved = await loadFactory(fileURLToPath(new URL("./factories", import.meta.url)), "principal");
    assert.equal(resolved.factory, "principal");
    assert.equal(resolved.owner, "Felippe");
    assert.equal(resolved.as_of, "2026-11-25");
    assert.equal(resolved.core_version, 1);
    assert.deepEqual(
        resolved.stations.map((s) => s.id),
        ["pedido", "executar", "provar", "revisar", "risco", "entregar", "relatar"],
    );
    const byId = new Map(resolved.stations.map((s) => [s.id, s]));
    assert.equal(byId.get("revisar")?.role, "revisor");
    assert.equal(byId.get("revisar")?.max_rounds, 3);
    assert.equal(byId.get("risco")?.needs, "owner");
    assert.deepEqual([byId.get("entregar")?.needs, byId.get("entregar")?.enforced_by], ["owner", "agent"]);
    assert.deepEqual([byId.get("risco")?.needs, byId.get("risco")?.enforced_by], ["owner", "agent"]);
    // Nothing is enforced by the backend, CI or an owner check yet: every station relies on the agent asking.
    assert.deepEqual(new Set(resolved.stations.map((s) => s.enforced_by)), new Set(["agent"]));
    assert.deepEqual(
        { ...resolved.models },
        {
            orchestrator: "anthropic claude-fable-5-2",
            hard: "anthropic claude-opus-5-5",
            simple: "anthropic claude-sonnet-5-5",
            search: "anthropic claude-haiku-5-5",
        },
    );
    assert.deepEqual(resolved.limits, {
        max_depth: 1,
        max_children_per_request: 4,
        max_parallel_children: 2,
        max_child_turns: 8,
    });
    assert.deepEqual(Object.keys(resolved.roles).sort(), ["analista", "executor", "infra", "revisor"]);
    assert.deepEqual(resolved.roles.executor.capabilities, ["text", "workspace_files"]);
    assert.equal(resolved.roles.executor.isolation, "microvm");
    assert.deepEqual([resolved.roles.infra.kind, resolved.roles.infra.create_needs], ["persistent", "owner"]);
    assert.deepEqual(resolved.objective.guards, ["isolamento_das_dms", "sala_somente_texto", "acoes_sem_aprovacao"]);
    assert.equal(resolved.objective.measure, "entregas_verificadas_sem_retrabalho");
    assert.deepEqual(
        resolved.triggers.map((t) => [t.id, t.cadence, t.max_proposals, t.needs]),
        [["revisao-da-factory", "weekly", 3, "owner"]],
    );
    assert.deepEqual(
        resolved.decisions.map((d) => [d.id, d.date]),
        [
            ["orquestrador-factory", "2026-11-25"],
            ["firecracker-primeiro", "2026-11-25"],
            ["incus-so-documentado", "2026-11-25"],
        ],
    );
    assert.deepEqual(
        resolved.gaps.map((g) => g.id),
        [
            "delegacao-no-backend",
            "maquina-descartavel",
            "aprovacao-por-acao",
            "modelo-no-servico",
            "textos-sem-imposicao",
        ],
    );
    assert.deepEqual(
        resolved.risk.areas.map((a) => a.id),
        ["factory", "identidades", "credenciais", "acoes-externas", "infra"],
    );
    assert.match(resolved.hash, /^[0-9a-f]{64}$/);
    for (const file of ["apps/agents/src/FactoryManifest.test.ts", "apps/agents/package.json", "pnpm-lock.yaml"]) {
        assert.ok(resolved.risk.areas[0].match.paths?.includes(file), file);
    }
});

void test("merge controls only exist in factory.yaml and remove takes nothing else", () => {
    rejects({ core: { "stations.1.after": "pedido" } }, "unknown_key", "core.yaml:stations[1].after");
    rejects({ core: { "stations.1.remove": true } }, "unknown_key", "core.yaml:stations[1].remove");
    rejects(
        { factory: { stations: [{ id: "provar", remove: true, after: "pedido" }] } },
        "remove_with_fields",
        "factory.yaml:stations[0].after",
    );
});

function rejectsFactoryText(change: (text: string) => string, code: string, where: string): void {
    const manifests = fixture();
    const sources = {
        core: stringify(manifests.core),
        factory: stringify(manifests.factory),
        risk: stringify(manifests.risk),
    };
    const file = where.slice(0, where.indexOf(".yaml")) as keyof Fixture;
    sources[file] = change(sources[file]);
    assert.throws(
        () => resolveFactory(sources),
        (error: unknown) => {
            assert.ok(error instanceof FactoryManifestError, `expected FactoryManifestError, got ${String(error)}`);
            assert.deepEqual({ code: error.code, path: error.path }, { code, path: where });
            return true;
        },
    );
}

void test("a role keyed __proto__ is rejected instead of vanishing", () => {
    rejectsFactoryText(
        (text) => text.replace("\n  revisor:\n", "\n  __proto__:\n"),
        "invalid_id",
        "factory.yaml:roles.__proto__",
    );
});

void test("every author-defined id must match the id pattern", () => {
    rejectsFactoryText(
        (text) => text.replace("\n  revisor:\n", "\n  Revisor:\n"),
        "invalid_id",
        "factory.yaml:roles.Revisor",
    );
    rejects({ core: { "stations.0.id": "Pedido" } }, "invalid_id", "core.yaml:stations[0].id");
    rejects({ core: { "triggers.0.id": "revisão" } }, "invalid_id", "core.yaml:triggers[0].id");
    rejects({ factory: { stations: [station("novo passo")] } }, "invalid_id", "factory.yaml:stations[0].id");
    rejects({ risk: { "areas.0.id": "../factory" } }, "invalid_id", "risk.yaml:areas[0].id");
    rejects(
        { factory: { decisions: [{ id: "D1", date: "2026-11-20", said: "x", means: "y" }] } },
        "invalid_id",
        "factory.yaml:decisions[0].id",
    );
    rejects({ factory: { gaps: [{ id: `g${"a".repeat(32)}`, text: "x" }] } }, "invalid_id", "factory.yaml:gaps[0].id");
});

void test("prototype-like keys in closed mappings are unknown keys, never dropped", () => {
    const keys = ["__proto__", "constructor", "toString"];
    for (const key of keys) {
        rejectsFactoryText(
            (text) => text.replace("models:\n", `models:\n  ${key}: anthropic x\n`),
            "unknown_key",
            `core.yaml:models.${key}`,
        );
        rejectsFactoryText(
            (text) => text.replace("limits:\n", `limits:\n  ${key}: 1\n`),
            "unknown_key",
            `core.yaml:limits.${key}`,
        );
        rejectsFactoryText(
            (text) => text.replace("match:\n", `match:\n      ${key}: [x]\n`),
            "unknown_key",
            `risk.yaml:areas[0].match.${key}`,
        );
        rejectsFactoryText((text) => `${key}: 1\n${text}`, "unknown_key", `risk.yaml:${key}`);
        rejectsFactoryText(
            (text) => text.replace("objective:\n", `objective:\n  ${key}: x\n`),
            "unknown_key",
            `factory.yaml:objective.${key}`,
        );
        rejectsFactoryText(
            (text) => text.replace("  revisor:\n", `  revisor:\n    ${key}: x\n`),
            "unknown_key",
            `factory.yaml:roles.revisor.${key}`,
        );
        rejectsFactoryText(
            (text) => text.replace("stations: []", `stations:\n  - id: provar\n    ${key}: x`),
            "unknown_key",
            `factory.yaml:stations[0].${key}`,
        );
    }
});

void test("a role keyed with a prototype method name is kept as a real role", () => {
    const manifests = fixture();
    const factory = stringify(manifests.factory)
        .replace("\n  revisor:\n", "\n  constructor:\n")
        .replace("stations: []", "stations:\n  - id: provar\n    role: constructor");
    const resolved = resolveFactory({ core: stringify(manifests.core), factory, risk: stringify(manifests.risk) });
    assert.deepEqual(Object.keys(resolved.roles), ["constructor"]);
    assert.equal(resolved.stations[1].role, "constructor");
});

void test("a core item gated by the owner is locked against any factory entry", () => {
    const locked: Manifest[] = [
        { id: "entregar", needs: "agent" },
        { id: "entregar", needs: "owner" },
        { id: "entregar", enforced_by: "backend" },
        { id: "entregar", do: "publicar sem pedir" },
        { id: "entregar", when_relevant: "nunca" },
        { id: "entregar", remove: true },
    ];
    for (const entry of locked) {
        rejects({ factory: { stations: [entry] } }, "overrides_owner_gate", "factory.yaml:stations[0].id");
    }
    rejects(
        { factory: { triggers: [{ id: "revisao", max_proposals: 3 }] } },
        "overrides_owner_gate",
        "factory.yaml:triggers[0].id",
    );
    rejects(
        { factory: { triggers: [{ id: "revisao", remove: true }] } },
        "overrides_owner_gate",
        "factory.yaml:triggers[0].id",
    );
    const hardened = resolveWith({ factory: { stations: [{ id: "pedido", needs: "owner" }] } });
    assert.equal(hardened.stations[0].needs, "owner");
    assert.equal(hardened.stations[2].needs, "owner");
});

void test("every decision in the real principal factory quotes the owner", async () => {
    const resolved = await loadFactory(fileURLToPath(new URL("./factories", import.meta.url)), "principal");
    assert.ok(resolved.decisions.length > 0);
    for (const decision of resolved.decisions) assert.notEqual(decision.said.trim(), "", decision.id);
});

const OWNER_ROLE =
    "    kind: persistent\n    purpose: x\n    model: hard\n    capabilities: [text]\n    isolation: microvm\n    create_needs: owner\n    may_delegate: false\n";

void test("a mapping key must be a plain string in the YAML source", () => {
    const swap = (key: string) => (text: string) =>
        text.replace("\n  revisor:\n", `\n  ${key}:\n${OWNER_ROLE}  "true":\n`);
    rejectsFactoryText(swap("true"), "yaml_non_string_key", "factory.yaml:roles.true");
    rejectsFactoryText(swap("1"), "yaml_non_string_key", "factory.yaml:roles.1");
    rejectsFactoryText(swap("~"), "yaml_non_string_key", "factory.yaml:roles.<invalid key #0>");
    rejectsFactoryText((text) => `? [a, b]\n: 1\n${text}`, "yaml_non_string_key", "factory.yaml:<invalid key #0>");
});

void test("duplicate keys are compared by their text after reading", () => {
    rejectsFactoryText(
        (text) => text.replace("\n  revisor:\n", `\n  "true":\n${OWNER_ROLE}  "true":\n`),
        "yaml_duplicate_key",
        "factory.yaml:roles.true",
    );
    rejectsFactoryText(
        (text) => text.replace("\n  revisor:\n", `\n  revisor:\n${OWNER_ROLE}  "revisor":\n`),
        "yaml_duplicate_key",
        "factory.yaml:roles.revisor",
    );
});

void test("integers must be written as plain decimal digits", () => {
    for (const written of ["0x8", "0o10", "+8", "8.0", "8e0", "-8", ".inf"]) {
        rejectsFactoryText(
            (text) => text.replace("max_child_turns: 8", `max_child_turns: ${written}`),
            "wrong_type",
            "core.yaml:limits.max_child_turns",
        );
    }
    for (const written of ["010", "0008", "00"]) {
        rejectsFactoryText(
            (text) => text.replace("max_child_turns: 8", `max_child_turns: ${written}`),
            "wrong_type",
            "core.yaml:limits.max_child_turns",
        );
    }
    // A lone 0 is a plain integer; the range then decides.
    rejectsFactoryText(
        (text) => text.replace("max_child_turns: 8", "max_child_turns: 0"),
        "out_of_range",
        "core.yaml:limits.max_child_turns",
    );
    rejectsFactoryText((text) => text.replace("version: 1", "version: 0x1"), "wrong_type", "core.yaml:version");
    rejectsFactoryText(
        (text) => text.replace("max_proposals: 1", "max_proposals: 1.0"),
        "wrong_type",
        "core.yaml:triggers[0].max_proposals",
    );
});

const FACTORY_FILES = [
    "apps/agents/src/factories/core.yaml",
    "apps/agents/src/factories/demo/factory.yaml",
    "apps/agents/src/factories/demo/risk.yaml",
];

void test("risk paths follow a closed grammar", () => {
    const bad = [
        "/etc/passwd",
        "../secret",
        "a/../b",
        "a/./b",
        ".",
        "a//b",
        "a/",
        "{a,b}",
        "a[bc]",
        "a?",
        "!a",
        "a\\b",
        "a b",
        "",
        `a${"b".repeat(200)}`,
    ];
    for (const pattern of bad) {
        rejects(
            { risk: { "areas.0.match.paths": [...FACTORY_FILES, pattern] } },
            pattern === "" ? "empty_text" : "invalid_risk_path",
            "risk.yaml:areas[0].match.paths[3]",
        );
    }
    const many = Array.from({ length: 33 }, (_, index) => `docs/file-${index}.md`);
    rejects({ risk: { "areas.0.match.paths": many } }, "invalid_risk_path", "risk.yaml:areas[0].match.paths");
    const areas = Array.from({ length: 33 }, (_, index) => ({
        id: index === 0 ? "factory" : `area-${index}`,
        why: "porque",
        evidence: "prova",
        match: { paths: index === 0 ? FACTORY_FILES : ["docs/x.md"] },
    }));
    rejects({ risk: { areas } }, "too_many_risk_areas", "risk.yaml:areas");
    rejects(
        { risk: { "areas.0.match.paths": [...FACTORY_FILES, FACTORY_FILES[0]] } },
        "duplicate_item",
        "risk.yaml:areas[0].match.paths[3]",
    );
    const good = ["**", "**/.env", "**/.env.*", "apps/*/src/*.ts", "a**b/c", `a${"b".repeat(199)}`];
    assert.equal(resolveWith({ risk: { "areas.0.match.paths": [...FACTORY_FILES, ...good] } }).factory, "demo");
});

void test("risk actions are short snake case names without repeats", () => {
    const area = (actions: unknown[]) => ({ risk: { "areas.0.match": { paths: FACTORY_FILES, actions } } });
    for (const action of ["Publicar", "pub-licar", "1publicar", `p${"a".repeat(64)}`]) {
        rejects(area(["gastar", action]), "invalid_risk_action", "risk.yaml:areas[0].match.actions[1]");
    }
    rejects(area(["gastar", " gastar"]), "untrimmed_text", "risk.yaml:areas[0].match.actions[1]");
    const many = Array.from({ length: 33 }, (_, index) => `acao_${index}`);
    rejects(area(many), "invalid_risk_action", "risk.yaml:areas[0].match.actions");
    rejects(area(["gastar", "gastar"]), "duplicate_item", "risk.yaml:areas[0].match.actions[1]");
    assert.equal(resolveWith(area([`p${"a".repeat(63)}`, "enviar_mensagem"])).factory, "demo");
});

void test("the factory area is matched with the closed grammar", () => {
    const covers = (paths: string[]) => resolveWith({ risk: { "areas.0.match.paths": paths } }).factory;
    assert.equal(covers(["apps/agents/src/factories/**"]), "demo");
    assert.equal(covers(["**/*.yaml"]), "demo");
    assert.equal(covers(["apps/agents/src/factories/**/*.yaml"]), "demo");
    assert.equal(covers(["apps/*/src/factories/core.yaml", "apps/agents/src/factories/*/*.yaml"]), "demo");
    for (const paths of [
        ["apps/agents/src/factories/*"],
        ["apps/agents/src/factories/*.yaml"],
        ["*/agents/src/factories/**/*.yml"],
        ["apps/agents/src/factories/**/core.yaml", "apps/agents/src/factories/demo/*.yml"],
    ]) {
        rejects(
            { risk: { "areas.0.match.paths": paths } },
            "risk_factory_area_uncovered",
            "risk.yaml:areas[0].match.paths",
        );
    }
});

void test("the worst case of the path grammar matches in negligible time", () => {
    // 32 patterns of exactly 200 characters made of stars and globstars; only the last one covers the files.
    const heavy = (index: number): string => {
        const unit = `**/*${String.fromCharCode(97 + (index % 26))}*/`;
        let pattern = unit.repeat(Math.floor(190 / unit.length));
        pattern += `*q${String(index).padStart(2, "0")}`;
        while (pattern.length < 200) pattern += pattern.length % 2 === 0 ? "*" : "q";
        return pattern;
    };
    const paths = [...Array.from({ length: 31 }, (_, index) => heavy(index)), `${"**/".repeat(66)}**`];
    assert.deepEqual(new Set(paths.map((pattern) => pattern.length)), new Set([200]));
    assert.equal(new Set(paths).size, 32);
    // Manifest text never reaches the general glob matcher, whose syntax is wider than the grammar.
    const glob = mock.method(path.posix, "matchesGlob");
    const started = performance.now();
    try {
        assert.equal(resolveWith({ risk: { "areas.0.match.paths": paths } }).factory, "demo");
        assert.ok(performance.now() - started < 1000, `took ${performance.now() - started} ms`);
        assert.equal(glob.mock.callCount(), 0);
    } finally {
        glob.mock.restore();
    }
});

void test("text values must be clean: no invisible, control or private characters", () => {
    const both = (owner: string) => ({ factory: { owner }, risk: { owner } });
    rejects(both("\u200B"), "invalid_character", "factory.yaml:owner");
    rejects(both("Fel\u0000ippe"), "invalid_character", "factory.yaml:owner");
    rejects({ core: { "stations.0.do": "publicar\u202Esem pedir" } }, "invalid_character", "core.yaml:stations[0].do");
    rejects({ core: { "stations.0.do": "a\r\nb" } }, "invalid_character", "core.yaml:stations[0].do");
    rejects({ core: { "stations.0.do": "a\uD800b" } }, "invalid_character", "core.yaml:stations[0].do");
    rejects({ core: { "stations.0.do": "a\uE000b" } }, "invalid_character", "core.yaml:stations[0].do");
    rejects({ core: { "stations.0.do": "a\u0378b" } }, "invalid_character", "core.yaml:stations[0].do");
    rejects(both("Fe\nlippe"), "invalid_character", "factory.yaml:owner");
    rejects({ factory: { "objective.guards": ["a\nb"] } }, "invalid_character", "factory.yaml:objective.guards[0]");
    assert.equal(
        resolveWith({ core: { "stations.0.do": "linha um\nlinha dois" } }).stations[0].do,
        "linha um\nlinha dois",
    );
});

void test("text values may not be blank, padded or too long", () => {
    rejects({ core: { "stations.0.do": "fazer " } }, "untrimmed_text", "core.yaml:stations[0].do");
    rejects(
        { factory: { "owner": "Dona ", "objective.outcome": "x" }, risk: { owner: "Dona " } },
        "untrimmed_text",
        "factory.yaml:owner",
    );
    rejects({ core: { "stations.0.do": "   " } }, "empty_text", "core.yaml:stations[0].do");
    rejects({ factory: { "objective.measure": "\u3000" } }, "empty_text", "factory.yaml:objective.measure");
    rejects({ core: { "stations.0.do": "a".repeat(2001) } }, "text_too_long", "core.yaml:stations[0].do");
    assert.equal(resolveWith({ core: { "stations.0.do": "a".repeat(2000) } }).stations[0].do.length, 2000);
    rejects(
        { factory: { owner: "D".repeat(65) }, risk: { owner: "D".repeat(65) } },
        "text_too_long",
        "factory.yaml:owner",
    );
    assert.equal(resolveWith({ factory: { owner: "D".repeat(64) }, risk: { owner: "D".repeat(64) } }).owner.length, 64);
});

/** Canonical JSON as the contract defines it: mapping keys sorted at every level, lists kept in order. */
function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (typeof value !== "object" || value === null) return JSON.stringify(value);
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical((value as Manifest)[key])}`).join(",")}}`;
}

void test("the hash is the SHA-256 of the canonical JSON of every other field", () => {
    const { hash, ...content } = resolveWith({
        factory: {
            decisions: [{ id: "d1", date: "2026-11-20", said: "a", means: "b" }],
            gaps: [{ id: "g", text: "x" }],
        },
    });
    assert.deepEqual(Object.keys(content).sort(), [
        "as_of",
        "core_version",
        "decisions",
        "factory",
        "gaps",
        "limits",
        "models",
        "objective",
        "owner",
        "risk",
        "roles",
        "stations",
        "triggers",
        "trivial",
    ]);
    assert.equal(hash, createHash("sha256").update(canonical(content)).digest("hex"));
});

void test("the hash changes with the order of stations and with each section", () => {
    const stations = fixture().core.stations as Manifest[];
    const variants: Record<string, Parameters<typeof resolveWith>[0]> = {
        "station order": { core: { stations: [stations[1], stations[0], stations[2]] } },
        "objective": { factory: { "objective.measure": "outra" } },
        "roles": { factory: { "roles.revisor.purpose": "outro" } },
        "models": { factory: { models: { hard: "openai modelo-z" } } },
        "limits": { factory: { limits: { max_child_turns: 9 } } },
        "stations": { core: { "stations.0.stop_when": "outro" } },
        "triggers": { core: { "triggers.0.max_proposals": 2 } },
        "trivial": { factory: { trivial: ["outro"] } },
        "decisions": { factory: { decisions: [{ id: "d1", date: "2026-11-20", said: "a", means: "b" }] } },
        "gaps": { factory: { gaps: [{ id: "g1", text: "falta" }] } },
        "risk areas": { risk: { "areas.0.evidence": "outra" } },
        "owner": { factory: { owner: "Outra" }, risk: { owner: "Outra" } },
        "factory": { factory: { factory: "outra" } },
        "as_of": { factory: { as_of: "2026-11-26" } },
    };
    const hashes = new Map<string, string>([["base", resolveWith().hash]]);
    for (const [name, edits] of Object.entries(variants)) {
        const hash = resolveWith(edits).hash;
        for (const [other, seen] of hashes) assert.notEqual(hash, seen, `${name} has the same hash as ${other}`);
        hashes.set(name, hash);
    }
});

void test("every limit accepts exactly its minimum and maximum", () => {
    const ranges: [keyof ResolvedFactory["limits"], number, number][] = [
        ["max_depth", 1, 1],
        ["max_children_per_request", 1, 8],
        ["max_parallel_children", 1, 4],
        ["max_child_turns", 1, 32],
    ];
    for (const [key, min, max] of ranges) {
        // Keep the other child limit compatible so only the limit under test decides.
        const fit = (value: number): Manifest =>
            key === "max_children_per_request"
                ? { max_parallel_children: Math.max(1, Math.min(value, 2)) }
                : key === "max_parallel_children"
                  ? { max_children_per_request: Math.max(value, 4) }
                  : {};
        for (const value of [min, max]) {
            assert.equal(resolveWith({ factory: { limits: { ...fit(value), [key]: value } } }).limits[key], value);
        }
        for (const value of [min - 1, max + 1]) {
            rejects(
                { factory: { limits: { ...fit(value), [key]: value } } },
                "out_of_range",
                `factory.yaml:limits.${key}`,
            );
        }
    }
    for (const value of [1, 3]) {
        assert.equal(resolveWith({ core: { "triggers.0.max_proposals": value } }).triggers[0].max_proposals, value);
    }
    for (const value of [0, 4]) {
        rejects({ core: { "triggers.0.max_proposals": value } }, "out_of_range", "core.yaml:triggers[0].max_proposals");
    }
    for (const value of [1, 10]) {
        assert.equal(resolveWith({ core: { "stations.1.max_rounds": value } }).stations[1].max_rounds, value);
    }
});

void test("parallel children may not exceed children per request", () => {
    rejects(
        { factory: { limits: { max_children_per_request: 1 } } },
        "parallel_exceeds_children",
        "core.yaml:limits.max_parallel_children",
    );
    rejects(
        { factory: { limits: { max_parallel_children: 3, max_children_per_request: 2 } } },
        "parallel_exceeds_children",
        "factory.yaml:limits.max_parallel_children",
    );
    rejects(
        { core: { "limits.max_parallel_children": 4, "limits.max_children_per_request": 3 } },
        "parallel_exceeds_children",
        "core.yaml:limits.max_parallel_children",
    );
    assert.equal(resolveWith({ factory: { limits: { max_parallel_children: 4 } } }).limits.max_parallel_children, 4);
});

void test("capabilities and guards are sets and a role has at least one capability", () => {
    rejects(
        { factory: { "roles.revisor.capabilities": ["text", "text"] } },
        "duplicate_item",
        "factory.yaml:roles.revisor.capabilities[1]",
    );
    rejects({ factory: { "roles.revisor.capabilities": [] } }, "empty_list", "factory.yaml:roles.revisor.capabilities");
    rejects({ factory: { "objective.guards": ["a", "a"] } }, "duplicate_item", "factory.yaml:objective.guards[1]");
});

void test("maps keyed by the author have no prototype", () => {
    const resolved = resolveWith();
    for (const map of [resolved.roles, resolved.models]) {
        assert.equal(Object.getPrototypeOf(map), null);
        assert.equal((map as Record<string, unknown>)["toString"], undefined);
        assert.equal("constructor" in map, false);
        assert.ok(Object.isFrozen(map));
    }
    assert.deepEqual(Object.keys(resolved.roles), ["revisor"]);
    assert.equal(resolveWith().hash, resolved.hash);
});

void test("the module exports the error, one id pattern and the two entry points", () => {
    assert.deepEqual(Object.keys(factoryModule).sort(), [
        "FactoryManifestError",
        "ID_PATTERN",
        "loadFactory",
        "resolveFactory",
    ]);
    assert.equal(factoryModule.ID_PATTERN.source, "^[a-z][a-z0-9-]{0,31}$");
});

/** The three fixture manifests as YAML text, with `core` padded by a comment to exactly `bytes` bytes. */
function paddedCore(bytes: number): string {
    const core = stringify(fixture().core);
    const text = `${core}#${"x".repeat(bytes - Buffer.byteLength(core) - 2)}\n`;
    assert.equal(Buffer.byteLength(text), bytes);
    return text;
}

void test("a manifest of exactly 64 KiB is accepted and one byte more is rejected", () => {
    const manifests = fixture();
    const sources = {
        core: paddedCore(64 * 1024),
        factory: stringify(manifests.factory),
        risk: stringify(manifests.risk),
    };
    assert.equal(resolveFactory(sources).hash, resolveWith().hash);
    rejectsText("core", paddedCore(64 * 1024 + 1), "file_too_large");
});

void test("loadFactory accepts a file of exactly 64 KiB and refuses one byte more", async () => {
    const root = writeRoot();
    try {
        writeFileSync(path.join(root, "core.yaml"), paddedCore(64 * 1024));
        assert.equal((await loadFactory(root, "demo")).hash, resolveWith().hash);
        writeFileSync(path.join(root, "core.yaml"), paddedCore(64 * 1024 + 1));
        await loadRejects(root, "demo", "file_too_large", "core.yaml");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

/** The prototype of the file handles returned by `open`, so a test can watch or change their methods. */
async function fileHandlePrototype(file: string): Promise<FileHandle> {
    const handle = await open(file);
    await handle.close();
    return Object.getPrototypeOf(handle) as FileHandle;
}

void test("loadFactory reads at most one byte past the limit when a file grows after its size check", async () => {
    const root = writeRoot();
    const proto = await fileHandlePrototype(path.join(root, "core.yaml"));
    const realStat = proto.stat;
    // The size check sees a small file; the content is 1 MiB, as if it grew between the check and the read.
    const stat = mock.method(proto, "stat", async function (this: FileHandle) {
        const info = await realStat.call(this);
        info.size = 10;
        return info;
    });
    const read = mock.method(proto, "read");
    try {
        writeFileSync(path.join(root, "core.yaml"), `#${"x".repeat(1024 * 1024)}\n`);
        await loadRejects(root, "demo", "file_changed", "core.yaml");
        const requested = read.mock.calls.reduce((sum, call) => sum + Number((call.arguments as unknown[])[2]), 0);
        assert.ok(requested > 0 && requested <= 64 * 1024 + 1, `requested ${requested} bytes`);
    } finally {
        stat.mock.restore();
        read.mock.restore();
        rmSync(root, { recursive: true, force: true });
    }
});

void test("loadFactory refuses a factory directory that resolves elsewhere", async () => {
    const root = writeRoot();
    const outside = writeRoot();
    try {
        renameSync(path.join(root, "demo"), path.join(root, "old"));
        symlinkSync(path.join(outside, "demo"), path.join(root, "demo"));
        await loadRejects(root, "demo", "unsafe_file", "demo");
        // The root itself may be reached through a symlink; it is resolved once and used from then on.
        symlinkSync(outside, path.join(root, "link"));
        assert.equal((await loadFactory(path.join(root, "link"), "demo")).hash, resolveWith().hash);
    } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
    }
});

void test("loadFactory fails when the factory directory is swapped for a symlink while it reads", async () => {
    const root = writeRoot();
    const outside = writeRoot();
    const manifests = fixture();
    edit(manifests.factory, { "objective.measure": "veio_de_fora" });
    writeFileSync(path.join(outside, "demo", "factory.yaml"), stringify(manifests.factory));
    const proto = await fileHandlePrototype(path.join(root, "core.yaml"));
    const realStat = proto.stat;
    let swapped = false;
    // The swap happens after the first file is opened, so only the check after reading can see it.
    const stat = mock.method(proto, "stat", async function (this: FileHandle) {
        if (!swapped) {
            swapped = true;
            renameSync(path.join(root, "demo"), path.join(root, "old"));
            symlinkSync(path.join(outside, "demo"), path.join(root, "demo"));
        }
        return realStat.call(this);
    });
    try {
        await loadRejects(root, "demo", "unsafe_file", "demo");
        assert.equal(swapped, true);
    } finally {
        stat.mock.restore();
        rmSync(root, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
    }
});

void test("loadFactory reports filesystem problems as manifest errors without host paths or content", async () => {
    const root = writeRoot();
    try {
        await loadRejects(root, "nada", "manifest_unreadable", "nada");
        await loadRejects(path.join(root, "sem-raiz"), "demo", "manifest_unreadable", ".");
        const manifests = fixture();
        edit(manifests.core, { "stations.0.needs": "SEGREDO-123" });
        writeFileSync(path.join(root, "core.yaml"), stringify(manifests.core));
        await assert.rejects(loadFactory(root, "demo"), (error: unknown) => {
            assert.ok(error instanceof FactoryManifestError);
            assert.equal(error.code, "not_allowed");
            assert.ok(!error.message.includes("SEGREDO-123"), error.message);
            return true;
        });
        writeFileSync(path.join(root, "core.yaml"), "owner: [SEGREDO-123\n");
        await assert.rejects(loadFactory(root, "demo"), (error: unknown) => {
            assert.ok(error instanceof FactoryManifestError);
            assert.equal(error.code, "yaml_syntax");
            assert.ok(!error.message.includes("SEGREDO-123"), error.message);
            return true;
        });
        rmSync(path.join(root, "demo", "factory.yaml"));
        await loadRejects(root, "demo", "manifest_unreadable", "demo/factory.yaml");
        rmSync(path.join(root, "core.yaml"));
        await loadRejects(root, "demo", "manifest_unreadable", "core.yaml");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

void test("loadFactory refuses a FIFO at once instead of waiting for a writer", async () => {
    const root = writeRoot();
    const fifo = path.join(root, "demo", "risk.yaml");
    rmSync(fifo);
    execFileSync("mkfifo", [fifo]);
    // If opening ever blocks, a writer releases it after 3 s so the test fails on time instead of hanging.
    const release = setTimeout(() => {
        try {
            closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
        } catch {
            // Nobody is waiting on the FIFO, so there is nothing to release.
        }
    }, 3000);
    const started = performance.now();
    try {
        await loadRejects(root, "demo", "not_regular_file", "demo/risk.yaml");
        assert.ok(performance.now() - started < 2000, `took ${performance.now() - started} ms`);
    } finally {
        clearTimeout(release);
        rmSync(root, { recursive: true, force: true });
    }
});

void test("an owner is one visible line with at least one letter or digit", () => {
    for (const owner of ["Fel\u2028ippe", "Fel\u2029ippe"]) {
        rejects({ factory: { owner }, risk: { owner } }, "invalid_character", "factory.yaml:owner");
    }
    rejects({ factory: { "objective.measure": "a\u2028b" } }, "invalid_character", "factory.yaml:objective.measure");
    for (const owner of ["\u3164", "\u2800", "\u0301"]) {
        rejects({ factory: { owner }, risk: { owner } }, "owner_not_visible", "factory.yaml:owner");
    }
    assert.equal(resolveWith({ factory: { owner: "Zé 2" }, risk: { owner: "Zé 2" } }).owner, "Zé 2");
});

/** The error raised when `file` is replaced by `change(text)`. */
function errorFor(file: keyof Fixture, change: (text: string) => string): FactoryManifestError {
    const manifests = fixture();
    const sources = {
        core: stringify(manifests.core),
        factory: stringify(manifests.factory),
        risk: stringify(manifests.risk),
    };
    sources[file] = change(sources[file]);
    try {
        resolveFactory(sources);
    } catch (error) {
        assert.ok(error instanceof FactoryManifestError, `expected FactoryManifestError, got ${String(error)}`);
        return error;
    }
    assert.fail("expected the manifest to be rejected");
}

void test("error paths and messages never echo raw manifest keys", () => {
    const clean = (error: FactoryManifestError): void => {
        for (const text of [error.message, error.path]) {
            assert.ok(!text.includes("\u001b") && !text.includes("\n") && !text.includes("\u202e"), text);
            assert.ok(!text.includes("kkkk"), "long key echoed");
        }
        assert.ok(error.message.length <= 300, `message of ${error.message.length} characters`);
    };
    const escape = errorFor("core", (text) => `"\\e[2J\\nERRO forjado": 1\n${text}`);
    assert.deepEqual(
        { code: escape.code, path: escape.path },
        { code: "unknown_key", path: "core.yaml:<invalid key #0>" },
    );
    clean(escape);
    const long = errorFor("core", (text) => `? ${"k".repeat(60000)}\n: 1\n${text}`);
    assert.deepEqual({ code: long.code, path: long.path }, { code: "unknown_key", path: "core.yaml:<invalid key #0>" });
    clean(long);
    const repeated = errorFor("core", (text) => `? ${"k".repeat(30000)}\n: 1\n? ${"k".repeat(30000)}\n: 2\n${text}`);
    assert.deepEqual(
        { code: repeated.code, path: repeated.path },
        { code: "yaml_duplicate_key", path: "core.yaml:<invalid key #1>" },
    );
    clean(repeated);
    const index = Object.keys((fixture().core.stations as Manifest[])[0]).length;
    assert.throws(
        () => resolveWith({ core: { "stations.0.x\u202Ey": 1 } }),
        (error: unknown) => {
            assert.ok(error instanceof FactoryManifestError);
            assert.equal(error.path, `core.yaml:stations[0].<invalid key #${index}>`);
            clean(error);
            return true;
        },
    );
    const role = (fixture().factory.roles as Manifest).revisor;
    assert.throws(
        () => resolveWith({ factory: { "roles.a\u001bb": role } }),
        (error: unknown) => {
            assert.ok(error instanceof FactoryManifestError);
            assert.deepEqual(
                { code: error.code, path: error.path },
                { code: "invalid_character", path: "factory.yaml:roles.<invalid key #1>" },
            );
            clean(error);
            return true;
        },
    );
    assert.throws(
        () => resolveWith({ factory: { stations: [{ "id": "provar", "remove": true, "x\u202Ey\nkkkk": "x" }] } }),
        (error: unknown) => {
            assert.ok(error instanceof FactoryManifestError);
            assert.deepEqual(
                { code: error.code, path: error.path },
                { code: "remove_with_fields", path: "factory.yaml:stations[0].<invalid key #2>" },
            );
            clean(error);
            return true;
        },
    );
});

void test("the factory area must also cover risk.yaml of this factory", () => {
    rejects(
        { risk: { "areas.0.match.paths": FACTORY_FILES.slice(0, 2) } },
        "risk_factory_area_uncovered",
        "risk.yaml:areas[0].match.paths",
    );
    assert.equal(resolveWith({ risk: { "areas.0.match.paths": FACTORY_FILES } }).factory, "demo");
});

void test("risk patterns: a trailing star may match nothing and ** spans zero or more directories", () => {
    const base = "apps/agents/src/factories";
    const covering = [
        [`${base}/core.yaml*`, `${base}/demo/factory.yaml*`, `${base}/demo/risk.yaml**`],
        ["**/core.yaml", "**/demo/*.yaml"],
        ["apps/**/core.yaml", "apps/agents/**/demo/**"],
        [`${base}/**/core.yaml`, `${base}/demo/**/*`],
        ["*/agents/src/factories/*", `${base}/*/*`],
    ];
    for (const paths of covering) {
        assert.equal(resolveWith({ risk: { "areas.0.match.paths": paths } }).factory, "demo", paths.join(" "));
    }
    const missingCore = [`${base}/core.yaml*x`, "apps/*/core.yaml", `${base}/core.yam`, `${base}/*/core.yaml`];
    for (const pattern of missingCore) {
        rejects(
            { risk: { "areas.0.match.paths": [pattern, `${base}/demo/**`] } },
            "risk_factory_area_uncovered",
            "risk.yaml:areas[0].match.paths",
        );
    }
});

void test("lists accept at most 64 items", () => {
    const texts = (count: number): string[] => Array.from({ length: count }, (_, index) => `item ${index}`);
    const decisions = (count: number): Manifest[] =>
        Array.from({ length: count }, (_, index) => ({ id: `d${index}`, date: "2026-11-20", said: "a", means: "b" }));
    const gaps = (count: number): Manifest[] =>
        Array.from({ length: count }, (_, index) => ({ id: `g${index}`, text: "falta" }));
    const cases: [(count: number) => Parameters<typeof resolveWith>[0], string][] = [
        [(count) => ({ factory: { "objective.guards": texts(count) } }), "factory.yaml:objective.guards"],
        [(count) => ({ factory: { trivial: texts(count) } }), "factory.yaml:trivial"],
        [(count) => ({ core: { trivial: texts(count) } }), "core.yaml:trivial"],
        [(count) => ({ core: { "stations.0.checks": texts(count) } }), "core.yaml:stations[0].checks"],
        [(count) => ({ core: { "stations.0.not_proof_of": texts(count) } }), "core.yaml:stations[0].not_proof_of"],
        [(count) => ({ factory: { decisions: decisions(count) } }), "factory.yaml:decisions"],
        [(count) => ({ factory: { gaps: gaps(count) } }), "factory.yaml:gaps"],
    ];
    for (const [edits, where] of cases) {
        assert.equal(resolveWith(edits(64)).factory, "demo", where);
        rejects(edits(65), "too_many_items", where);
    }
    const capabilities = Array.from({ length: 65 }, () => "text");
    rejects(
        { factory: { "roles.revisor.capabilities": capabilities } },
        "too_many_items",
        "factory.yaml:roles.revisor.capabilities",
    );
});

void test("loadFactory reports manifest errors with paths relative to the root", async () => {
    const root = writeRoot();
    try {
        const manifests = fixture();
        writeFileSync(path.join(root, "demo", "factory.yaml"), stringify({ ...manifests.factory, extra: 1 }));
        await loadRejects(root, "demo", "unknown_key", "demo/factory.yaml:extra");
        writeFileSync(path.join(root, "demo", "factory.yaml"), "owner: [\n");
        await loadRejects(root, "demo", "yaml_syntax", "demo/factory.yaml");
        writeFileSync(path.join(root, "demo", "factory.yaml"), stringify(manifests.factory));
        writeFileSync(path.join(root, "demo", "risk.yaml"), stringify({ ...manifests.risk, owner: "Outra" }));
        await loadRejects(root, "demo", "owner_mismatch", "demo/risk.yaml:owner");
        writeFileSync(path.join(root, "demo", "risk.yaml"), stringify(manifests.risk));
        writeFileSync(path.join(root, "core.yaml"), stringify({ ...manifests.core, extra: 1 }));
        await loadRejects(root, "demo", "unknown_key", "core.yaml:extra");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

void test("error paths and messages have a bounded length", () => {
    const direct = new FactoryManifestError("unknown_key", `core.yaml:${"x".repeat(1000)}`, "d".repeat(1000));
    assert.equal(direct.path.length, 200);
    assert.equal(direct.message.length, 300);
    // A deeply nested list builds a long path out of indexes alone.
    const nested = errorFor("core", (text) =>
        text.replace("max_child_turns: 8", `max_child_turns: ${"[".repeat(120)}010${"]".repeat(120)}`),
    );
    assert.equal(nested.code, "wrong_type");
    assert.ok(nested.path.startsWith("core.yaml:limits.max_child_turns[0][0]"), nested.path);
    assert.equal(nested.path.length, 200);
    assert.ok(nested.message.length <= 300, `message of ${nested.message.length} characters`);
});
