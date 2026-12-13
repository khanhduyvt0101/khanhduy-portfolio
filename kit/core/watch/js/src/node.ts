// @kit/watch/node for Bun and Node: errors with per-request isolation scopes (AsyncLocalStorage),
// process handlers (uncaughtException / unhandledRejection: capture, flush, exit like sentry-javascript's
// onuncaughtexception.ts, MIT), context lines from local files, a fetch-handler / Bun.serve wrapper, and
// server-side analytics (explicit distinct_id per call).
import { createTracer as coreTracer, type TraceOptions, type TraceContext } from "./core/tracing.js"
export { parseTraceparent, traceparent } from "./core/tracing.js"
export function createTracer(options: TraceOptions) {
  return coreTracer({ ...options, context: options.context ?? new AsyncLocalStorage<TraceContext>() })
}
export type { Span, TraceContext, TraceOptions, StartSpanOptions } from "./core/tracing.js"
import { AsyncLocalStorage } from "node:async_hooks"
import { readFileSync, statSync } from "node:fs"
import { hostname } from "node:os"
import { Client, ingestUrl, Scope, type Breadcrumb, type CoreOptions, type Hint, type Level, type User } from "./core/client.js"
import { FEEDBACK_EVENT, feedbackProps, type Feedback } from "./core/feedback.js"
import { captureAI, type AIProps } from "./core/ai.js"
import { captureConsole, logApi, type LogLevel, type MonitorOptions, type MonitorSchedule } from "./core/logs.js"
import { serverParser, type Frame } from "./core/stack.js"
import type { Item, SendResult } from "./core/transport.js"
import { isObj, requestInfo, type Dict } from "./core/util.js"

export type NodeOptions = CoreOptions & {
  /** lines of source around each local frame, 0 = off. Default 7 */
  contextLines?: number
  /** process.on('uncaughtException' | 'unhandledRejection'). Default true */
  captureUnhandled?: boolean
  /** "strict" (default): capture, flush, exit(1) when no other listener; "warn": capture + log, keep running */
  unhandledRejection?: "strict" | "warn" | "none"
  /** exit after an uncaught exception even when the app has its own listener. Default false */
  exitEvenIfOtherHandlersAreRegistered?: boolean
  shutdownTimeout?: number
  /** on SIGTERM / SIGINT / SIGHUP flush queued events; when no other listener exists the signal is re-raised so
   * the process still dies with the default exit status. Default true (with captureUnhandled) */
  flushOnSignals?: boolean
  /** flush when stdin ends (stdio MCP servers: the client closes stdin before it kills the server). Default false */
  flushOnStdinClose?: boolean
  serverName?: string | false
  onFatalError?: (err: unknown) => void
}
type Store = { isolation: Scope; stack: Scope[] }

