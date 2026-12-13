import { normalizeDebugId } from "./core/util.js";
export { normalizeDebugId };
export declare function stringToUUID(s: string): string;
export declare const snippet: (id: string) => string;
export declare function findMap(jsPath: string, code: string): string | null;
/** Inject (idempotent): snippet as the first statement, `//# debugId=` at the end, debug_id/debugId in the map.
 * The snippet goes on its own line, so the map only needs one empty line added at the same place. */
export declare function injectFile(jsPath: string): {
    debugId: string;
    map: string | null;
    changed: boolean;
};
export declare function walk(dir: string, test: (p: string) => boolean, depth?: number): string[];
export declare const isJs: (p: string) => boolean;
export declare function injectDir(dir: string): {
    debugId: string;
    map: string | null;
    changed: boolean;
    file: string;
}[];
export type UploadOpts = {
    url: string;
    token: string;
    project: string;
    release?: string;
    fetch?: typeof fetch;
};
/** Origin for artefact uploads: WATCH_UPLOAD_URL when set, else the configured url. Uploads are big one-shot bodies;
 * a deploy host whose API origin is a slow private link (reads are small) can send them through the public HTTPS
 * ingest origin instead, which takes the body at full speed. */
export declare const uploadOrigin: (url: string, env?: Record<string, string | undefined>) => string;
export declare function uploadArtifact(o: UploadOpts, params: Record<string, string>, body: Uint8Array | string): Promise<{
    ok: boolean;
    status: number;
    text: string;
}>;
/** A failure worth asking again: no answer (connection reset, timeout, DNS), 408, 429 or a server error. */
export declare const retryableStatus: (status: number) => boolean;
export type RetryOpts = {
    /** Pauses before attempts 2, 3, ... (default 1, 2, 4, 8 s; a random 0-50% is added to each). */
    delaysMs?: number[];
    sleep?: (ms: number) => Promise<void>;
    log?: (s: string) => void;
};
export declare const UPLOAD_RETRY_DELAYS_MS: number[];
/** `uploadArtifact` that asks again with backoff when the answer is retryable (a busy server resets connections or
 * answers 503 under load). Never throws: a network error is `status 0`. `retries` = attempts beyond the first. */
export declare function uploadArtifactWithRetry(o: UploadOpts & {
    retry?: RetryOpts;
}, params: Record<string, string>, body: Uint8Array | string, label?: string): Promise<{
    ok: boolean;
    status: number;
    text: string;
    retries: number;
}>;
/** Upload every *.map under dir: by debug id when the map has one, else by release + `~/<path>`.
 * `concurrency` maps at once (default 4: big maps in parallel are what makes a loaded server reset connections),
 * each retried with backoff on a network error, 408, 429 or 5xx. */
export declare function uploadDir(dir: string, o: UploadOpts & {
    deleteAfter?: boolean;
    maps?: string[];
    log?: (s: string) => void;
    concurrency?: number;
    retry?: RetryOpts;
}): Promise<{
    uploaded: number;
    skipped: number;
    failed: string[];
    retries: number;
}>;
