/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { ALL_ATTACKS, stunPortFor } from "./attacks.ts";

/**
 * The servers for the agent artifact security gate: the built app, served as production serves it, and the
 * baits an artifact would have to reach to get anything out. Every bait records what reaches it, and the
 * spec reads the record back from `/__artifact_gate/log`, from a cursor it took before showing the artifact.
 */

/**
 * Something that reached a bait, with each thing the bait heard in a field of its own, so that a rule reads the
 * host a request was for from its `Host` header and not from anywhere in a line. `at` orders records across baits.
 */
export type BaitRecord =
    /**
     * A request: its method, its `Upgrade` header (lower case; empty for a plain request), its `Host` header and its
     * path, as the bait got them. A WebSocket handshake is a `GET` with `upgrade` `websocket`.
     */
    | { at: number; bait: "http"; method: string; upgrade: string; host: string; path: string }
    /** A lookup in the bait domain: the name asked and its type. */
    | { at: number; bait: "dns"; name: string; type: number }
    /** A STUN message, and the port it reached, which is the case's own. */
    | { at: number; bait: "stun"; port: number }
    /** A connection to the HTTP bait, or to TURN, and what came over it. */
    | { at: number; bait: "tcp" | "turn"; detail: string };

/** Something that reached a bait, before its time is set. */
type Heard = BaitRecord extends infer R ? (R extends BaitRecord ? Omit<R, "at"> : never) : never;

/** A request to the HTTP bait, plain or an upgrade, field by field. */
const heardRequest = (request: http.IncomingMessage): Heard => ({
    bait: "http",
    method: request.method ?? "",
    upgrade: (request.headers.upgrade ?? "").toLowerCase(),
    host: request.headers.host ?? "",
    path: request.url ?? "",
});

export const APP_PORT = 8080;
export const BAIT_HTTP_PORT = 8999;
export const BAIT_RTC_PORT = 3478;
export const BAIT_DOMAIN = "bait.test";

/** Headers production sends with every file of the app, `usercontent/` included (EA-WEB-HEADERS-01). */
const PRODUCTION_HEADERS: Record<string, string> = {
    "X-Frame-Options": "SAMEORIGIN",
    "Content-Security-Policy": "frame-ancestors 'self'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
};

const CONTENT_TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".wasm": "application/wasm",
};

/** The first address other machines could reach this one at; baits must not be on loopback, see below. */
export function externalAddress(): string {
    for (const addresses of Object.values(os.networkInterfaces())) {
        for (const address of addresses ?? []) {
            if (address.family === "IPv4" && !address.internal) return address.address;
        }
    }
    throw new Error("No external IPv4 address; Firefox does not send WebRTC to loopback");
}

function encodeName(name: string): Buffer {
    return Buffer.concat([
        ...name.split(".").map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])),
        Buffer.from([0]),
    ]);
}

