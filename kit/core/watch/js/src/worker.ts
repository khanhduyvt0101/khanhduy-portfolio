// @kit/watch/worker for Cloudflare Workers. Workers forbid I/O on behalf of another request, so every
// invocation gets its own client + queue (no timers) that is flushed inside that invocation's ctx.waitUntil
// (the idea of sentry-javascript's IsolatedPromiseBuffer / withSentry, re-implemented).
import { Client, ingestUrl, Scope, type Breadcrumb, type CoreOptions, type Hint, type Level, type User } from "./core/client.js"
import { FEEDBACK_EVENT, feedbackProps, type Feedback } from "./core/feedback.js"
import { captureAI, type AIProps } from "./core/ai.js"
import { captureConsole, logApi, type LogApi, type MonitorOptions, type MonitorSchedule } from "./core/logs.js"
import { serverParser } from "./core/stack.js"
import type { SendResult } from "./core/transport.js"
import { requestInfo, type Dict } from "./core/util.js"

import { createTracer as coreTracer, type TraceOptions } from "./core/tracing.js"
export { parseTraceparent, traceparent } from "./core/tracing.js"
export function createTracer(options: TraceOptions) {
  return coreTracer({ ...options, flushInterval: 0 })
}
export type { Span, TraceContext, TraceOptions, StartSpanOptions } from "./core/tracing.js"
export type WorkerOptions = CoreOptions & { flushTimeout?: number }
type Ctx = { waitUntil(p: Promise<unknown>): void; passThroughOnException?(): void; watch?: RequestWatch }
// method signatures (bivariant parameters): apps type ctx as the full Cloudflare ExecutionContext and req as
// Request<unknown, IncomingRequestCfProperties>, both wider than what the wrapper needs
type Handler<E> = {
  fetch?(req: Request, env: E, ctx: Ctx): Response | Promise<Response>
  scheduled?(c: unknown, env: E, ctx: Ctx): unknown
  queue?(b: unknown, env: E, ctx: Ctx): unknown
  email?(m: unknown, env: E, ctx: Ctx): unknown
  tail?(e: unknown, env: E, ctx: Ctx): unknown
  [k: string]: unknown
}

async function gzip(s: string): Promise<Uint8Array> {
  const cs = new Blob([s]).stream().pipeThrough(new CompressionStream("gzip"))
  return new Uint8Array(await new Response(cs).arrayBuffer())
}

