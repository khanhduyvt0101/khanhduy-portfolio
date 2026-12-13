#!/usr/bin/env node
import { parseDwarfdump } from "./dsym.js";
export { parseDwarfdump };
export declare function parseArgs(argv: string[]): {
    pos: string[];
    flags: Record<string, string | true>;
};
type Cfg = {
    url: string;
    token: string;
    project: string;
};
export type SymModule = {
    os: string;
    arch: string;
    debugId: string;
    debugFile: string;
    codeId?: string;
    codeFile?: string;
};
/** first line `MODULE os arch DEBUGID debug_file`, then optional `INFO CODE_ID ID [CODEFILE]` */
export declare function parseSymModule(text: string): SymModule | null;
type BinKind = "macho" | "fat" | "elf" | "pe";
/** native binary kind by magic bytes */
export declare function binaryKind(path: string): BinKind | null;
/** .sym files and native binaries under the given paths (folders recurse; symlinks are not followed) */
export declare function collectBreakpad(paths: string[]): {
    syms: string[];
    bins: string[];
    errors: string[];
};
/** --dump-syms, then WATCH_DUMP_SYMS, then dump_syms on PATH */
export declare function findDumpSyms(flag?: string, env?: Record<string, string | undefined>): string | undefined;
type Run = (bin: string, args: string[]) => string;
/** dump_syms output for a binary: one text per arch for universal Mach-O; uses X.dSYM next to it when present */
export declare function dumpBinary(bin: string, dumpSyms: string, arch?: string, run?: Run): {
    arch?: string;
    text: string;
}[];
export declare function breakpadUpload(paths: string[], c: Cfg & {
    fetch?: typeof fetch;
}, o: {
    dumpSyms?: string;
    arch?: string;
    run?: Run;
}, log: (s: string) => void): Promise<{
    uploaded: number;
    skipped: number;
    failed: number;
}>;
export declare function main(argv: string[], log?: (s: string) => void): Promise<number>;
