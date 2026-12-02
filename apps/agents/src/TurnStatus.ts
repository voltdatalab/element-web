/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

/** Typing lasts this long on the server unless renewed or cleared. */
export const typingTimeout = 30_000;
/** A positive typing signal is renewed this often while the turn runs. */
export const typingRenewal = 20_000;
/** A typing request gives up after this long, so a stuck request never holds the queue. */
const typingDeadline = 10_000;

/**
 * One typing queue per agent and room. Every signal, positive or not, runs in order, so a delayed `true` never lands
 * after a later `false`. Positive signals need the current authorization; `false` never does, so the indicator can be
 * cleared even after access was revoked. Failures are ignored: typing expires by itself on the server.
 */
export class TypingQueue {
    private chain: Promise<void> = Promise.resolve();
    private readonly send: (typing: boolean, deadline: number) => Promise<unknown>;

    public constructor(send: (typing: boolean, deadline: number) => Promise<unknown>) {
        this.send = send;
    }

    private enqueue(work: () => Promise<void>): void {
        this.chain = this.chain.then(work).catch(() => undefined);
    }

    private put(typing: boolean): Promise<void> {
        return this.send(typing, typingDeadline).then(
            () => undefined,
            () => undefined,
        );
    }

    /** Settles once every signal queued so far has run. */
    public idle(): Promise<void> {
        return this.chain;
    }

    /**
     * Start typing for one turn: `true` now and every 20 s, each after `authorize` passes. A failed check drops the
     * positive signal, sends `false` and stops renewing. The returned function queues `false` without waiting for it.
     */
    public begin(authorize: () => Promise<void>): () => void {
        let active = true;
        const positive = (): void =>
            this.enqueue(async () => {
                if (!active) return;
                try {
                    await authorize();
                } catch {
                    active = false;
                    clearInterval(timer);
                    await this.put(false);
                    return;
                }
                if (active) await this.put(true);
            });
        const timer = setInterval(positive, typingRenewal);
        timer.unref?.();
        positive();
        let ended = false;
        return () => {
            if (ended) return;
            ended = true;
            active = false;
            clearInterval(timer);
            this.enqueue(() => this.put(false));
        };
    }
}

/**
 * A typing queue for one room, through the SDK's own typing call. Each request gets its own deadline; one that
 * outlives it is abandoned so the queue moves on, and the server expires its effect after 30 s at most.
 */
export function matrixTyping(
    bot: { setTyping(roomId: string, typing: boolean, timeout?: number): Promise<unknown> },
    roomId: string,
): TypingQueue {
    return new TypingQueue(async (typing, deadline) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                bot.setTyping(roomId, typing, typing ? typingTimeout : undefined),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error("typing_deadline")), deadline);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    });
}
