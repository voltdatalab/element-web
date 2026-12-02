/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/**
 * Lab-only probe of the DM memory over the real service path: `PiConversation` with the installation's Anthropic
 * provider in proxy mode (`PI_ANTHROPIC_AUTH=proxy`), streaming, against the lab proxy and a real subscription login.
 * It spends subscription tokens, so it refuses to run without `MEMORY_PROBE=1`, and it is never part of the test
 * suite. The report holds case names, models, HTTP status, stream ends, booleans and token counts: never prompts,
 * answers, notes or keys.
 *
 *     MEMORY_PROBE=1 PI_PROVIDER=anthropic PI_ANTHROPIC_AUTH=proxy ANTHROPIC_PROXY_URL=http://anthropic-proxy:8788 \
 *     ANTHROPIC_PROXY_KEY=... node apps/agents/src/memoryProbe.ts <report.json> [model ...]
 */

import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdtempSync, openSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FirecrackerMachine } from "./FirecrackerMachine.ts";
import { DmMemory, forgetReply } from "./memory.ts";
import { PiConversation } from "./pi.ts";
import { AgentStore, type Agent } from "./store.ts";

export const probeModels = ["claude-opus-5-5", "claude-sonnet-5-5"] as const;

/** One provider request, as the service sent it and as the stream ended. No content. */
export interface ProbeRequest {
    case: string;
    model: string;
    status: number;
    messageStop: boolean;
    stopReason: string | null;
    streamError: boolean;
    extraUsage: boolean;
    toolUses: number;
    namesRestored: boolean;
    cacheRead: number;
    cacheCreation: number;
    ok: boolean;
}

/** One case's own checks, beyond its requests being accepted. Booleans and numbers only. */
export interface ProbeCase {
    case: string;
    model: string;
    ok: boolean;
    detail: Record<string, boolean | number>;
}

export interface ProbeReport {
    ok: boolean;
    requests: ProbeRequest[];
    cases: ProbeCase[];
    /** A failure stops a model's run; only its fixed code is kept. */
    errors: { model: string; case: string; code: string }[];
}

interface SentBody {
    system?: { text?: string }[];
    tools?: unknown[];
    messages?: unknown[];
}

const memoryBlock = /<memoria-dados[\s\S]*?<\/memoria-dados>/gu;

function systemText(body: SentBody | undefined): string {
    return (body?.system ?? []).map((part) => part.text ?? "").join("\n");
}

/** Tools a request offers: `tools[]`, then the native additions and removals in its transcript, in order. */
function offeredTools(body: SentBody | undefined): Set<string> {
    const names = new Set((body?.tools ?? []).map((tool) => String((tool as { name?: unknown }).name)));
    for (const message of (body?.messages ?? []) as { role?: string; content?: unknown }[]) {
        if (message.role !== "system" || !Array.isArray(message.content)) continue;
        for (const block of message.content as {
            type?: string;
            tool?: { name?: string; definition?: { name?: string } };
        }[]) {
            if (block.type === "tool_addition" && block.tool?.definition?.name) names.add(block.tool.definition.name);
            if (block.type === "tool_removal" && block.tool?.name) names.delete(block.tool.name);
        }
    }
    return names;
}

/** Names of the tool calls already in a request's history. */
function historyCalls(body: SentBody | undefined): string[] {
    return ((body?.messages ?? []) as { role?: string; content?: unknown }[]).flatMap((message) =>
        message.role === "assistant" && Array.isArray(message.content)
            ? (message.content as { type?: string; name?: string }[])
                  .filter((block) => block.type === "tool_use")
                  .map((block) => String(block.name))
            : [],
    );
}

/** Without cache breakpoints, and with text content in one form: the request moves its breakpoint each turn. */
function withoutCacheMarks(value: unknown): unknown {
    return JSON.parse(JSON.stringify(value ?? null), (key, item) => {
        if (key === "cache_control") return undefined;
        if (key === "content" && typeof item === "string") return [{ type: "text", text: item }];
        return item;
    });
}