/** One invocation's SDK: scope, queue and the analytics calls. Also available as `ctx.watch`. */
export class RequestWatch {
  client: Client
  scope = new Scope()
  distinctId?: string
  log: LogApi
  constructor(public opts: WorkerOptions) {
    const send = async (body: string | Uint8Array, gz: boolean): Promise<SendResult> => {
      const r = await fetch(ingestUrl(opts.host), {
        method: "POST", body: body as BodyInit,
        headers: { authorization: `Bearer ${opts.key}`, "content-type": "application/json", ...(gz ? { "content-encoding": "gzip" } : {}) },
      })
      await r.arrayBuffer().catch(() => null) // release the connection
      return { status: r.status, retryAfter: r.headers.get("retry-after") }
    }
    this.client = new Client({ ...opts, flushInterval: 0 }, {
      sdkName: "watch.worker", parser: serverParser, platform: "javascript", maxRetries: 2, defaultService: "worker",
      scopes: () => [globalScope, this.scope], crumbs: () => this.scope,
      send, gzip: typeof CompressionStream !== "undefined" ? gzip : null,
      contexts: { runtime: { name: "workerd" } },
      // Workers file names are bundle-relative ("index.js"): all frames outside node_modules are app code
      frameContext: (fs) => { for (const f of fs) if (f.filename) { f.in_app = !f.filename.includes("node_modules/") && !f.filename.startsWith("node:"); if (!f.filename.startsWith("/") && !f.filename.includes(":")) f.abs_path = "/" + f.filename } },
      decorate: (it) => { if (this.distinctId && !it.distinct_id) it.distinct_id = this.distinctId },
    })
    this.client.transport.o.maxQueue = 100
    this.log = this.client.log
  }
  ai = { capture: (props: AIProps) => captureAI(this.client, { distinctId: this.distinctId, ...props }) }
  captureException(err: unknown, hint?: Hint) { return this.client.captureException(err, hint) }
  captureMessage(msg: string, l?: Level | Hint) { return this.client.captureMessage(msg, l) }
  addBreadcrumb(b: Breadcrumb) { this.client.addBreadcrumb(b) }
  setTag(k: string, v: unknown) { this.scope.setTag(k, v) }
  setContext(k: string, v: Dict | null) { this.scope.setContext(k, v) }
  setUser(u: User | null) { this.scope.setUser(u); if (u?.id != null) this.distinctId ??= String(u.id) }
  /** capture(event, props?, distinctId?, groups?, uuid?): `uuid` only for a fact with a stable id (a payment), so a
   *  retried delivery is stored once */
  capture(event: string, props?: Dict, distinctId?: string, groups?: Record<string, string>, uuid?: string) {
    const it = this.client.base("event")
    if (uuid) it.uuid = uuid
    it.name = event
    it.props = { $lib: "watch-worker", ...props, ...(groups ? { $groups: groups } : {}) }
    if (distinctId ?? this.distinctId) it.distinct_id = distinctId ?? this.distinctId
    this.client.enqueue(it)
    return it.uuid
  }
  /** `$feedback` event (docs/FEEDBACK.md); undefined when kind is invalid */
  feedback(f: Feedback, distinctId?: string) {
    const p = feedbackProps(f)
    return p ? this.capture(FEEDBACK_EVENT, p, distinctId) : undefined
  }
  /** remember the user for this invocation and update person properties ($set) */
  identify(distinctId: string, $set?: Dict, $setOnce?: Dict, anonId?: string) {
    this.distinctId = String(distinctId)
    const it = this.client.base(anonId ? "identify" : "event")
    Object.assign(it, { distinct_id: this.distinctId, $set: $set ?? {}, $set_once: $setOnce ?? {} },
      anonId ? { props: { $anon_distinct_id: anonId } } : { name: "$set", props: { $lib: "watch-worker" } })
    this.client.enqueue(it)
  }
  /** check-ins around fn (in_progress → ok/error + duration); the final one is flushed before this resolves, with
   * at least MONITOR_FLUSH_TIMEOUT: a cron run is a background invocation nobody waits on, and a request-sized 2 s
   * budget dropped both check-ins whenever ingest answered slower (watch then reported the job as missed) */
  async withMonitor<T>(slug: string, fn: () => T | Promise<T>, schedule?: MonitorSchedule, o?: MonitorOptions): Promise<T> {
    try { return await this.client.withMonitor(slug, fn, schedule, o) } finally {
      await this.flush(Math.max(this.opts.flushTimeout ?? 2000, MONITOR_FLUSH_TIMEOUT)).catch(() => false)
    }
  }
  flush(timeout = this.opts.flushTimeout ?? 2000) { return this.client.flush(timeout) }
}

/** Least flush budget (ms) of a cron monitor's check-ins (RequestWatch.withMonitor). */
export const MONITOR_FLUSH_TIMEOUT = 15_000

const globalScope = new Scope()
export const getGlobalScope = () => globalScope

// current invocation: AsyncLocalStorage when nodejs_compat is on, else the latest one (best effort)
type ALS = { run<T>(s: RequestWatch, f: () => T): T; getStore(): RequestWatch | undefined }
let als: ALS | undefined
let latest: RequestWatch | undefined
try {
  const p = (globalThis as { process?: { getBuiltinModule?(m: string): { AsyncLocalStorage: new () => ALS } } }).process
  const m = p?.getBuiltinModule?.("node:async_hooks")
  if (m?.AsyncLocalStorage) als = new m.AsyncLocalStorage()
} catch { als = undefined }
export const current = (): RequestWatch | undefined => als?.getStore() ?? latest
const run = <T>(w: RequestWatch, f: () => T): T => { latest = w; return als ? als.run(w, f) : f() }

