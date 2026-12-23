import { Client, Scope, type Breadcrumb, type CoreOptions, type Hint, type Level, type User } from "./core/client.js";
import { type Feedback } from "./core/feedback.js";
import { type AIProps } from "./core/ai.js";
import { type LogApi, type MonitorOptions, type MonitorSchedule } from "./core/logs.js";
import { type Dict } from "./core/util.js";
import { type TraceOptions } from "./core/tracing.js";
export { parseTraceparent, traceparent } from "./core/tracing.js";
export declare function createTracer(options: TraceOptions): {
    startSpan: <T>(name: string, attrs: Dict, fn: (span: import("./node.js").Span) => T | Promise<T>, opts?: import("./node.js").StartSpanOptions) => Promise<T>;
    fetch: typeof fetch;
    current: () => import("./node.js").TraceContext | undefined;
    flush: (timeout?: number) => Promise<boolean>;
    close: (timeout?: number) => Promise<boolean>;
    transport: import("./core/transport.js").Transport;
};
export type { Span, TraceContext, TraceOptions, StartSpanOptions } from "./core/tracing.js";
export type WorkerOptions = CoreOptions & {
    flushTimeout?: number;
};
type Ctx = {
    waitUntil(p: Promise<unknown>): void;
    passThroughOnException?(): void;
    watch?: RequestWatch;
};
type Handler<E> = {
    fetch?(req: Request, env: E, ctx: Ctx): Response | Promise<Response>;
    scheduled?(c: unknown, env: E, ctx: Ctx): unknown;
    queue?(b: unknown, env: E, ctx: Ctx): unknown;
    email?(m: unknown, env: E, ctx: Ctx): unknown;
    tail?(e: unknown, env: E, ctx: Ctx): unknown;
    [k: string]: unknown;
};
/** One invocation's SDK: scope, queue and the analytics calls. Also available as `ctx.watch`. */
export declare class RequestWatch {
    opts: WorkerOptions;
    client: Client;
    scope: Scope;
    distinctId?: string;
    log: LogApi;
    constructor(opts: WorkerOptions);
    ai: {
        capture: (props: AIProps) => string | undefined;
    };
    captureException(err: unknown, hint?: Hint): string | undefined;
    captureMessage(msg: string, l?: Level | Hint): string | undefined;
    addBreadcrumb(b: Breadcrumb): void;
    setTag(k: string, v: unknown): void;
    setContext(k: string, v: Dict | null): void;
    setUser(u: User | null): void;
    /** capture(event, props?, distinctId?, groups?, uuid?): `uuid` only for a fact with a stable id (a payment), so a
     *  retried delivery is stored once */
    capture(event: string, props?: Dict, distinctId?: string, groups?: Record<string, string>, uuid?: string): string;
    /** `$feedback` event (docs/FEEDBACK.md); undefined when kind is invalid */
    feedback(f: Feedback, distinctId?: string): string | undefined;
    /** remember the user for this invocation and update person properties ($set) */
    identify(distinctId: string, $set?: Dict, $setOnce?: Dict, anonId?: string): void;
    /** check-ins around fn (in_progress → ok/error + duration); the final one is flushed before this resolves */
    withMonitor<T>(slug: string, fn: () => T | Promise<T>, schedule?: MonitorSchedule, o?: MonitorOptions): Promise<T>;
    flush(timeout?: number): Promise<boolean>;
}
export declare const getGlobalScope: () => Scope;
export declare const current: () => RequestWatch | undefined;
export declare const captureException: (err: unknown, hint?: Hint) => string | undefined;
export declare const captureMessage: (msg: string, l?: Level | Hint) => string | undefined;
export declare const capture: (event: string, props?: Dict, distinctId?: string) => string | undefined;
export declare const ai: {
    capture: (props: AIProps) => string | undefined;
};
export declare const feedback: (f: Feedback, distinctId?: string) => string | undefined;
export declare const identify: (id: string, $set?: Dict, $setOnce?: Dict) => void | undefined;
export declare const setTag: (k: string, v: unknown) => void | undefined;
export declare const setUser: (u: User | null) => void | undefined;
export declare const addBreadcrumb: (b: Breadcrumb) => void | undefined;
export declare const log: LogApi;
export declare const MONITOR_FLUSH_TIMEOUT = 15000;
export declare const withMonitor: <T>(slug: string, fn: () => T | Promise<T>, schedule?: MonitorSchedule, o?: MonitorOptions) => Promise<T>;
/** export default withWatch((env) => ({ key: env.WATCH_KEY, host: env.WATCH_HOST, release }), handler) */
export declare function withWatch<E, H extends Handler<E>>(optsFn: (env: E) => WorkerOptions, handler: H): H;
export type DurableObjectWatchOptions = {
    methods?: string[];
};
/** export const Room = instrumentDurableObject(RoomBase, (env) => ({ key: env.WATCH_KEY, host: env.WATCH_HOST }))
 * Errors thrown by fetch / alarm / webSocketMessage / webSocketClose / webSocketError (and `methods`) are captured
 * with the DO class and method as context, then rethrown; events are flushed through state.waitUntil. */
export declare function instrumentDurableObject<E, C extends abstract new (state: any, env: E, ...rest: any[]) => object>(Cls: C, opts: WorkerOptions | ((env: E) => WorkerOptions), o?: DurableObjectWatchOptions): C;
type PagesContext<E> = {
    request: Request;
    env: E;
    waitUntil(p: Promise<unknown>): void;
    next(input?: Request | string, init?: RequestInit): Promise<Response>;
    data?: Record<string, unknown>;
};
/** functions/_middleware.ts: export const onRequest = pagesMiddleware((env) => ({ key: env.WATCH_KEY, host: env.WATCH_HOST })) */
export declare function pagesMiddleware<E>(opts: WorkerOptions | ((env: E) => WorkerOptions)): (context: PagesContext<E>) => Promise<Response>;
export { Scope };
export type { Breadcrumb, Hint, Level, User };
export { FEEDBACK_EVENT, FEEDBACK_KINDS, FEEDBACK_TEXT_MAX, feedbackProps } from "./core/feedback.js";
export type { Feedback, FeedbackKind } from "./core/feedback.js";
