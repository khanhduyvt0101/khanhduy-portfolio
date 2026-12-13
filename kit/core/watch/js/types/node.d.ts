import { type TraceOptions, type TraceContext } from "./core/tracing.js";
export { parseTraceparent, traceparent } from "./core/tracing.js";
export declare function createTracer(options: TraceOptions): {
    startSpan: <T>(name: string, attrs: Dict, fn: (span: import("./node.js").Span) => T | Promise<T>, opts?: import("./node.js").StartSpanOptions) => Promise<T>;
    fetch: typeof fetch;
    current: () => TraceContext | undefined;
    flush: (timeout?: number) => Promise<boolean>;
    close: (timeout?: number) => Promise<boolean>;
    transport: import("./core/transport.js").Transport;
};
export type { Span, TraceContext, TraceOptions, StartSpanOptions } from "./core/tracing.js";
import { Client, Scope, type Breadcrumb, type CoreOptions, type Hint, type Level, type User } from "./core/client.js";
import { type Feedback } from "./core/feedback.js";
import { type AIProps } from "./core/ai.js";
import { type MonitorOptions, type MonitorSchedule } from "./core/logs.js";
import { type Frame } from "./core/stack.js";
import type { SendResult } from "./core/transport.js";
import { requestInfo, type Dict } from "./core/util.js";
export type NodeOptions = CoreOptions & {
    /** lines of source around each local frame, 0 = off. Default 7 */
    contextLines?: number;
    /** process.on('uncaughtException' | 'unhandledRejection'). Default true */
    captureUnhandled?: boolean;
    /** "strict" (default): capture, flush, exit(1) when no other listener; "warn": capture + log, keep running */
    unhandledRejection?: "strict" | "warn" | "none";
    /** exit after an uncaught exception even when the app has its own listener. Default false */
    exitEvenIfOtherHandlersAreRegistered?: boolean;
    shutdownTimeout?: number;
    /** on SIGTERM / SIGINT / SIGHUP flush queued events; when no other listener exists the signal is re-raised so
     * the process still dies with the default exit status. Default true (with captureUnhandled) */
    flushOnSignals?: boolean;
    /** flush when stdin ends (stdio MCP servers: the client closes stdin before it kills the server). Default false */
    flushOnStdinClose?: boolean;
    serverName?: string | false;
    onFatalError?: (err: unknown) => void;
};
export declare function addContextLines(frames: Frame[], n?: number): void;
export declare function httpSender(o: {
    host: string;
    key: string;
}): (body: string | Uint8Array, gz: boolean) => Promise<SendResult>;
export declare function init(o: NodeOptions): Client;
/** compiled binary: relative source paths from the embedded map are app code (node_modules/ and node: are not) */
export declare function markCompiledFrames(frames: Frame[]): void;
export declare const getGlobalScope: () => Scope;
export declare const getIsolationScope: () => Scope;
export declare const getCurrentScope: () => Scope;
/** fork the isolation scope (one per request) and run fn inside it */
export declare function withIsolationScope<T>(fn: (s: Scope) => T): T;
/** a child scope for the duration of fn (tags/context set on it only apply to captures inside fn) */
export declare function withScope<T>(fn: (s: Scope) => T): T;
export declare const setTag: (k: string, v: unknown) => void;
export declare const setTags: (t: Dict) => void;
export declare const setContext: (k: string, v: Dict | null) => void;
export declare const setExtra: (k: string, v: unknown) => void;
export declare const setUser: (u: User | null) => void;
export declare const addAttachment: (a: Parameters<Scope["addAttachment"]>[0]) => void;
export declare const addBreadcrumb: (b: Breadcrumb) => void;
/** captureException(err, hint) or captureException(err, distinctId, props) */
export declare function captureException(err: unknown, hintOrDistinct?: Hint | string, props?: Dict): string | undefined;
export declare const captureMessage: (msg: string, levelOrHint?: Level | Hint) => string | undefined;
export declare const ai: {
    capture: (props: AIProps) => string | undefined;
};
export declare const getClient: () => Client | undefined;
export declare const isEnabled: () => boolean;
export declare const flush: (timeout?: number) => Promise<boolean>;
export declare function close(timeout?: number): Promise<boolean>;
/** flush, then process.exit(code): use instead of process.exit() in stdio servers / CLIs (exit can't wait) */
export declare function flushAndExit(code?: number, timeout?: number): Promise<never>;
export declare const shutdown: typeof close;
/** watch.log.info("msg", { attrs }) → log items with release/environment/service and the scope user as distinct_id */
export declare const log: import("./core/logs.js").LogApi;
/** check-ins around fn: in_progress, then ok/error with duration; rethrows; returns fn's result */
export declare const withMonitor: <T>(slug: string, fn: () => T | Promise<T>, schedule?: MonitorSchedule, o?: MonitorOptions) => Promise<T>;
type FetchHandler<A extends unknown[]> = (req: Request, ...rest: A) => Response | Promise<Response> | undefined | Promise<Response | undefined>;
/** per-request isolation scope + capture of thrown errors (rethrown) for any fetch-style handler */
export declare function wrapHandler<A extends unknown[]>(fn: FetchHandler<A>): FetchHandler<A>;
type ExpressReq = {
    method: string;
    originalUrl?: string;
    url: string;
    protocol?: string;
    headers: Record<string, string | string[] | undefined>;
    get?(h: string): string | undefined;
};
type ExpressRes = {
    statusCode?: number;
    headersSent?: boolean;
};
/** Express: `app.use(watch.expressRequestHandler())` first: one isolation scope per request (tags/user set in handlers stay per request) */
export declare function expressRequestHandler(): (req: ExpressReq, _res: ExpressRes, next: (e?: unknown) => void) => void;
/** Express: `app.use(watch.expressErrorHandler())` after all routes, before your own error handlers: captures, then next(err) */
export declare function expressErrorHandler(o?: {
    shouldHandle?: (err: unknown) => boolean;
}): (err: unknown, req: ExpressReq, _res: ExpressRes, next: (e?: unknown) => void) => void;
type HonoCtx = {
    req: {
        raw: Request;
    };
    error?: unknown;
};
/** Hono on Bun/Node: `app.use(watch.honoMiddleware())`: isolation scope per request + capture of handler errors
 * (Hono catches them into c.error before app.onError answers, so the response is unchanged) */
