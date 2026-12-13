import { type Dict } from "./util.js";
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export declare const LOG_LEVELS: LogLevel[];
export type LogApi = Record<LogLevel, (message: unknown, attributes?: Dict) => void>;
export type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";
export type LogOptions = {
    /** also ship console.log/info/warn/error/debug as log items (node, worker) */
    console?: boolean;
    /** console methods to capture. Default all five */
    levels?: ConsoleMethod[];
    /** log buffer: ms between sends (default 5000) and max buffered items (default 50) */
    flushInterval?: number;
    flushAt?: number;
};
export declare const logApi: (emit: (level: LogLevel, message: unknown, attributes?: Dict) => void) => LogApi;
/** util.format-lite: %s %d %i %f %j %o %O %c %% in a leading string, the rest joined with spaces */
export declare function formatArgs(args: unknown[]): string;
/** wrap console methods to also emit log items; returns the uninstaller */
export declare function captureConsole(emit: (level: LogLevel, message: string) => void, methods?: ConsoleMethod[]): () => void;
export type MonitorSchedule = string | {
    crontab: string;
} | {
    interval: number;
    unit: "minute" | "hour" | "day" | "week" | "month";
};
/** minutes for margin/max_runtime, IANA timezone */
export type MonitorOptions = {
    checkin_margin?: number;
    max_runtime?: number;
    timezone?: string;
};
export declare const monitorConfig: (schedule?: MonitorSchedule, o?: MonitorOptions) => Dict;
