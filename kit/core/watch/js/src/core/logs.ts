// Logs + cron monitors (docs/LOGS-CRONS.md): level API, a util.format-lite for console args, console capture
// (original output kept, recursion-guarded, "[watch]" SDK output never shipped) and check-in item shapes.
import { normalize, type Dict } from "./util.js"

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal"
export const LOG_LEVELS: LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"]
export type LogApi = Record<LogLevel, (message: unknown, attributes?: Dict) => void>
export type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug"
export type LogOptions = {
  /** also ship console.log/info/warn/error/debug as log items (node, worker) */
  console?: boolean
  /** console methods to capture. Default all five */
  levels?: ConsoleMethod[]
  /** log buffer: ms between sends (default 5000) and max buffered items (default 50) */
  flushInterval?: number
  flushAt?: number
}

export const logApi = (emit: (level: LogLevel, message: unknown, attributes?: Dict) => void): LogApi =>
  Object.fromEntries(LOG_LEVELS.map((l) => [l, (m: unknown, a?: Dict) => { try { emit(l, m, a) } catch { /* */ } }])) as LogApi

const show = (v: unknown): string => {
  if (typeof v === "string") return v
  if (v instanceof Error) return v.stack ?? `${v.name}: ${v.message}`
  if (v && (typeof v === "object" || typeof v === "function")) {
    const n = normalize(v, 4, false)
    return typeof n === "string" ? n : JSON.stringify(n)
  }
  return typeof v === "bigint" ? `${v}n` : String(v)
}

/** util.format-lite: %s %d %i %f %j %o %O %c %% in a leading string, the rest joined with spaces */
export function formatArgs(args: unknown[]): string {
  let i = 0
  const parts: string[] = []
  if (typeof args[0] === "string" && args.length > 1 && args[0].includes("%")) {
    i = 1
    parts.push(args[0].replace(/%([sdifjoOc%])/g, (m, c: string) => {
      if (c === "%") return "%"
      if (i >= args.length) return m
      const v = args[i++]
      if (c === "c") return ""
      if (c === "d" || c === "i" || c === "f") {
        if (typeof v === "bigint") return `${v}n`
        if (typeof v === "symbol") return "NaN"
        return String(c === "d" ? Number(v) : c === "i" ? parseInt(String(v)) : parseFloat(String(v)))
      }
      if (c === "j") { try { return JSON.stringify(v) ?? "undefined" } catch { return "[Circular]" } }
      return show(v)
    }))
  }
  for (; i < args.length; i++) parts.push(show(args[i]))
  const s = parts.join(" ")
  return s.length > 8192 ? s.slice(0, 8192) + "…" : s
}

const CONSOLE_LEVEL: Record<ConsoleMethod, LogLevel> = { log: "info", info: "info", warn: "warn", error: "error", debug: "debug" }
let busy = false
/** wrap console methods to also emit log items; returns the uninstaller */
export function captureConsole(emit: (level: LogLevel, message: string) => void, methods?: ConsoleMethod[]): () => void {
  const con = globalThis.console as unknown as Record<string, (...a: unknown[]) => void>
  const saved: [string, (...a: unknown[]) => void, (...a: unknown[]) => void][] = []
  for (const m of methods ?? (Object.keys(CONSOLE_LEVEL) as ConsoleMethod[])) {
    const orig = con?.[m]
    if (typeof orig !== "function" || !(m in CONSOLE_LEVEL)) continue
    const wrapped = function (this: unknown, ...args: unknown[]) {
      if (busy) return orig.apply(con, args) // console used while we ship (or by the original itself): print only
      busy = true
      try {
        orig.apply(con, args)
        if (!(typeof args[0] === "string" && args[0].startsWith("[watch]"))) emit(CONSOLE_LEVEL[m], formatArgs(args))
      } catch { /* */ } finally { busy = false }
    }
    con[m] = wrapped
    saved.push([m, orig, wrapped])
  }
  return () => { for (const [m, orig, wrapped] of saved) if (con[m] === wrapped) con[m] = orig }
}

// ------------------------------------------------------------------ cron monitors
export type MonitorSchedule = string | { crontab: string } | { interval: number; unit: "minute" | "hour" | "day" | "week" | "month" }
/** minutes for margin/max_runtime, IANA timezone */
export type MonitorOptions = { checkin_margin?: number; max_runtime?: number; timezone?: string }
export const monitorConfig = (schedule?: MonitorSchedule, o: MonitorOptions = {}): Dict => {
  const c: Dict = {}
  if (schedule) c.schedule = typeof schedule === "string" ? { crontab: schedule } : { ...schedule }
  if (o.checkin_margin != null) c.checkin_margin = o.checkin_margin
  if (o.max_runtime != null) c.max_runtime = o.max_runtime
  if (o.timezone) c.timezone = o.timezone
  return c
}
