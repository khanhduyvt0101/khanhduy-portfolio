import { Client, Scope, type Breadcrumb, type CoreOptions, type Hint, type Level, type User } from "../core/client.js";
import { type Feedback } from "../core/feedback.js";
import type { Item } from "../core/transport.js";
import { type Dict } from "../core/util.js";
import { describeEl } from "./instrument.js";
export type ReplayOptions = {
    /** privacy profile. "open" (default): only passwords, one-time codes, card fields and [data-watch-mask] are
     * masked. "mask-all": every text, input value and image/media element is masked. [data-watch-mask] / [data-watch-block]
     * markers work in both; `maskTextSelector`, `blockSelector`, `maskInputSelector` only add to the profile (tighten). */
    profile?: ReplayProfile;
    sampleRate?: number;
    maskTextSelector?: string;
    blockSelector?: string;
    /** mask every input value (always true in the "mask-all" profile) */
    maskAllInputs?: boolean;
    /** extra CSS selector whose inputs are masked in addition to the sensitive defaults */
    maskInputSelector?: string;
    /** rrweb custom events (type 5) added right after every full snapshot (Electron tags the renderer this way) */
    customEvents?: {
        tag: string;
        payload: unknown;
    }[] | (() => {
        tag: string;
        payload: unknown;
    }[]);
    [k: string]: unknown;
};
/** session replay privacy profiles (see ReplayOptions.profile) */
export type ReplayProfile = "mask-all" | "open";
/** web vitals (docs/HEATMAPS.md, appendix): one `$web_vitals` event per page view, sampled per page view */
export type WebVitalsOptions = {
    sampleRate?: number;
};
/** heatmaps (docs/HEATMAPS.md): clicks, rage clicks, dead clicks as `$$heatmap` events */
export type HeatmapOptions = {
    /** how often buffered points are sent (default 5000 ms; also sent when the page is hidden) */
    flushIntervalMs?: number;
    /** 3+ clicks within 1 s within 30 px add a `rageclick` point (default true) */
    rageClicks?: boolean;
    /** clicks with no DOM mutation, scroll, selection or navigation within 2.5 s add a `deadclick` point (default true) */
    deadClicks?: boolean;
};
/** a page view as seen by the lazy modules */
export type PageviewInfo = {
    id: string;
    path: string;
    url: string;
    at: number;
};
/** what the lazy vitals / heatmaps chunks may use of the SDK */
export interface ModuleHost {
    readonly opts: {
        debug?: boolean;
    };
    capture(name: string, props?: Dict): string | undefined;
    /** called on every $pageview (SPA navigations too) before it is captured: (previous page view, next page view) */
    onPageview(cb: (prev: PageviewInfo | undefined, next: PageviewInfo) => void): void;
    /** called when the page is hidden or unloaded, right before the queue is flushed (beacon) */
    onHide(cb: () => void): void;
    currentPageview(): PageviewInfo | undefined;
}
type Scroll = {
    maxY: number;
    lastY: number;
    maxH: number;
    maxCY: number;
    lastCY: number;
    maxCH: number;
};
/** `$prev_pageview_*` scroll depth props (percentages are fractions 0..1, 1 when nothing scrolls) */
export declare function scrollProps(s: Scroll): Dict;
export type BrowserOptions = CoreOptions & {
    persistence?: "localStorage+cookie" | "localStorage" | "cookie" | "sessionStorage" | "memory";
    crossSubdomainCookie?: boolean;
    bootstrap?: {
        distinctID?: string;
        isIdentifiedID?: boolean;
    };
    /** "history_change" (default): initial + SPA navigations; true: initial only; false: off */
    capturePageview?: boolean | "history_change";
    capturePageleave?: boolean;
    autocapture?: boolean;
    rageclick?: boolean;
    /** window.onerror + onunhandledrejection */
    captureErrors?: boolean;
    breadcrumbs?: false | {
        console?: boolean;
        fetch?: boolean;
        xhr?: boolean;
        history?: boolean;
        dom?: boolean;
    };
    sessionIdleTimeoutSeconds?: number;
    optOutByDefault?: boolean;
    /** browser Do Not Track (navigator.doNotTrack = "1") counts as opted out (default false) */
    respectDnt?: boolean;
    /** Global Privacy Control (navigator.globalPrivacyControl = true) counts as opted out (default true). A privacy
     * signal wins over a stored opt-in and is checked before anything is stored: no id, cookie or replay. */
    respectGpc?: boolean;
    errorsIgnoreConsent?: boolean;
    replay?: boolean | ReplayOptions;
    /** Core Web Vitals (LCP, INP, CLS, FCP, TTFB with attribution) as one `$web_vitals` event per page view; default on.
     * Loaded lazily (web-vitals, Apache-2.0) after init, so the core bundle does not carry it. */
    webVitals?: boolean | WebVitalsOptions;
    /** click / rage click / dead click heatmaps as `$$heatmap` events; default on, loaded lazily after init.
     * Scroll depth (`$prev_pageview_*` on $pageview / $pageleave) is always on with pageviews. */
    heatmaps?: boolean | HeatmapOptions;
    /** analytics counterpart of beforeSend: return null to drop */
    beforeCapture?: (item: Item) => Item | null | undefined;
    loaded?: (w: BrowserWatch) => void;
};
/** URL params copied as campaign props */
export declare const CAMPAIGN_PARAMS: string[];
/** $session_entry_* (url, pathname, host, referrer, referring domain, campaign params) for the page that started a session */
export declare function sessionEntryProps(url: string, ref: string): Dict;
/** $initial_* person props (set once) from the first-touch referrer + url */
export declare function initialPersonProps(i: {
    r: string;
    u: string;
}): Dict;
export declare function elementsChain(target: Element): string;
export declare class BrowserWatch implements ModuleHost {
    client?: Client;
    /** log.info("msg", attrs): log items with distinct/session ids */
    readonly log: import("../core/logs.js").LogApi;
    opts: BrowserOptions;
    globalScope: Scope;
    private stack;
    private store;
    /** the configured persistence; `store` is a memory store while this browser is opted out */
    private persist;
    /** this page's opt-out ("0") / opt-in ("1") call, authoritative for this page even if storing it failed */
    private choice?;
    private st;
    private ckey;
    private sessionProps;
    private pv?;
    private pvCbs;
    private hideCbs;
    private sc;
    private scrollQueued;
    private modules;
    private nativeFetch?;
    private keepaliveBytes;
    private keepaliveCount;
    private sessionCbs;
    private replay?;
    private clicks;
    private lastActivity;
    private initialSent;
    init(opts: BrowserOptions): this;
    private load;
    private save;
    /** [session_id, window_id]; rotates after idle timeout (30 min) or 24 h. readOnly calls don't extend it */
    session(readOnly?: boolean): [string, string];
    /** Passive replay reads neither create nor rotate an expired session. */
    session(readOnly: true, rotate: false): [string, string] | null;
    onSession(cb: (sid: string, wid: string) => void): void;
    private activity;
    private decorate;
    /** entry props of the current session: computed on the session's first event, persisted so every tab and every
     *  later page of the session carries the same entry url/referrer/UTM */
    private entryProps;
    private autoProps;
    capture(name: string, props?: Dict, opts?: {
        timestamp?: Date | number | string;
        send_instantly?: boolean;
        $set?: Dict;
        $set_once?: Dict;
    }): string | undefined;
    /** headless feedback (docs/FEEDBACK.md): captures `$feedback` with kind/rating/reason/text + context ids; carries the
     * current session/window id like every capture. Returns the event uuid, undefined when kind is invalid. */
    feedback(f: Feedback, opts?: {
        timestamp?: Date | number | string;
        send_instantly?: boolean;
    }): string | undefined;
    private item;
    identify(id?: string | number, $set?: Dict, $setOnce?: Dict): void;
    setPersonProperties($set?: Dict, $setOnce?: Dict): void;
    alias(alias: string, original?: string): void;
    group(type: string, key: string | number, props?: Dict): void;
    resetGroups(): void;
    register(props: Dict): void;
    register_once(props: Dict, defaultValue?: unknown): void;
    register_for_session(props: Dict): void;
    unregister(k: string): void;
    unregister_for_session(k: string): void;
    get_property(k: string): unknown;
    get_distinct_id(): string;
    getDeviceId(): string;
    getSessionId(): string;
    getWindowId(): string;
    /** new anonymous id, new session, super props and groups cleared; device id kept unless all; consent kept */
    reset(all?: boolean): void;
    private consentKey;
    /** a browser privacy signal is on: Global Privacy Control (unless respectGpc is false) or Do Not Track (respectDnt) */
    privacySignal(): boolean;
    hasOptedOut(): boolean;
    optOut(): void;
    optIn(): void;
    opt_out_capturing(): void;
    opt_in_capturing(): void;
    has_opted_out_capturing(): boolean;
    pageview(props?: Dict): void;
    private autocapture;
    private rage;
    captureException(err: unknown, hint?: Hint): string | undefined;
    captureMessage(msg: string, levelOrHint?: Level | Hint): string | undefined;
    addBreadcrumb(b: Breadcrumb): void;
    setUser(u: User | null): void;
    setTag(k: string, v: unknown): void;
    setTags(t: Dict): void;
    setContext(k: string, v: Dict | null): void;
    setExtra(k: string, v: unknown): void;
    getScope(): Scope;
    withScope<T>(fn: (s: Scope) => T): T;
    isEnabled(): boolean;
    setEnabled(on: boolean): void;
    flush(timeout?: number): Promise<boolean>;
    private send;
    /** page is going away: $pageleave, then everything queued as plain JSON via sendBeacon (split under 64 KB).
     * Replay chunks go out in pieces under 60 KB (keepalive fetch within the shared budget, else sendBeacon, else a
     * plain fetch): a chunk too big for one beacon used to be dropped, so a quick bounce lost its full snapshot. */
    unload(leave?: boolean): void;
    /** strictly increasing ts for replay chunks: the server orders a session's chunks by (ts, arrival) */
    private lastReplayTs;
    private stampReplay;
    private scrollSoon;
    private scrollTrack;
    /** scroll props of the current page view, measured now (the page may have grown since the last scroll) */
    private scrollNow;
    onPageview(cb: (prev: PageviewInfo | undefined, next: PageviewInfo) => void): void;
    onHide(cb: () => void): void;
    currentPageview(): PageviewInfo | undefined;
    /** loads ./vitals.js and ./heatmaps.js on idle after init (separate chunks for bundlers; web-vitals stays out of the core) */
    private lazyModules;
    private maybeReplay;
    /** for the replay module; `urgent` sends at once (the chunk with a full snapshot) */
    enqueueReplay(seq: number, events: unknown[], sid?: string, wid?: string, urgent?: boolean): void;
}
/** body budget of one unload replay piece (keepalive fetch and sendBeacon both cap at 64 KB) */
export declare const REPLAY_PIECE_BYTES = 60000;
/** UTF-8 byte length without allocating (keepalive and beacon limits are bytes, not UTF-16 units) */
export declare function utf8Len(s: string): number;
/** Split one replay chunk into chunks whose batch body ({v, sdk, sent_at, items: [piece]}) stays under maxBytes, in
 * event order. Each piece is a regular replay chunk for the server (own uuid, first keeps the original; seq*1000+i);
 * `stamp` gives them strictly increasing ts so the stored order is the event order. A single event bigger than the
 * budget becomes a piece of its own. */