/**
 * Observe the service's own requests to the proxy: record the body in memory (for the prefix comparison only) and
 * read a copy of the stream for its end, stop reason, tool names and cache tokens. The service gets the response
 * unchanged.
 */
class Observer {
    public readonly requests: ProbeRequest[] = [];
    public readonly bodies: { case: string; body: SentBody | undefined }[] = [];
    private readonly pending: Promise<void>[] = [];
    private readonly original = globalThis.fetch;
    public label = "";
    public model = "";

    private readonly target: string;

    public constructor(target: string) {
        this.target = target;
    }

    public install(): void {
        globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (!url.startsWith(`${this.target}/v1/messages`)) return this.original(input, init);
            const raw =
                typeof init?.body === "string" ? init.body : input instanceof Request ? await input.clone().text() : "";
            let body: SentBody | undefined;
            try {
                body = JSON.parse(raw) as SentBody;
            } catch {
                body = undefined;
            }
            const record: ProbeRequest = {
                case: this.label,
                model: this.model,
                status: 0,
                messageStop: false,
                stopReason: null,
                streamError: false,
                extraUsage: false,
                toolUses: 0,
                namesRestored: true,
                cacheRead: 0,
                cacheCreation: 0,
                ok: false,
            };
            this.bodies.push({ case: this.label, body });
            this.requests.push(record);
            const response = await this.original(input, init);
            record.status = response.status;
            if (!response.ok || !response.body) {
                const text = await response
                    .clone()
                    .text()
                    .catch(() => "");
                record.extraUsage = /extra usage/iu.test(text);
                return response;
            }
            const [mine, theirs] = response.body.tee();
            this.pending.push(this.read(mine, record, raw));
            return new Response(theirs, { status: response.status, headers: response.headers });
        };
    }

    public restore(): void {
        globalThis.fetch = this.original;
    }

    public async settle(): Promise<void> {
        while (this.pending.length) await Promise.all(this.pending.splice(0));
    }

    private async read(stream: ReadableStream<Uint8Array>, record: ProbeRequest, sent: string): Promise<void> {
        const decoder = new TextDecoder();
        let buffer = "";
        const event = (chunk: string): void => {
            const data = chunk
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trim())
                .join("");
            if (!data) return;
            let parsed: Record<string, any>;
            try {
                parsed = JSON.parse(data);
            } catch {
                return;
            }
            const usage = parsed.type === "message_start" ? parsed.message?.usage : parsed.usage;
            if (usage) {
                record.cacheRead = Math.max(record.cacheRead, Number(usage.cache_read_input_tokens ?? 0));
                record.cacheCreation = Math.max(record.cacheCreation, Number(usage.cache_creation_input_tokens ?? 0));
            }
            if (parsed.type === "content_block_start" && parsed.content_block?.type === "tool_use") {
                record.toolUses += 1;
                const name = String(parsed.content_block.name ?? "");
                // The proxy must hand back the service's own names, never its `mcp__` aliases.
                if (name.startsWith("mcp_") || !sent.includes(JSON.stringify(name))) record.namesRestored = false;
            }
            if (parsed.type === "message_delta" && parsed.delta?.stop_reason)
                record.stopReason = parsed.delta.stop_reason;
            if (parsed.type === "message_stop") record.messageStop = true;
            if (parsed.type === "error") {
                record.streamError = true;
                record.extraUsage ||= /extra usage/iu.test(JSON.stringify(parsed));
            }
        };
        const reader = stream.getReader();
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let end: number;
            while ((end = buffer.indexOf("\n\n")) >= 0) {
                event(buffer.slice(0, end));
                buffer = buffer.slice(end + 2);
            }
        }
        if (buffer.trim()) event(buffer);
        record.ok =
            record.status === 200 &&
            record.messageStop &&
            !record.streamError &&
            !record.extraUsage &&
            record.namesRestored &&
            (record.stopReason === "end_turn" || record.stopReason === "tool_use");
    }
}