export declare function honoMiddleware(): (c: HonoCtx, next: () => Promise<void>) => Promise<void>;
type ServeOptions = {
    fetch?: FetchHandler<unknown[]>;
    routes?: Record<string, unknown>;
    [k: string]: unknown;
};
/** wrap Bun.serve options: fetch and every function route get an isolation scope + error capture */
export declare function wrapServeOptions<T extends ServeOptions>(o: T): T;
/** Bun.serve with instrumentation (also re-wraps on server.reload) */
export declare function serve<T extends ServeOptions>(o: T): {
    reload(o: unknown): void;
};
type CaptureObj = {
    distinctId: string;
    event: string;
    properties?: Dict;
    groups?: Record<string, string | number>;
    timestamp?: Date | string | number;
    uuid?: string;
    $set?: Dict;
    $set_once?: Dict;
};
/** capture(distinctId, event, props?, {groups, timestamp}) or capture({distinctId, event, properties, groups}) */
export declare function capture(a: string | CaptureObj, event?: string, props?: Dict, o?: Omit<CaptureObj, "distinctId" | "event" | "properties">): string | undefined;
/** `$feedback` event (docs/FEEDBACK.md) for distinctId; undefined when kind is invalid */
export declare function feedback(f: Feedback & {
    distinctId?: string;
}, o?: {
    timestamp?: Date | string | number;
    groups?: Record<string, string | number>;
}): string | undefined;
export declare function captureImmediate(...a: Parameters<typeof capture>): Promise<string | undefined>;
/** person properties for distinctId; with `anonDistinctId` also joins that anonymous id's person into distinctId's
 * ($identify semantics: never merges two identified persons, unlike alias) */
export declare function identify(a: string | {
    distinctId: string;
    anonDistinctId?: string;
    properties?: Dict;
}, $set?: Dict, $setOnce?: Dict): void;
/** merge `alias` into `distinctId` ($create_alias) */
export declare function alias(a: string | {
    distinctId: string;
    alias: string;
}, aliasId?: string): void;
export declare function groupIdentify(a: string | {
    groupType: string;
    groupKey: string | number;
    properties?: Dict;
    distinctId?: string;
}, key?: string | number, props?: Dict): void;
export declare const register: (p: Dict) => void;
export declare const unregister: (k: string) => void;
export { requestInfo, Scope };
export type { Breadcrumb, Hint, Level, User };
export { FEEDBACK_EVENT, FEEDBACK_KINDS, FEEDBACK_TEXT_MAX, feedbackProps } from "./core/feedback.js";
export type { Feedback, FeedbackKind } from "./core/feedback.js";
