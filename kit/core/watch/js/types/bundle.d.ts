export type MapFile = {
    name: string;
    debugId?: string;
    text: string;
};
export type BundleOpts = {
    url: string;
    token: string;
    project: string;
    release: string;
    fetch?: typeof fetch;
    log?: (s: string) => void;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    /** total time for one part, retries included (default 150 s) */
    budgetMs?: number;
    /** pauses between attempts (default 2, 4, 8, 16, 30 s, then 30 s again; +0-25% jitter) */
    delaysMs?: number[];
};
export type BundleResult = {
    ok: boolean;
    maps: number;
    parts: number;
    bytes: number;
    retries: number;
    ms: number;
    error?: string;
    perFile?: boolean;
};
/** Compressed size of one request: Watch takes 20 MB bodies; leave room. */
export declare const PART_BYTES: number;
export declare const BUNDLE_DELAYS_MS: number[];
/** Every *.map under dir: by debug id when it has one, else by `~/<path>` (the release keys it). Not JSON: skipped. */
export declare function collectMaps(dir: string, paths?: string[]): {
    files: MapFile[];
    skipped: string[];
    paths: string[];
};
/** gzip'd parts of at most PART_BYTES each (a single map bigger than that still goes alone). */
export declare function bundleParts(files: MapFile[], release: string, max?: number): Uint8Array[];
export declare const sha256: (b: Uint8Array) => string;
/** Sends the parts, then checks Watch lists every one. Never throws. */
export declare function uploadParts(parts: Uint8Array[], o: BundleOpts): Promise<BundleResult & {
    status: number;
}>;
export declare function uploadBundle(files: MapFile[], o: BundleOpts): Promise<BundleResult>;
type Env = Record<string, string | undefined>;
/** WATCH_SPOOL_DIR, else the host's shared spool when it exists and is writable, else the user's state dir. */
export declare function spoolDir(e?: Env): string;
export type Pending = {
    dir: string;
    project: string;
    release: string;
    url: string;
    created_at: number;
    attempts: number;
    last_error: string;
    parts: string[];
};
export declare function queuePending(parts: Uint8Array[], o: {
    project: string;
    release: string;
    url: string;
    error: string;
}, e?: Env): string;
export declare function listPending(project?: string, e?: Env): Pending[];
/** Runs every executable hook; a failing or slow hook never fails the upload. */
export declare function runHooks(event: "failed" | "healed", project: string, release: string, detail: string, e?: Env, log?: (s: string) => void): void;
/** Retries the spool (all projects, or one). Uses the caller's token (a host-wide `ci` token on the timer). */
export declare function flushPending(o: Omit<BundleOpts, "project" | "release" | "url"> & {
    url?: string;
    project?: string;
    maxAgeDays?: number;
}, e?: Env): Promise<{
    sent: number;
    left: number;
    expired: number;
}>;
export type ShipResult = BundleResult & {
    queued?: string;
};
/** A loopback upload origin is a test's stand-in server: its failures are not queued and tell no one, unless the
 * test points WATCH_SPOOL_DIR / WATCH_UPLOAD_HOOKS_DIR somewhere itself (product tests run on release hosts too). */
export declare function testTarget(url: string, e?: Env): boolean;
/** The release step: upload, else queue + `failed` hook + a warning. Never throws, never blocks the caller. Maps of
 * `paths` are deleted afterwards when `deleteAfter` (they are in the spool when the upload failed). */
export declare function shipSourceMaps(files: MapFile[], o: BundleOpts & {
    queue?: boolean;
    deleteAfter?: boolean;
    paths?: string[];
}, e?: Env): Promise<ShipResult>;
export {};