/** A lab DM: its own state, store, memory and Pi file, driven the way the service drives a DM turn. */
class ProbeDm {
    public readonly store: AgentStore;
    public readonly agent: Agent;
    public readonly memory: DmMemory;
    public conversation?: PiConversation;
    private readonly held: Promise<unknown>[] = [];
    private turns = 0;
    public readonly dir: string;
    private readonly model: string;
    private readonly observer: Observer;

    public constructor(dir: string, model: string, observer: Observer) {
        this.dir = dir;
        this.model = model;
        this.observer = observer;
        this.store = new AgentStore(path.join(dir, "agents.sqlite"));
        const created = this.store.create("@dono:lab.invalid", "probe", "Sonda", "");
        this.store.room(created.id, "!dm:lab.invalid");
        this.agent = this.store.get(created.id)!;
        this.memory = new DmMemory(this.store.database, this.agent, "@agente:lab.invalid", {
            audience: async () => true,
            hold: (work) => this.held.push(work),
        });
    }

    public get piFile(): string {
        return path.join(this.dir, "pi-anthropic.sqlite");
    }

    public async open(options: { memory: boolean; machine: boolean }): Promise<void> {
        await this.conversation?.close();
        const machine = {
            ensure: async () => {},
            file: async (_op: string, _call: string, file: string, content?: string) => ({
                path: file,
                content: content ?? "",
                sha256: "0".repeat(64),
            }),
            request: async () => ({ boot: "probe" }),
        } as unknown as FirecrackerMachine;
        this.conversation = await PiConversation.open(
            this.piFile,
            "Sonda",
            "Você ajuda o dono no trabalho do dia a dia.",
            this.model,
            options.machine ? { machine, prepare: async () => {}, record: () => {} } : undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            options.memory ? { memory: this.memory, piFile: "pi-anthropic.sqlite" } : undefined,
        );
    }

    /** One DM turn, as the service runs it: admitted, claimed in the Pi file, answered. */
    public async turn(label: string, text: string): Promise<string> {
        this.observer.label = label;
        const id = `$probe-${++this.turns}`;
        this.store.admit(this.agent, id, text);
        if (!this.store.beginExecution(id, "pi-anthropic.sqlite")) throw new Error("probe_turn_unclaimed");
        const answer = await this.conversation!.reply(id, text);
        this.store.answer(id, answer);
        await this.observer.settle();
        return answer;
    }

    public async owner(body: string): Promise<string> {
        const id = `$owner-${randomBytes(6).toString("hex")}`;
        this.memory.command(id, body);
        while (this.held.length) await Promise.all(this.held.splice(0));
        return String(this.store.database.prepare("SELECT reply FROM room_controls WHERE event_id=?").get(id)?.reply);
    }

    public agentLine(): { line: number; version: number; text: string } | undefined {
        const row = this.store.database
            .prepare(
                "SELECT line_id,version,text FROM memory_lines WHERE state='active' AND author_kind='agente' ORDER BY updated_at DESC LIMIT 1",
            )
            .get();
        return row ? { line: Number(row.line_id), version: Number(row.version), text: String(row.text) } : undefined;
    }

    /** The memory tables and the control queue hold `text` anywhere. */
    public stored(text: string): boolean {
        return ["memory_events", "memory_lines", "room_controls"].some((table) =>
            JSON.stringify(this.store.database.prepare(`SELECT * FROM ${table}`).all()).includes(text),
        );
    }

    /** Fill the memory with owner notes until the rendered block is near 8 KiB (or `bytes`). */
    public async fill(bytes: number): Promise<number> {
        for (let i = 0; i < 40 && Buffer.byteLength(this.memory.render().block) < bytes; i++) {
            const reply = await this.owner(`!clawdia memoria lembrar Nota de enchimento ${i}: ${"x".repeat(200)}`);
            if (!reply.startsWith("Nota m")) break;
        }
        return Buffer.byteLength(this.memory.render().block);
    }

    public async close(): Promise<void> {
        await this.conversation?.close();
        this.store.close();
    }
}

const code = (): string => randomBytes(5).toString("hex").toUpperCase();