export const captureException = (err: unknown, hint?: Hint) => current()?.captureException(err, hint)
export const captureMessage = (msg: string, l?: Level | Hint) => current()?.captureMessage(msg, l)
export const capture = (event: string, props?: Dict, distinctId?: string) => current()?.capture(event, props, distinctId)
export const ai = { capture: (props: AIProps) => current()?.ai.capture(props) }
export const feedback = (f: Feedback, distinctId?: string) => current()?.feedback(f, distinctId)
export const identify = (id: string, $set?: Dict, $setOnce?: Dict) => current()?.identify(id, $set, $setOnce)
export const setTag = (k: string, v: unknown) => current()?.setTag(k, v)
export const setUser = (u: User | null) => current()?.setUser(u)
export const addBreadcrumb = (b: Breadcrumb) => current()?.addBreadcrumb(b)
export const log = logApi((l, m, a) => current()?.client.emitLog(l, m, a))
export const withMonitor = <T>(slug: string, fn: () => T | Promise<T>, schedule?: MonitorSchedule, o?: MonitorOptions): Promise<T> => {
  const w = current()
  return w ? w.withMonitor(slug, fn, schedule, o) : (async () => fn())()
}
// console capture is process-wide: installed by the first invocation that asks for it, ships into the current one
let consoleOn = false
const ensureConsole = (w: RequestWatch) => {
  if (consoleOn || !w.opts.logs?.console) return
  consoleOn = true
  captureConsole((l, m) => current()?.client.emitLog(l, m, undefined, { logger: "console" }), w.opts.logs.levels)
}

const makeWatch = <E>(opts: WorkerOptions | ((env: E) => WorkerOptions), env: E): RequestWatch | undefined => {
  try { const w = new RequestWatch(typeof opts === "function" ? opts(env) : opts); ensureConsole(w); return w } catch { return undefined }
}

/** Run one invocation inside `w`: capture + rethrow errors, then flush through `waitUntil` (awaited on errors,
 * so the event leaves before the runtime tears the invocation down). */
function invoke<T>(w: RequestWatch, mechanism: string, waitUntil: ((p: Promise<unknown>) => void) | undefined, fn: () => T | Promise<T>): Promise<T> {
  return run(w, async () => {
    let failed = false
    try { return await fn() } catch (e) {
      failed = true
      w.captureException(e, { mechanism: { type: mechanism, handled: false }, level: "error" })
      throw e
    } finally {
      const p = w.flush()
      if (failed) await p.catch(() => false)
      else try { waitUntil ? waitUntil(p) : void p } catch { /* */ }
    }
  })
}

/** export default withWatch((env) => ({ key: env.WATCH_KEY, host: env.WATCH_HOST, release }), handler) */
export function withWatch<E, H extends Handler<E>>(optsFn: (env: E) => WorkerOptions, handler: H): H {
  const out: Handler<E> = Object.create(handler)
  for (const k of Object.keys(handler)) out[k] = handler[k]
  if (typeof handler.fetch === "function") {
    const orig = handler.fetch
    out.fetch = function (this: unknown, req: Request, env: E, ctx: Ctx) {
      const w = makeWatch(optsFn, env)
      if (!w) return orig.call(this ?? handler, req, env, ctx)
      try {
        w.scope.setContext("request", requestInfo(req))
        const cf = (req as { cf?: { colo?: string } }).cf
        if (cf?.colo) w.scope.setContext("cloudflare", { colo: cf.colo })
        ctx.watch = w
      } catch { /* */ }
      return invoke(w, "auto.http.cloudflare", (p) => ctx.waitUntil(p), () => orig.call(this ?? handler, req, env, ctx))
    }
  }
  for (const k of ["scheduled", "queue", "email", "tail"] as const) {
    const orig = handler[k]
    if (typeof orig !== "function") continue
    out[k] = function (this: unknown, arg: unknown, env: E, ctx: Ctx) {
      const w = makeWatch(optsFn, env)
      if (!w) return orig.call(this ?? handler, arg, env, ctx)
      ctx.watch = w
      if (k === "scheduled") w.scope.setContext("cron", { cron: (arg as { cron?: string })?.cron, scheduled_time: (arg as { scheduledTime?: number })?.scheduledTime })
      if (k === "queue") w.scope.setContext("queue", { name: (arg as { queue?: string })?.queue, messages: (arg as { messages?: unknown[] })?.messages?.length })
      return invoke(w, `auto.faas.cloudflare.${k}`, (p) => ctx.waitUntil(p), () => orig.call(this ?? handler, arg, env, ctx))
    }
  }
  return out as H
}

