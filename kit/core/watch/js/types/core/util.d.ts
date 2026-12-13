export type Dict = Record<string, unknown>;
/** SDK version ($lib_version, batch sdk.version): generated from package.json at build time */
export { VERSION } from "./version.js";
/** Canonical debug id: lowercase dashed UUID. Bun writes 32 hex digits without dashes, often uppercase
 * (`bun build --sourcemap`, also --compile); the injector, the runtime and the uploader all go through this,
 * and the server applies the same rule, so a source map is found by debug id alone. Other strings: lowercased. */
export declare function normalizeDebugId(id: unknown): string | undefined;
/** service id (docs/SERVICES.md): lowercase, trimmed, [^a-z0-9-] -> "-", max 63 chars; empty -> undefined */
export declare function normalizeService(v: unknown): string | undefined;
export declare const isObj: (v: unknown) => v is Dict;
export declare const now: () => number;
export declare const iso: (t?: number) => string;
export declare function uuidv7(t?: number): string;
export declare const isDeniedKey: (k: string) => boolean;
export declare function normalize(v: unknown, depth?: number, scrub?: boolean, seen?: unknown[]): unknown;
export type Pattern = string | RegExp;
export declare const matches: (s: string, pats: Pattern[] | undefined, exact?: boolean) => boolean;
export declare function toBase64(data: Uint8Array | ArrayBuffer | string): string;
export declare const safe: <A extends unknown[], R>(fn: (...a: A) => R, fallback?: R) => (...a: A) => R;
export declare class Bucket {
    private cap;
    private refill;
    private perMs;
    private tokens;
    private at;
    constructor(cap?: number, refill?: number, perMs?: number);
    take(t?: number): boolean;
}
export declare function scrubUrl(u: string): string;
export declare function requestInfo(req: {
    method: string;
    url: string;
    headers: {
        forEach(cb: (v: string, k: string) => void): void;
    };
}): Dict;