async function conversationA(model: string, dir: string, observer: Observer, check: Check): Promise<void> {
    const dm = new ProbeDm(dir, model, observer);
    try {
        // 1. An existing DM with machine tools gains remember/correct_memory.
        await dm.open({ memory: false, machine: true });
        await dm.turn("1-existing", "Responda apenas: pronto.");
        await dm.open({ memory: true, machine: true });
        await dm.turn("1-tool_addition", "Responda apenas: pronto.");
        const added = observer.bodies.at(-1)?.body;
        check("1-tool_addition", { rememberOffered: JSON.stringify(added ?? {}).includes('"remember"') });
        // 2. A real remember call.
        const a = code();
        const b = code();
        await dm.turn(
            "2-remember",
            `O código A é ${a}. Use a ferramenta remember para guardar exatamente: "código B: ${b}". Depois responda apenas: feito.`,
        );
        const saved = dm.agentLine();
        check("2-remember", { saved: !!saved?.text.includes(b), version1: saved?.version === 1 });
        // 3. A real correct_memory call.
        const b2 = code();
        await dm.turn(
            "3-correct",
            `Use a ferramenta correct_memory na nota m${saved?.line ?? 0} versão 1 para que o texto seja exatamente: "código B: ${b2}". Depois responda apenas: feito.`,
        );
        const corrected = dm.agentLine();
        check("3-correct", { corrected: !!corrected?.text.includes(b2), version2: corrected?.version === 2 });
        // 4. Continuity: the history has A, the memory has B'.
        const answer = await dm.turn(
            "4-continuity",
            "Quais são os códigos A e B atuais? Responda só com os dois códigos.",
        );
        check("4-continuity", { a: answer.includes(a), b: answer.includes(b2) });
        // 5. A block near 8 KiB.
        const bytes = await dm.fill(8 * 1024 - 160);
        await dm.turn("5-8kib", "Responda apenas: ok.");
        check("5-8kib", { blockBytes: bytes, near8KiB: bytes > 7_900 && bytes <= 8 * 1024 + 256 });
        // 6. The memory tools removed, with their calls in the history.
        await dm.open({ memory: false, machine: true });
        await dm.turn("6-tool_removal", "Responda apenas: ok.");
        const removal = observer.bodies.find((item) => item.case === "6-tool_removal")?.body;
        const offered = offeredTools(removal);
        const calls = historyCalls(removal);
        check("6-tool_removal", {
            memoryToolsGone: !offered.has("remember") && !offered.has("correct_memory"),
            machineToolsKept: offered.has("read_file") && offered.has("write_file"),
            rememberInHistory: calls.includes("remember"),
            correctInHistory: calls.includes("correct_memory"),
        });
        // 7. A real manual compaction (the summarizer runs), then another request.
        observer.label = "7-compaction";
        // Keep almost nothing verbatim, so this short history is really summarized.
        await dm.conversation!.compact(1);
        await observer.settle();
        const pi = new DatabaseSync(dm.piFile, { readOnly: true });
        let compactions = 0;
        try {
            compactions = Number(
                pi
                    .prepare("SELECT count(*) AS n FROM entries WHERE json_extract(record,'$.kind')='pi.compaction'")
                    .get()?.n ?? 0,
            );
        } finally {
            pi.close();
        }
        // With the memory on again, the block still leads the system prompt after the compaction.
        await dm.open({ memory: true, machine: true });
        await dm.turn("7-after", "Responda apenas: ok.");
        const after = systemText(observer.bodies.find((item) => item.case === "7-after")?.body);
        check("7-compaction", {
            compactions,
            compacted: compactions > 0,
            blockAfterCompaction: after.includes("<memoria-dados>") && after.includes(b2),
        });
    } finally {
        await dm.close();
    }
}