export declare function splitReplay(it: Item, maxBytes?: number, stamp?: (t: number) => number): Item[];
export declare const watch: BrowserWatch;
export declare const init: (o: BrowserOptions) => BrowserWatch;
export declare const capture: BrowserWatch["capture"];
export declare const captureException: BrowserWatch["captureException"];
export declare const captureMessage: BrowserWatch["captureMessage"];
export declare const identify: BrowserWatch["identify"];
export declare const feedback: BrowserWatch["feedback"];
export declare const alias: BrowserWatch["alias"];
export declare const reset: BrowserWatch["reset"];
export declare const register: BrowserWatch["register"];
export declare const register_once: BrowserWatch["register_once"];
export declare const unregister: BrowserWatch["unregister"];
export declare const group: BrowserWatch["group"];
export declare const setPersonProperties: BrowserWatch["setPersonProperties"];
export declare const optOut: () => void;
export declare const optIn: () => void;
export declare const hasOptedOut: () => boolean;
export declare const get_distinct_id: () => string;
export declare const getSessionId: () => string;
export declare const addBreadcrumb: BrowserWatch["addBreadcrumb"];
export declare const setUser: BrowserWatch["setUser"];
export declare const setTag: BrowserWatch["setTag"];
export declare const setContext: BrowserWatch["setContext"];
export declare const withScope: BrowserWatch["withScope"];
export declare const flush: (t?: number) => Promise<boolean>;
export declare const log: import("../core/logs.js").LogApi;
export { describeEl, Scope };
export type { Breadcrumb, Hint, Level, User };
export { FEEDBACK_EVENT, FEEDBACK_KINDS, FEEDBACK_TEXT_MAX, feedbackProps } from "../core/feedback.js";
export type { Feedback, FeedbackKind } from "../core/feedback.js";
export default watch;