// ------------------------------------------------------------------ Durable Objects
type DOState = { waitUntil?(p: Promise<unknown>): void; id?: { toString(): string; name?: string } }
const DO_METHODS = ["fetch", "alarm", "webSocketMessage", "webSocketClose", "webSocketError"] as const
export type DurableObjectWatchOptions = { /** also wrap these RPC methods (public methods called through a stub) */ methods?: string[] }

/** export const Room = instrumentDurableObject(RoomBase, (env) => ({ key: env.WATCH_KEY, host: env.WATCH_HOST }))
 * Errors thrown by fetch / alarm / webSocketMessage / webSocketClose / webSocketError (and `methods`) are captured
 * with the DO class and method as context, then rethrown; events are flushed through state.waitUntil. */
export function instrumentDurableObject<E, C extends abstract new (state: any, env: E, ...rest: any[]) => object>(
  Cls: C, opts: WorkerOptions | ((env: E) => WorkerOptions), o: DurableObjectWatchOptions = {},
): C {
  const name = (Cls as { name?: string }).name || "DurableObject"
  const Base = Cls as unknown as new (state: DOState, env: E, ...rest: unknown[]) => Record<string, unknown>
  const Wrapped = class extends Base {
    constructor(state: DOState, env: E, ...rest: unknown[]) {
      super(state, env, ...rest)
      for (const m of [...DO_METHODS, ...(o.methods ?? [])]) {
        const orig = this[m]
        if (typeof orig !== "function") continue
        Object.defineProperty(this, m, {
          configurable: true, writable: true,
          value: (...args: unknown[]) => {
            const w = makeWatch(opts, env)
            if (!w) return (orig as (...a: unknown[]) => unknown).apply(this, args)
            try {
              w.scope.setContext("durable_object", { class: name, method: m, id: state?.id?.name ?? state?.id?.toString?.() })
              w.scope.setTag("durable_object", name)
              if (m === "fetch" && args[0] instanceof Request) w.scope.setContext("request", requestInfo(args[0]))
            } catch { /* */ }
            const waitUntil = typeof state?.waitUntil === "function" ? (p: Promise<unknown>) => state.waitUntil!(p) : undefined
            return invoke(w, `auto.faas.cloudflare.durable_object.${m}`, waitUntil, () => (orig as (...a: unknown[]) => unknown).apply(this, args))
          },
        })
      }
    }
  }
  Object.defineProperty(Wrapped, "name", { value: name })
  return Wrapped as unknown as C
}

// ------------------------------------------------------------------ Pages Functions
type PagesContext<E> = { request: Request; env: E; waitUntil(p: Promise<unknown>): void; next(input?: Request | string, init?: RequestInit): Promise<Response>; data?: Record<string, unknown> }
/** functions/_middleware.ts: export const onRequest = pagesMiddleware((env) => ({ key: env.WATCH_KEY, host: env.WATCH_HOST })) */
export function pagesMiddleware<E>(opts: WorkerOptions | ((env: E) => WorkerOptions)) {
  return (context: PagesContext<E>): Promise<Response> => {
    const w = makeWatch(opts, context.env)
    if (!w) return context.next()
    try {
      w.scope.setContext("request", requestInfo(context.request))
      if (context.data) context.data.watch = w
    } catch { /* */ }
    return invoke(w, "auto.http.cloudflare.pages", (p) => context.waitUntil(p), () => context.next())
  }
}

export { Scope }
export type { Breadcrumb, Hint, Level, User }
export { FEEDBACK_EVENT, FEEDBACK_KINDS, FEEDBACK_TEXT_MAX, feedbackProps } from "./core/feedback.js"
export type { Feedback, FeedbackKind } from "./core/feedback.js"