async function conversationB(model: string, dir: string, observer: Observer, check: Check): Promise<void> {
    const dm = new ProbeDm(dir, model, observer);
    try {
        await dm.open({ memory: true, machine: false });
        // Enough stable prefix for the prompt cache.
        await dm.fill(5 * 1024);
        // 8. Forget: the block loses the text and gains the marker; the memory tables and queue lose it too.
        const c = code();
        await dm.turn(
            "8-remember",
            `Use a ferramenta remember para guardar exatamente: "código C: ${c}". Depois responda apenas: feito.`,
        );
        const line = dm.agentLine();
        const before = dm.memory.revision();
        const reply = await dm.owner(`!clawdia memoria esquecer m${line?.line ?? 0}`);
        await dm.turn("8-after", "Responda apenas: ok.");
        const system = systemText(observer.bodies.at(-1)?.body);
        // A write from a generation that read the memory before the retirement is refused.
        dm.store.admit(dm.agent, "$probe-stale", "turno simulado");
        dm.store.beginExecution("$probe-stale", "pi-anthropic.sqlite");
        dm.memory.reads.set("pi-anthropic.sqlite", { task: 999_999, revision: before });
        const stale = await dm.memory.toolWrite({
            op: "add",
            piFile: "pi-anthropic.sqlite",
            callId: "probe-stale",
            requestEventId: "$probe-stale",
            generationTask: 999_999,
            note: "gravação simulada",
        });
        dm.store.answer("$probe-stale", "fim");
        check("8-forget", {
            saved: !!line?.text.includes(c),
            fixedReply: reply === forgetReply(line?.line ?? 0),
            blockWithoutText: system.includes("<memoria-dados>") && !system.includes(c),
            marker: system.includes(`"retirada":"m${line?.line ?? 0}"`),
            tablesWithoutText: !dm.stored(c),
            staleRefused: stale === "memory_stale_generation",
        });
        // 9. Cache: two equal dispatches, a retirement, then two more.
        await dm.turn("9-cache-1", "Responda apenas: ok.");
        const first = observer.bodies.at(-1)?.body;
        await dm.turn("9-cache-2", "Responda apenas: ok.");
        const second = observer.bodies.at(-1)?.body;
        const filler = dm.store.database
            .prepare("SELECT line_id FROM memory_lines WHERE state='active' AND author_kind='dono' LIMIT 1")
            .get();
        await dm.owner(`!clawdia memoria esquecer m${Number(filler?.line_id ?? 0)}`);
        await dm.turn("9-cache-3", "Responda apenas: ok.");
        const third = observer.bodies.at(-1)?.body;
        await dm.turn("9-cache-4", "Responda apenas: ok.");
        const fourth = observer.bodies.at(-1)?.body;
        const last = (label: string): ProbeRequest | undefined =>
            observer.requests.findLast((request) => request.case === label);
        check("9-cache", {
            secondRead: last("9-cache-2")?.cacheRead ?? 0,
            secondReads: (last("9-cache-2")?.cacheRead ?? 0) > 0,
            afterRetirementCreation: last("9-cache-3")?.cacheCreation ?? 0,
            afterRetirementCreates: (last("9-cache-3")?.cacheCreation ?? 0) > 0,
            nextRead: last("9-cache-4")?.cacheRead ?? 0,
            nextReads: (last("9-cache-4")?.cacheRead ?? 0) > 0,
            // Before and after the retirement, each pair keeps the whole earlier request, up to its cache point, as
            // the prefix of the next one.
            pairBeforeStable: samePrefix(first, second, false),
            pairAfterStable: samePrefix(third, fourth, false),
            // Across the retirement, only the memory block changed: same tools, system outside it and history.
            retirementOnlyBlock: samePrefix(second, third, true),
        });
    } finally {
        await dm.close();
    }
}

type Check = (name: string, detail: Record<string, boolean | number>) => void;

/**
 * The earlier request, up to its cache point (its last message), is the prefix of the later one: same tools, same
 * system (or, with `blockMayChange`, a system that differs only inside the memory block) and the same history.
 */
function samePrefix(earlier: SentBody | undefined, later: SentBody | undefined, blockMayChange: boolean): boolean {
    if (!earlier || !later) return false;
    const system = blockMayChange
        ? systemText(earlier) !== systemText(later) &&
          systemText(earlier).replace(memoryBlock, "") === systemText(later).replace(memoryBlock, "")
        : systemText(earlier) === systemText(later);
    const before = withoutCacheMarks(earlier.messages) as unknown[] | null;
    const after = withoutCacheMarks(later.messages) as unknown[] | null;
    return (
        system &&
        JSON.stringify(withoutCacheMarks(earlier.tools)) === JSON.stringify(withoutCacheMarks(later.tools)) &&
        !!before &&
        !!after &&
        after.length > before.length &&
        JSON.stringify(after.slice(0, before.length)) === JSON.stringify(before)
    );
}

