import { type Dict } from "./util.js";
export type Item = Dict & {
    type: string;
    uuid: string;
    ts: string;
};
export type SendResult = {
    status: number;
    retryAfter?: string | null;
};
export type Sender = (body: string | Uint8Array, gzip: boolean) => Promise<SendResult>;
export type TransportOptions = {
    send: Sender;
    gzip?: ((s: string) => Promise<Uint8Array> | Uint8Array) | null;
    sdk: {
        name: string;
        version: string;
    };
    flushInterval?: number;
    flushAt?: number;
    maxBatch?: number;
    maxQueue?: number;
    maxRetries?: number;
    maxBatchBytes?: number;
    debug?: boolean;
};
type Entry = {
    item: Item;
    size: number;
};
type Dropped = Record<string, number>;
export declare function parseRetryAfter(v: string | null | undefined, t?: number): number;
export declare const backoff: (n: number) => number;
/** largest replay item queued (JSON chars). A replay chunk travels alone in a replay-only batch, which the server
 * accepts up to 10 MB on the wire (64 MB inflated): an rrweb full snapshot of a big page with inlined stylesheets is
 * one event of 1-5 MB, and dropping it leaves a session of incremental events nothing can play (docs/REPLAY-QUALITY.md) */
export declare const MAX_REPLAY_ITEM_BYTES = 8000000;
export declare class Transport {
    o: TransportOptions;
    q: Entry[];
    replay: Entry[];
    dropped: Dropped;
    batchSize: number;
    pausedUntil: number;
    pauseKind: "" | "backoff" | "rate" | "auth";
    private retries;
    private timer;
    private running;
    private micro;
    private warned;
    constructor(o: TransportOptions);
    drop(reason: string, n?: number): void;
    push(item: Item, urgent?: boolean): void;
    get size(): number;
    private schedule;
    take(maxBytes?: number): Entry[];
    body(entries: Entry[]): string;
    private requeue;
    run(): Promise<void>;
    private loop;
    private pause;
    flush(timeout?: number): Promise<boolean>;
    stop(): void;
}
export {};
