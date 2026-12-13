export type ContextStore = {
    getStore(): TraceContext | undefined;
    run<T>(value: TraceContext, fn: () => T): T;
};
import { Transport, type SendResult } from "./transport.js";
import { type Dict } from "./util.js";
export type TraceContext = {
    traceId: string;
    spanId: string;
    sampled: boolean;
};
export declare function parseTraceparent(value: string | null | undefined): TraceContext | null;
export declare const traceparent: (c: TraceContext) => string;
export type TraceOptions = {
    key: string;
    host: string;
    service: string;
    release?: string;
    environment?: string;
    /** Optional async-local context implementation; Node entry point supplies AsyncLocalStorage. */
    context?: ContextStore;
    flushInterval?: number;
    flushAt?: number;
    maxQueue?: number;
    /** testing/custom transport (same status contract as the SDK transport), OTLP JSON body */
    send?: (body: string | Uint8Array, gzip: boolean) => Promise<SendResult>;
    /** use the supplied fetch for spans; default global fetch. No global monkey-patching. */
    fetch?: typeof fetch;
};
export type Span = TraceContext & {
    setAttribute(key: string, value: unknown): void;
    setError(error: unknown): void;
    /** fetch with a child CLIENT span + outgoing traceparent; optional, not a global wrapper */
    fetch: typeof fetch;
};
export type StartSpanOptions = {
    parent?: TraceContext | string | null;
    kind?: number;
};
/** Isolated tracer. Workers: create per invocation and flush with ctx.waitUntil; parents are explicit.
 * Node entry point injects AsyncLocalStorage for nested + parallel span parents. */
export declare function createTracer(o: TraceOptions): {
    startSpan: <T>(name: string, attrs: Dict, fn: (span: Span) => T | Promise<T>, opts?: StartSpanOptions) => Promise<T>;
    fetch: typeof fetch;
    current: () => TraceContext | undefined;
    flush: (timeout?: number) => Promise<boolean>;
    close: (timeout?: number) => Promise<boolean>;
    transport: Transport;
};