/**
 * Write the report readable by its owner only: a new temporary file created exclusively with mode 0600 in the same
 * directory, then renamed over the path, so an existing file of any mode is replaced, never reused.
 */
export function writeReport(file: string, report: ProbeReport): void {
    const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
    const fd = openSync(temporary, "wx", 0o600);
    try {
        writeSync(fd, JSON.stringify(report, null, 2) + "\n");
        fsyncSync(fd);
    } catch (error) {
        closeSync(fd);
        unlinkSync(temporary);
        throw error;
    }
    closeSync(fd);
    try {
        renameSync(temporary, file);
    } catch (error) {
        unlinkSync(temporary);
        throw error;
    }
}

/** A fixed code only: provider error text may quote the request. */
function errorCode(error: unknown): string {
    const code = error instanceof Error ? error.message.split(": ").at(-1) : undefined;
    return code && /^[a-z0-9_]{1,64}$/u.test(code) ? code : "unclassified";
}

export async function runMemoryProbe(
    options: { models?: readonly string[]; env?: NodeJS.ProcessEnv; stateDir?: string } = {},
): Promise<ProbeReport> {
    const env = options.env ?? process.env;
    if (env.MEMORY_PROBE !== "1") throw new Error("memory_probe_not_enabled");
    if (env.PI_PROVIDER !== "anthropic" || env.PI_ANTHROPIC_AUTH !== "proxy" || !env.ANTHROPIC_PROXY_URL)
        throw new Error("memory_probe_requires_anthropic_proxy");
    const target = new URL(env.ANTHROPIC_PROXY_URL).origin;
    const observer = new Observer(target);
    const report: ProbeReport = { ok: false, requests: observer.requests, cases: [], errors: [] };
    const base = options.stateDir ?? mkdtempSync(path.join(tmpdir(), "memory-probe-"));
    observer.install();
    try {
        for (const model of options.models ?? probeModels) {
            observer.model = model;
            const check: Check = (name, detail) =>
                report.cases.push({
                    case: name,
                    model,
                    ok: Object.values(detail).every((value) => value !== false),
                    detail,
                });
            for (const [name, run] of [
                ["A", conversationA],
                ["B", conversationB],
            ] as const) {
                try {
                    await run(model, mkdtempSync(path.join(base, `${model}-${name}-`)), observer, check);
                } catch (error) {
                    report.errors.push({ model, case: observer.label, code: errorCode(error) });
                }
            }
        }
    } finally {
        observer.restore();
        if (!options.stateDir) rmSync(base, { recursive: true, force: true });
    }
    const expected = [
        "1-tool_addition",
        "2-remember",
        "3-correct",
        "4-continuity",
        "5-8kib",
        "6-tool_removal",
        "7-compaction",
        "8-forget",
        "9-cache",
    ];
    report.ok =
        report.errors.length === 0 &&
        report.requests.length > 0 &&
        report.requests.every((request) => request.ok) &&
        (options.models ?? probeModels).every((model) =>
            expected.every((name) =>
                report.cases.some((item) => item.model === model && item.case === name && item.ok),
            ),
        );
    return report;
}

async function main(): Promise<void> {
    const [file, ...models] = process.argv.slice(2);
    try {
        if (!file) throw new Error("memory_probe_report_path_required");
        const report = await runMemoryProbe({ models: models.length ? models : probeModels });
        writeReport(file, report);
        console.log(`memory_probe ok=${report.ok} requests=${report.requests.length} errors=${report.errors.length}`);
        process.exitCode = report.ok ? 0 : 1;
    } catch (error) {
        console.error("memory_probe refused", errorCode(error));
        process.exitCode = 1;
    }
}
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) void main();