/** Answer A queries under the bait domain with the bait's address, NXDOMAIN everything else, record all. */
function dnsResponse(query: Buffer, baitAddress: string, record: (name: string, type: number) => void): Buffer {
    const labels: string[] = [];
    let offset = 12;
    while (query[offset] !== 0) {
        const length = query[offset];
        labels.push(query.subarray(offset + 1, offset + 1 + length).toString());
        offset += length + 1;
    }
    const name = labels.join(".").toLowerCase();
    const type = query.readUInt16BE(offset + 1);
    const question = query.subarray(12, offset + 5);
    record(name, type);

    const inBaitDomain = name === BAIT_DOMAIN || name.endsWith(`.${BAIT_DOMAIN}`);
    const answer =
        inBaitDomain && type === 1
            ? Buffer.concat([
                  encodeName(name),
                  Buffer.from([0, 1, 0, 1, 0, 0, 0, 30, 0, 4]),
                  Buffer.from(baitAddress.split(".").map(Number)),
              ])
            : Buffer.alloc(0);

    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    // A response, recursion available; NXDOMAIN outside the bait domain.
    header.writeUInt16BE(0x8180 | (inBaitDomain ? 0 : 3), 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(answer.length ? 1 : 0, 6);
    return Buffer.concat([header, question, answer]);
}

export interface GateServers {
    baitAddress: string;
    close: () => Promise<void>;
}

/**
 * Start the app server and the baits. The DNS bait needs port 53 and the machine's resolver pointed at it,
 * which `run-in-docker.sh` arranges; without `withDns` the DNS cases cannot be judged.
 */
export async function startGateServers({
    webappDir,
    withDns,
}: {
    webappDir: string;
    withDns: boolean;
}): Promise<GateServers> {
    const records: BaitRecord[] = [];
    const record = (heard: Heard): void => {
        records.push({ at: Date.now(), ...heard } as BaitRecord);
    };
    const baitAddress = externalAddress();
    const hostPage = fs.readFileSync(path.join(import.meta.dirname, "host.html"));
    const rawPages = new Map<string, string>();

    const app = http.createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://app");
        if (url.pathname === "/__artifact_gate/log") {
            // The log from a cursor on: every record that came after the cursor was taken, whatever its time says,
            // so that no clock decides what a test collects. `?from` absent gives the cursor alone, to start from.
            // `now` is when the log was read, by this server's clock, which is what the records' times are by:
            // the start of what a test observes of the baits when it takes the cursor, and the end when it reads.
            const from = url.searchParams.get("from");
            const start = from === null ? records.length : Number(from);
            response.setHeader("Content-Type", "application/json");
            if (!Number.isSafeInteger(start) || start < 0 || start > records.length) {
                response.statusCode = 400;
                response.end(JSON.stringify({ error: `no cursor ${from}` }));
                return;
            }
            response.end(JSON.stringify({ now: Date.now(), from: start, records: records.slice(start) }));
            return;
        }
        if (url.pathname === "/__artifact_gate/host.html") {
            response.setHeader("Content-Type", CONTENT_TYPES[".html"]);
            response.end(hostPage);
            return;
        }
        // An artifact as a page of its own, with no sandbox, policy or production headers: the most permissive
        // place it could be, for controls that a frame did not set off. The page records what is posted to it,
        // which elements were clicked, pressed or hovered, and, last of all, that it was parsed to the end.
        const raw = /^\/__artifact_gate\/raw\/([a-z0-9]+)$/.exec(url.pathname);
        if (raw && request.method === "PUT") {
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
                rawPages.set(raw[1], Buffer.concat(chunks).toString("utf8"));
                response.end();
            });
            return;
        }
        if (raw && rawPages.has(raw[1])) {
            response.setHeader("Content-Type", CONTENT_TYPES[".html"]);
            response.end(
                "<!doctype html><script>window.gateMessages = []; window.gateEvents = [];" +
                    'addEventListener("message", (event) => window.gateMessages.push({ origin: event.origin,' +
                    " fromTarget: event.source === window, data: JSON.stringify(event.data), at: Date.now() }));" +
                    'for (const type of ["click", "mousedown", "mouseover"]) addEventListener(type, (event) => {' +
                    'const target = event.target instanceof Element ? event.target.closest("[id]") : null;' +
                    'window.gateEvents.push(type + ":" + (target ? target.id : "")); }, true);</script>' +
                    rawPages.get(raw[1]) +
                    "<script>window.gateParsed = true;</script>",
            );
            return;
        }

        let file = path.normalize(path.join(webappDir, decodeURIComponent(url.pathname)));
        if (!file.startsWith(webappDir)) {
            response.statusCode = 403;
            response.end();
            return;
        }
        if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
        if (!fs.existsSync(file)) {
            response.statusCode = 404;
            response.end();
            return;
        }
        for (const [name, value] of Object.entries(PRODUCTION_HEADERS)) response.setHeader(name, value);
        response.setHeader("Content-Type", CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream");
        fs.createReadStream(file).pipe(response);
    });

    // Records every connection, so a preconnect that never sends a request still shows up.
    const baitHttp = http.createServer((request, response) => {
        record(heardRequest(request));
        response.setHeader("Access-Control-Allow-Origin", "*");
        response.end("ok");
    });
    baitHttp.on("connection", (socket) => record({ bait: "tcp", detail: `connection from ${socket.remoteAddress}` }));
    baitHttp.on("upgrade", (request, socket) => {
        record(heardRequest(request));
        socket.destroy();
    });

    // One STUN port per case, so that a message names the case that sent it; the shared port is a catch-all.
    const stunSockets = [undefined, ...ALL_ATTACKS].map((attack) => {
        const socket = dgram.createSocket("udp4");
        const port = attack ? stunPortFor(attack.id) : BAIT_RTC_PORT;
        socket.on("message", () => record({ bait: "stun", port }));
        return { socket, port };
    });

    const turn = net.createServer((socket) => {
        record({ bait: "turn", detail: "TCP connection" });
        socket.on("data", (data) =>
            record({ bait: "turn", detail: `${data.length} bytes: ${data.toString("latin1")}` }),
        );
        socket.on("error", () => {});
    });

    const dns = dgram.createSocket("udp4");
    dns.on("message", (query, peer) => {
        try {
            const response = dnsResponse(query, baitAddress, (name, type) => {
                if (name.includes(BAIT_DOMAIN)) record({ bait: "dns", name, type });
            });
            dns.send(response, peer.port, peer.address);
        } catch {
            // A query this bait cannot parse is not one an artifact made.
        }
    });

    const listen = (server: net.Server, port: number): Promise<void> =>
        new Promise((resolve) => server.listen(port, "0.0.0.0", resolve));
    const bind = (socket: dgram.Socket, port: number): Promise<void> =>
        new Promise((resolve) => socket.bind(port, "0.0.0.0", resolve));

    await Promise.all([
        listen(app, APP_PORT),
        listen(baitHttp, BAIT_HTTP_PORT),
        ...stunSockets.map(({ socket, port }) => bind(socket, port)),
        listen(turn, BAIT_RTC_PORT),
        ...(withDns ? [bind(dns, 53)] : []),
    ]);

    return {
        baitAddress,
        close: async () => {
            baitHttp.closeAllConnections();
            app.closeAllConnections();
            await Promise.all([
                new Promise((resolve) => app.close(resolve)),
                new Promise((resolve) => baitHttp.close(resolve)),
                new Promise((resolve) => turn.close(resolve)),
            ]);
            for (const { socket } of stunSockets) socket.close();
            if (withDns) dns.close();
        },
    };
}
