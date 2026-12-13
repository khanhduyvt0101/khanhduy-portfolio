export type DsymTarget = {
    url: string;
    token: string;
    project: string;
};
/** runs a tool and returns stdout (injectable for tests) */
export type DsymRun = (cmd: string, args: string[]) => string;
/** dwarfdump --uuid output → [{uuid, arch, file}] */
export declare function parseDwarfdump(out: string): {
    uuid: string;
    arch: string;
    file: string;
}[];
/** every *.dSYM bundle under dir (not descending into dSYMs, dot dirs or node_modules) */
export declare function findDsyms(dir: string, depth?: number): string[];
/** Upload a .dSYM or every .dSYM under a folder; returns the number of slices uploaded. Throws on the first failure. */
export declare function dsymUpload(path: string, c: DsymTarget, log: (s: string) => void, run?: DsymRun): Promise<number>;