const als = new AsyncLocalStorage<Store>()
const globalScope = new Scope()
let defaultIsolation = new Scope()
let client: Client | undefined
let opts: NodeOptions | undefined
const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined"
// `bun build --compile` binary: modules live under /$bunfs/root (B:/~BUN/root on Windows); with an embedded map
// (--sourcemap) Bun already reports original, relative source paths (src/lib.ts:3:25)
const BUNFS = /^(?:\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/
const isCompiled = isBun && BUNFS.test(String((globalThis as { Bun?: { main?: string } }).Bun?.main ?? ""))
const store = (): Store => als.getStore() ?? { isolation: defaultIsolation, stack: [] }

// ------------------------------------------------------------------ context lines
const files = new Map<string, string[] | null>()
function lines(path: string): string[] | null {
  if (files.has(path)) return files.get(path)!
  let v: string[] | null = null
  try { if (statSync(path).size < 2_000_000) v = readFileSync(path, "utf8").split(/\r?\n/) } catch { v = null }
  files.set(path, v)
  if (files.size > 50) files.delete(files.keys().next().value!)
  return v
}
export function addContextLines(frames: Frame[], n = 7) {
  if (n <= 0) return
  for (const f of frames) {
    const p = f.filename
    if (!p || !f.lineno || f.context_line || !(p.startsWith("/") || /^[A-Z]:[\\/]/.test(p)) || p.includes("/node_modules/") || BUNFS.test(p)) continue
    const src = lines(p)
    if (!src || f.lineno > src.length) continue
    const i = f.lineno - 1
    const cut = (s: string) => (s.length > 300 ? s.slice(0, 300) + "…" : s)
    f.pre_context = src.slice(Math.max(0, i - n), i).map(cut)
    f.context_line = cut(src[i])
    f.post_context = src.slice(i + 1, i + 1 + n).map(cut)
  }
}

// ------------------------------------------------------------------ transport
async function gzip(s: string): Promise<Uint8Array> {
  const B = (globalThis as { Bun?: { gzipSync(d: Uint8Array | string): Uint8Array } }).Bun
  if (B) return B.gzipSync(s)
  const z = await import("node:zlib")
  return new Uint8Array(z.gzipSync(s))
}
export function httpSender(o: { host: string; key: string }) {
  return async (body: string | Uint8Array, gz: boolean): Promise<SendResult> => {
    const r = await fetch(ingestUrl(o.host), {
      method: "POST", body: body as BodyInit, signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${o.key}`, "content-type": "application/json", ...(gz ? { "content-encoding": "gzip" } : {}) },
    })
    await r.arrayBuffer().catch(() => null)
    return { status: r.status, retryAfter: r.headers.get("retry-after") }
  }
}

// ------------------------------------------------------------------ init + process handlers
let restoreConsole: (() => void) | undefined
export function init(o: NodeOptions): Client {
  if (client) { client.opts.enabled = false; client.transport.stop() }
  restoreConsole?.(); restoreConsole = undefined
  opts = o
  const proc = (globalThis as { process?: NodeJS.Process }).process
  client = new Client(o, {
    sdkName: isBun ? "watch.bun" : "watch.node", parser: serverParser, platform: "node",
    scopes: () => { const s = store(); return [globalScope, s.isolation, ...s.stack] },
    crumbs: () => store().isolation,
    send: httpSender(o), gzip, maxRetries: 3, defaultService: proc?.env?.WATCH_SERVICE || "server",
    contexts: {
      runtime: { name: isBun ? "bun" : "node", version: isBun ? (globalThis as unknown as { Bun: { version: string } }).Bun.version : proc?.versions?.node, ...(isCompiled ? { compiled: true } : {}) },
      os: { name: proc?.platform }, ...(o.serverName === false ? {} : { server: { name: o.serverName ?? safeHost() } }),
    },
    frameContext: (fs) => { if (isCompiled) markCompiledFrames(fs); addContextLines(fs, o.contextLines ?? 7) },
  })
  if (o.flushInterval == null) client.transport.o.flushInterval = 10_000
  if (o.flushAt == null) client.transport.o.flushAt = 20
  if (o.captureUnhandled !== false && proc?.on) installProcessHandlers(proc)
  if (o.logs?.console) restoreConsole = captureConsole((l, m) => client?.emitLog(l, m, undefined, { logger: "console" }), o.logs.levels)
  return client
}
/** compiled binary: relative source paths from the embedded map are app code (node_modules/ and node: are not) */
export function markCompiledFrames(frames: Frame[]) {
  for (const f of frames) {
    const p = f.filename ?? ""
    if (p && !p.startsWith("node:") && !p.includes("node_modules/") && (BUNFS.test(p) || (!p.startsWith("/") && !/^[a-z][\w+.-]*:/i.test(p) && p !== "native" && !p.startsWith("<")))) f.in_app = true
  }
}
const safeHost = () => { try { return hostname() } catch { return undefined } }

let installed = false
let shuttingDown = false
type Marked = ((...a: unknown[]) => void) & { _watch?: boolean }
function installProcessHandlers(proc: NodeJS.Process) {
  if (installed) return
  installed = true
  const exit = (err: unknown) => {
    if (shuttingDown) return
    shuttingDown = true
    try { opts?.onFatalError ? opts.onFatalError(err) : console.error(err) } catch { /* */ }
    const t = opts?.shutdownTimeout ?? 2000
    void (client?.flush(t) ?? Promise.resolve(true)).finally(() => proc.exit(1))
  }
  const others = (ev: string) => proc.listeners(ev as "exit").filter((l) => !(l as Marked)._watch && l.name !== "domainUncaughtExceptionClear").length
  const onUncaught: Marked = (err: unknown) => {
    if (shuttingDown) { try { console.error(err) } catch { /* */ } proc.exit(1); return }
    client?.captureException(err, { mechanism: { type: "onuncaughtexception", handled: false }, level: "fatal" })
    if (others("uncaughtException") === 0 || opts?.exitEvenIfOtherHandlersAreRegistered) exit(err)
  }
  onUncaught._watch = true
  const onRejection: Marked = (reason: unknown) => {
    const mode = opts?.unhandledRejection ?? "strict"
    if (mode === "none") return
    const name = (reason as { name?: string })?.name
    if (name === "AbortError" || name === "AI_NoOutputGeneratedError") return
    const strict = mode === "strict" && others("unhandledRejection") === 0
    client?.captureException(reason, { mechanism: { type: "onunhandledrejection", handled: false }, level: strict ? "fatal" : "error" })
    if (strict) exit(reason)
    else try { console.warn("[watch] unhandled promise rejection:", reason) } catch { /* */ }
  }
  onRejection._watch = true
  proc.on("uncaughtException", onUncaught)
  proc.on("unhandledRejection", onRejection)
  let flushed = false
  proc.on("beforeExit", () => { if (!flushed && client?.pending) { flushed = true; void client.flush(opts?.shutdownTimeout ?? 2000) } })
  if (opts?.flushOnSignals !== false) {
    const sigs: NodeJS.Signals[] = proc.platform === "win32" ? ["SIGTERM", "SIGINT"] : ["SIGTERM", "SIGINT", "SIGHUP"]
    for (const sig of sigs) {
      const onSignal: Marked = () => {
        const alone = proc.listeners(sig).every((l) => (l as Marked)._watch)
        void (client?.flush(opts?.shutdownTimeout ?? 2000) ?? Promise.resolve(true)).finally(() => {
          if (!alone) return // the app handles the signal (and decides when to exit)
          proc.removeListener(sig, onSignal)
          try { proc.kill(proc.pid, sig) } catch { proc.exit(128 + (sig === "SIGINT" ? 2 : sig === "SIGHUP" ? 1 : 15)) }
        })
      }
      onSignal._watch = true
      try { proc.on(sig, onSignal) } catch { /* signal not supported here */ }
    }
  }
  if (opts?.flushOnStdinClose) {
    const onEnd = () => { void client?.flush(opts?.shutdownTimeout ?? 2000) }
    try { proc.stdin.once("end", onEnd); proc.stdin.once("close", onEnd) } catch { /* no stdin */ }
  }
}

// ------------------------------------------------------------------ scopes
export const getGlobalScope = () => globalScope
export const getIsolationScope = () => store().isolation
export const getCurrentScope = () => { const s = store(); return s.stack[s.stack.length - 1] ?? s.isolation }
/** fork the isolation scope (one per request) and run fn inside it */
export function withIsolationScope<T>(fn: (s: Scope) => T): T {
  const iso = store().isolation.clone()
  return als.run({ isolation: iso, stack: [] }, () => fn(iso))
}
/** a child scope for the duration of fn (tags/context set on it only apply to captures inside fn) */
export function withScope<T>(fn: (s: Scope) => T): T {
  const cur = store()
  const s = new Scope()
  return als.run({ isolation: cur.isolation, stack: [...cur.stack, s] }, () => fn(s))
}
export const setTag = (k: string, v: unknown) => { getIsolationScope().setTag(k, v) }
export const setTags = (t: Dict) => { getIsolationScope().setTags(t) }
export const setContext = (k: string, v: Dict | null) => { getIsolationScope().setContext(k, v) }
export const setExtra = (k: string, v: unknown) => { getIsolationScope().setExtra(k, v) }
export const setUser = (u: User | null) => { getIsolationScope().setUser(u) }
export const addAttachment = (a: Parameters<Scope["addAttachment"]>[0]) => { getIsolationScope().addAttachment(a) }
export const addBreadcrumb = (b: Breadcrumb) => { client?.addBreadcrumb(b) }

// ------------------------------------------------------------------ errors
/** captureException(err, hint) or captureException(err, distinctId, props) */
export function captureException(err: unknown, hintOrDistinct?: Hint | string, props?: Dict): string | undefined {
  if (!client) return
  if (typeof hintOrDistinct === "string") return client.captureException(err, { distinctId: hintOrDistinct, extra: props })
  return client.captureException(err, hintOrDistinct)
}
export const captureMessage = (msg: string, levelOrHint?: Level | Hint) => client?.captureMessage(msg, levelOrHint)
export const ai = { capture: (props: AIProps) => captureAI(client, props) }
export const getClient = () => (client?.enabled ? client : undefined)
export const isEnabled = () => !!client?.enabled
export const flush = (timeout = 2000) => client?.flush(timeout) ?? Promise.resolve(true)
export async function close(timeout = 2000) { restoreConsole?.(); restoreConsole = undefined; return client ? client.close(timeout) : true }
/** flush, then process.exit(code): use instead of process.exit() in stdio servers / CLIs (exit can't wait) */
export async function flushAndExit(code = 0, timeout = opts?.shutdownTimeout ?? 2000): Promise<never> {
  await flush(timeout).catch(() => false)
  return (globalThis as { process: NodeJS.Process }).process.exit(code)
}
export const shutdown = close

// ------------------------------------------------------------------ logs + cron monitors
/** watch.log.info("msg", { attrs }) → log items with release/environment/service and the scope user as distinct_id */
export const log = logApi((l: LogLevel, m, a) => client?.emitLog(l, m, a))
/** check-ins around fn: in_progress, then ok/error with duration; rethrows; returns fn's result */
export const withMonitor = <T>(slug: string, fn: () => T | Promise<T>, schedule?: MonitorSchedule, o?: MonitorOptions): Promise<T> =>
  client ? client.withMonitor(slug, fn, schedule, o) : (async () => fn())()

// ------------------------------------------------------------------ request wrapper
type FetchHandler<A extends unknown[]> = (req: Request, ...rest: A) => Response | Promise<Response> | undefined | Promise<Response | undefined>
/** per-request isolation scope + capture of thrown errors (rethrown) for any fetch-style handler */
export function wrapHandler<A extends unknown[]>(fn: FetchHandler<A>): FetchHandler<A> {
  return (req, ...rest) => withIsolationScope(async (scope) => {
    try { scope.setContext("request", requestInfo(req)) } catch { /* */ }
    try { return await fn(req, ...rest) } catch (e) {
      client?.captureException(e, { mechanism: { type: "http.server", handled: false }, level: "error" })
      throw e
    }
  })
}

// ------------------------------------------------------------------ Express / Hono (structural types: no framework dependency)
type ExpressReq = { method: string; originalUrl?: string; url: string; protocol?: string; headers: Record<string, string | string[] | undefined>; get?(h: string): string | undefined }
type ExpressRes = { statusCode?: number; headersSent?: boolean }
const expressRequestInfo = (req: ExpressReq) => {
  const h = new Headers()
  for (const [k, v] of Object.entries(req.headers ?? {})) if (v != null) h.set(k, Array.isArray(v) ? v.join(", ") : v)
  return requestInfo({ method: req.method, url: `${req.protocol ?? "http"}://${h.get("host") ?? "localhost"}${req.originalUrl ?? req.url}`, headers: h })
}
/** Express: `app.use(watch.expressRequestHandler())` first: one isolation scope per request (tags/user set in handlers stay per request) */
export function expressRequestHandler() {
  return (req: ExpressReq, _res: ExpressRes, next: (e?: unknown) => void) => withIsolationScope((scope) => {
    try { scope.setContext("request", expressRequestInfo(req)) } catch { /* */ }
    next()
  })
}
/** Express: `app.use(watch.expressErrorHandler())` after all routes, before your own error handlers: captures, then next(err) */
export function expressErrorHandler(o: { shouldHandle?: (err: unknown) => boolean } = {}) {
  return (err: unknown, req: ExpressReq, _res: ExpressRes, next: (e?: unknown) => void) => {
    const status = Number((err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode ?? 500)
    if (o.shouldHandle ? o.shouldHandle(err) : status >= 500) {
      withScope((s) => {
        try { s.setContext("request", expressRequestInfo(req)) } catch { /* */ }
        client?.captureException(err, { mechanism: { type: "auto.middleware.express", handled: false }, level: "error" })
      })
    }
    next(err)
  }
}
type HonoCtx = { req: { raw: Request }; error?: unknown }
/** Hono on Bun/Node: `app.use(watch.honoMiddleware())`: isolation scope per request + capture of handler errors
 * (Hono catches them into c.error before app.onError answers, so the response is unchanged) */
export function honoMiddleware() {
  return (c: HonoCtx, next: () => Promise<void>) => withIsolationScope(async (scope) => {
    try { scope.setContext("request", requestInfo(c.req.raw)) } catch { /* */ }
    await next()
    if (c.error) client?.captureException(c.error, { mechanism: { type: "auto.middleware.hono", handled: false }, level: "error" })
  })
}

type ServeOptions = { fetch?: FetchHandler<unknown[]>; routes?: Record<string, unknown>; [k: string]: unknown }
/** wrap Bun.serve options: fetch and every function route get an isolation scope + error capture */
export function wrapServeOptions<T extends ServeOptions>(o: T): T {
  const out: ServeOptions = { ...o }
  if (typeof o.fetch === "function") out.fetch = wrapHandler(o.fetch)
  if (o.routes) {
    out.routes = {}
    for (const [path, h] of Object.entries(o.routes)) {
      if (typeof h === "function") out.routes[path] = wrapHandler(h as FetchHandler<unknown[]>)
      else if (isObj(h) && !(h instanceof Response)) {
        const m: Dict = {}
        for (const [k, v] of Object.entries(h)) m[k] = typeof v === "function" ? wrapHandler(v as FetchHandler<unknown[]>) : v
        out.routes[path] = m
      } else out.routes[path] = h
    }
  }
  return out as T
}
/** Bun.serve with instrumentation (also re-wraps on server.reload) */
export function serve<T extends ServeOptions>(o: T) {
  const B = (globalThis as unknown as { Bun: { serve(o: unknown): { reload(o: unknown): void } } }).Bun
  const server = B.serve(wrapServeOptions(o))
  const reload = server.reload.bind(server)
  server.reload = (n: unknown) => reload(wrapServeOptions(n as ServeOptions))
  return server
}

// ------------------------------------------------------------------ server-side analytics
type CaptureObj = { distinctId: string; event: string; properties?: Dict; groups?: Record<string, string | number>; timestamp?: Date | string | number; uuid?: string; $set?: Dict; $set_once?: Dict }
function analyticsItem(type: string, distinctId: string | undefined, fields: Dict, ts?: Date | string | number): Item | undefined {
  if (!client) return
  const it = client.base(type, ts)
  if (distinctId != null) it.distinct_id = String(distinctId)
  return Object.assign(it, fields)
}
/** capture(distinctId, event, props?, {groups, timestamp}) or capture({distinctId, event, properties, groups}) */
export function capture(a: string | CaptureObj, event?: string, props?: Dict, o: Omit<CaptureObj, "distinctId" | "event" | "properties"> = {}) {
  const c: CaptureObj = typeof a === "string" ? { distinctId: a, event: event!, properties: props, ...o } : a
  if (!c?.event) return
  const p: Dict = { $lib: "watch-node", ...superProps, ...c.properties }
  if (c.groups && Object.keys(c.groups).length) p.$groups = Object.fromEntries(Object.entries(c.groups).map(([k, v]) => [k, String(v)]))
  const it = analyticsItem("event", c.distinctId, { name: c.event, props: p, ...(c.$set ? { $set: c.$set } : {}), ...(c.$set_once ? { $set_once: c.$set_once } : {}) }, c.timestamp)
  if (it && c.uuid) it.uuid = c.uuid
  if (it) client!.enqueue(it)
  return it?.uuid as string | undefined
}
/** `$feedback` event (docs/FEEDBACK.md) for distinctId; undefined when kind is invalid */
export function feedback(f: Feedback & { distinctId?: string }, o: { timestamp?: Date | string | number; groups?: Record<string, string | number> } = {}) {
  const { distinctId, ...rest } = (f ?? {}) as Feedback & { distinctId?: string }
  const p = feedbackProps(rest as Feedback)
  if (!p) return
  return capture({ distinctId: distinctId as string, event: FEEDBACK_EVENT, properties: p, ...o })
}
export async function captureImmediate(...a: Parameters<typeof capture>) { const id = capture(...a); await flush(); return id }
/** person properties for distinctId; with `anonDistinctId` also joins that anonymous id's person into distinctId's
 * ($identify semantics: never merges two identified persons, unlike alias) */
export function identify(a: string | { distinctId: string; anonDistinctId?: string; properties?: Dict }, $set?: Dict, $setOnce?: Dict) {
  const o: { distinctId: string; anonDistinctId?: string; properties?: Dict } = typeof a === "string" ? { distinctId: a, properties: { $set, $set_once: $setOnce } } : a
  if (!o?.distinctId) return
  const p = o.properties ?? {}
  const set = isObj(p.$set) ? p.$set : Object.fromEntries(Object.entries(p).filter(([k]) => !k.startsWith("$")))
  const setOnce = isObj(p.$set_once) ? p.$set_once : {}
  const anon = o.anonDistinctId != null && String(o.anonDistinctId) !== "" && String(o.anonDistinctId) !== String(o.distinctId) ? String(o.anonDistinctId) : undefined
  const it = anon
    ? analyticsItem("identify", o.distinctId, { props: { $lib: "watch-node", $anon_distinct_id: anon }, $set: set, $set_once: setOnce })
    : analyticsItem("event", o.distinctId, { name: "$set", props: { $lib: "watch-node" }, $set: set, $set_once: setOnce })
  if (it) client!.enqueue(it)
}
/** merge `alias` into `distinctId` ($create_alias) */
export function alias(a: string | { distinctId: string; alias: string }, aliasId?: string) {
  const o = typeof a === "string" ? { distinctId: a, alias: aliasId! } : a
  if (!o.alias || !o.distinctId) return
  const it = analyticsItem("alias", o.distinctId, { props: { alias: String(o.alias), distinct_id: String(o.distinctId) } })
  if (it) client!.enqueue(it)
}
export function groupIdentify(a: string | { groupType: string; groupKey: string | number; properties?: Dict; distinctId?: string }, key?: string | number, props?: Dict) {
  const o = typeof a === "string" ? { groupType: a, groupKey: key!, properties: props } : a
  if (!o.groupType || o.groupKey == null) return
  const it = analyticsItem("group", o.distinctId, { group: { type: o.groupType, key: String(o.groupKey), $set: o.properties ?? {} } })
  if (it) client!.enqueue(it)
}
const superProps: Dict = {}
export const register = (p: Dict) => { Object.assign(superProps, p) }
export const unregister = (k: string) => { delete superProps[k] }

export { requestInfo, Scope }
export type { Breadcrumb, Hint, Level, User }
export { FEEDBACK_EVENT, FEEDBACK_KINDS, FEEDBACK_TEXT_MAX, feedbackProps } from "./core/feedback.js"
export type { Feedback, FeedbackKind } from "./core/feedback.js"
