import { type ExceptionValue, type Mechanism } from "./event.js";
import { type LogApi, type LogLevel, type LogOptions, type MonitorOptions, type MonitorSchedule } from "./logs.js";
import type { Frame, StackParser } from "./stack.js";
import { Transport, type Item, type Sender, type TransportOptions } from "./transport.js";
import { type Dict, type Pattern } from "./util.js";
export type Level = "fatal" | "error" | "warning" | "log" | "info" | "debug";
export type User = {
    id?: string | number;
    email?: string;
    username?: string;
    [k: string]: unknown;
};
export type Breadcrumb = {
    timestamp?: number;
    type?: string;
    category?: string;
    message?: string;
    level?: Level;
    data?: Dict;
};
export type Attachment = {
    filename?: string;
    name?: string;
    data: string | Uint8Array | ArrayBuffer;
    contentType?: string;
    attachmentType?: string;
};
export declare class Scope {
    tags: Record<string, string>;
    contexts: Dict;
    extra: Dict;
    user: User | null;
    level?: Level;
    fingerprint?: string[];
    breadcrumbs: Breadcrumb[];
    attachments: Attachment[];
    maxBreadcrumbs: number;
    setTag(k: string, v: unknown): this;
    setTags(t: Record<string, unknown>): this;
    setContext(k: string, v: Dict | null): this;
    setExtra(k: string, v: unknown): this;
    setExtras(e: Dict): this;
    setUser(u: User | null): this;
    setLevel(l: Level): this;
    setFingerprint(f: string[]): this;
    addBreadcrumb(b: Breadcrumb, max?: number): this;
    clearBreadcrumbs(): this;
    addAttachment(a: Attachment): this;
    clearAttachments(): this;
    clear(): this;
    clone(): Scope;
}
export type ErrorEvent = Item & {
    level: Level;
    exception?: {
        values: ExceptionValue[];
    };
    logentry?: {
        message: string;
    };
    tags: Record<string, string>;
    contexts: Dict;
    extra: Dict;
    user?: User | null;
    fingerprint?: string[];
    breadcrumbs: Breadcrumb[];
    request?: Dict;
    attachments?: {
        name: string;
        content_type?: string;
        attachment_type?: string;
        data: string;
    }[];
    debug_meta?: {
        images: Dict[];
    };
    distinct_id?: string;
    [k: string]: unknown;
};
export type Hint = {
    level?: Level;
    tags?: Record<string, unknown>;
    extra?: Dict;
    contexts?: Dict;
    user?: User;
    fingerprint?: string[];
    mechanism?: Partial<Mechanism>;
    attachments?: Attachment[];
    distinctId?: string;
    originalException?: unknown;
    captureContext?: (s: Scope) => void;
    syntheticException?: Error;
};
export type CoreOptions = {
    key: string;
    host: string;
    release?: string;
    dist?: string;
    environment?: string;
    /** stable component id (docs/SERVICES.md) on every item: event, error, log, replay, check_in. Unset: the
     * runtime fallback (browser "web", node/bun WATCH_SERVICE or "server", worker "worker", electron "desktop") */
    service?: string;
    logs?: LogOptions;
    enabled?: boolean;
    sampleRate?: number;
    beforeSend?: (event: ErrorEvent, hint: Hint) => ErrorEvent | null | undefined | Promise<ErrorEvent | null | undefined>;
    beforeBreadcrumb?: (b: Breadcrumb, hint?: Dict) => Breadcrumb | null | undefined;
    ignoreErrors?: Pattern[];
    denyUrls?: Pattern[];
    allowUrls?: Pattern[];
    disableErrorDefaults?: boolean;
    maxBreadcrumbs?: number;
    flushInterval?: number;
    flushAt?: number;
    maxQueue?: number;
    /** replace the HTTP sender (tests, Electron renderer IPC) */
    send?: Sender;
    debug?: boolean;
};
export declare const DEFAULT_IGNORE: RegExp[];
export declare const DEFAULT_DENY_URLS: RegExp[];
/**
 * Errors of the browser extension messaging API (chrome/browser.runtime, Safari web extensions). A web page cannot
 * call it, so on a site's own page they come from an installed extension, often with no frame at all (WebKit hides
 * extension frames). Dropped only on pages that are not extension pages (`extensionNoise`) and only while no frame
 * points at a web page script: an extension's own pages still report them.
 */
export declare const EXTENSION_NOISE: RegExp[];
/** EXTENSION_NOISE unless the page itself is an extension page (`chrome-extension:` ...). */
export declare const extensionNoise: (protocol: string | undefined) => RegExp[];
export declare function messagesOf(e: ErrorEvent): string[];
export declare function eventUrl(e: ErrorEvent): string | undefined;
export declare function encodeAttachments(list: Attachment[]): {
    name: string;
    content_type: string;
    attachment_type: string | undefined;
    data: string;
}[];
export type ClientHooks = {
    sdkName: string;
    parser: StackParser;
    platform: string;
    /** scopes merged in order (global → isolation → current) */
    scopes: () => Scope[];
    /** scope that receives breadcrumbs (isolation scope on servers, global in the browser) */
    crumbs: () => Scope;
    /** add ids (distinct/session/device) and runtime context to every item */
    decorate?: (item: Item) => void;
    gzip?: TransportOptions["gzip"];
    send: Sender;
    contexts?: Dict;
    /** source context for frames (Node contextLines) */
    /** runtime noise dropped unless disableErrorDefaults, only when no frame is a web page script (browser: EXTENSION_NOISE) */
    ignore?: RegExp[];
    frameContext?: (frames: Frame[]) => void;
    maxRetries?: number;
    /** service when opts.service is unset (runtime fallback) */
    defaultService?: string;
};
export declare class Client {
    opts: CoreOptions;
    hooks: ClientHooks;
    transport: Transport;
    private last?;
    private bucket;
    private logBuf;
    private logTimer;
    /** log.trace/debug/info/warn/error/fatal(message, attributes?) */
    readonly log: LogApi;
    /** normalised service id put on every item (explicit option, else the runtime fallback) */
    readonly service?: string;
    constructor(opts: CoreOptions, hooks: ClientHooks);
    get enabled(): boolean;
    /** `getClient()?.getOptions().enabled` (Electron crash uploads read it) */
    getOptions(): CoreOptions;
    base(type: string, ts?: Date | number | string): Item;
    enqueue(item: Item, urgent?: boolean): void;
    addBreadcrumb(b: Breadcrumb, hint?: Dict, scope?: Scope): void;
    captureException(err: unknown, hint?: Hint): string | undefined;
    captureMessage(message: string, levelOrHint?: Level | Hint): string | undefined;
    process(ev: ErrorEvent, hint: Hint): string | undefined;
    private dropped;
    emitLog(level: LogLevel | string, message: unknown, attributes?: Dict, fields?: Dict): void;
    /** move buffered logs into the transport queue (and start sending) */
    drainLogs(send?: boolean): void;
    /** items not yet sent (log buffer + transport queue) */
    get pending(): number;
    checkIn(slug: string, status: "in_progress" | "ok" | "error", fields?: Dict): string;
    /** in_progress check-in, run fn, ok/error check-in with duration (s); rethrows, returns fn's result */
    withMonitor<T>(slug: string, fn: () => T | Promise<T>, schedule?: MonitorSchedule, opts?: MonitorOptions): Promise<T>;
    flush(timeout?: number): Promise<boolean>;
    close(timeout?: number): Promise<boolean>;
}
export declare const ingestUrl: (host: string) => string;
