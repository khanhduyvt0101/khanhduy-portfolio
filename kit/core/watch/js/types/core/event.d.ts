import type { Frame, StackParser } from "./stack.js";
import { type Dict } from "./util.js";
export type Mechanism = {
    type: string;
    handled: boolean;
    synthetic?: boolean;
    exception_id?: number;
    parent_id?: number;
    source?: string;
};
export type ExceptionValue = {
    type: string;
    value: string;
    module?: string;
    mechanism?: Mechanism;
    stacktrace?: {
        frames: Frame[];
    };
};
export declare function describe(v: unknown): string;
export type Built = {
    values: ExceptionValue[];
    extra?: Dict;
    synthetic?: boolean;
};
export declare const noteFetchHost: (err: object, host: string) => void;
/** Adds the host to the reported text of a failed fetch ("Load failed (api.example.com)"); the error itself stays as thrown. */
export declare function nameFetchHost(err: unknown, values: ExceptionValue[] | undefined): void;
export declare function exceptionFrom(input: unknown, parser: StackParser, mechanism: Mechanism, syntheticStack?: Error): Built;
export declare function debugIdMap(parser: StackParser): Map<string, string>;
export declare function applyDebugIds(values: ExceptionValue[], parser: StackParser): {
    type: string;
    code_file: string;
    debug_id: string;
}[];
