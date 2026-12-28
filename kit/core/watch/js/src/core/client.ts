// Error pipeline shared by every runtime: scopes, breadcrumbs, ignoreErrors/denyUrls/allowUrls (sentry-javascript
// eventFilters defaults, MIT), dedupe of consecutive identical errors (sentry dedupe.ts semantics), sampleRate,
// a token bucket against error storms, beforeSend, then the batching transport.
import { applyDebugIds, exceptionFrom, nameFetchHost, type ExceptionValue, type Mechanism } from "./event.js"
import { LOG_LEVELS, logApi, monitorConfig, formatArgs, type LogApi, type LogLevel, type LogOptions, type MonitorOptions, type MonitorSchedule } from "./logs.js"
import type { Frame, StackParser } from "./stack.js"
import { Transport, type Item, type Sender, type TransportOptions } from "./transport.js"
import { Bucket, iso, isObj, matches, normalize, normalizeService, toBase64, uuidv7, VERSION, type Dict, type Pattern } from "./util.js"

export type Level = "fatal" | "error" | "warning" | "log" | "info" | "debug"
export type User = { id?: string | number; email?: string; username?: string; [k: string]: unknown }
export type Breadcrumb = { timestamp?: number; type?: string; category?: string; message?: string; level?: Level; data?: Dict }
export type Attachment = { filename?: string; name?: string; data: string | Uint8Array | ArrayBuffer; contentType?: string; attachmentType?: string }

export class Scope {
  tags: Record<string, string> = {}
  contexts: Dict = {}
  extra: Dict = {}
  user: User | null = null
  level?: Level
  fingerprint?: string[]
  breadcrumbs: Breadcrumb[] = []
  attachments: Attachment[] = []
  maxBreadcrumbs = 100

  setTag(k: string, v: unknown) { if (v == null) delete this.tags[k]; else this.tags[k] = String(v); return this }
  setTags(t: Record<string, unknown>) { for (const k in t) this.setTag(k, t[k]); return this }
  setContext(k: string, v: Dict | null) { if (v == null) delete this.contexts[k]; else this.contexts[k] = v; return this }
  setExtra(k: string, v: unknown) { this.extra[k] = v; return this }
  setExtras(e: Dict) { Object.assign(this.extra, e); return this }
  setUser(u: User | null) { this.user = u ? { ...u } : null; return this }
  setLevel(l: Level) { this.level = l; return this }
  setFingerprint(f: string[]) { this.fingerprint = f; return this }
  addBreadcrumb(b: Breadcrumb, max = this.maxBreadcrumbs) {
    this.breadcrumbs.push(b)
    if (this.breadcrumbs.length > max) this.breadcrumbs.splice(0, this.breadcrumbs.length - max)
    return this
  }
  clearBreadcrumbs() { this.breadcrumbs = []; return this }
  addAttachment(a: Attachment) { this.attachments.push(a); return this }
  clearAttachments() { this.attachments = []; return this }
  clear() { Object.assign(this, new Scope()); return this }
  clone(): Scope {
    const s = new Scope()
    s.tags = { ...this.tags }; s.contexts = { ...this.contexts }; s.extra = { ...this.extra }
    s.user = this.user && { ...this.user }; s.level = this.level; s.fingerprint = this.fingerprint?.slice()
    s.breadcrumbs = this.breadcrumbs.slice(); s.attachments = this.attachments.slice(); s.maxBreadcrumbs = this.maxBreadcrumbs
    return s
  }
}

export type ErrorEvent = Item & {
  level: Level; exception?: { values: ExceptionValue[] }; logentry?: { message: string }; tags: Record<string, string>
  contexts: Dict; extra: Dict; user?: User | null; fingerprint?: string[]; breadcrumbs: Breadcrumb[]; request?: Dict
  attachments?: { name: string; content_type?: string; attachment_type?: string; data: string }[]
  debug_meta?: { images: Dict[] }; distinct_id?: string; [k: string]: unknown
}
export type Hint = {
  level?: Level; tags?: Record<string, unknown>; extra?: Dict; contexts?: Dict; user?: User; fingerprint?: string[]
  mechanism?: Partial<Mechanism>; attachments?: Attachment[]; distinctId?: string; originalException?: unknown
  captureContext?: (s: Scope) => void; syntheticException?: Error
}

export type CoreOptions = {
  key: string
  host: string
  release?: string
  dist?: string
  environment?: string
  /** stable component id (docs/SERVICES.md) on every item: event, error, log, replay, check_in. Unset: the
   * runtime fallback (browser "web", node/bun WATCH_SERVICE or "server", worker "worker", electron "desktop") */
  service?: string
  logs?: LogOptions
  enabled?: boolean
  sampleRate?: number
  beforeSend?: (event: ErrorEvent, hint: Hint) => ErrorEvent | null | undefined | Promise<ErrorEvent | null | undefined>
  beforeBreadcrumb?: (b: Breadcrumb, hint?: Dict) => Breadcrumb | null | undefined
  ignoreErrors?: Pattern[]
  denyUrls?: Pattern[]
  allowUrls?: Pattern[]
  disableErrorDefaults?: boolean
  maxBreadcrumbs?: number
  flushInterval?: number
  flushAt?: number
  maxQueue?: number
  /** replace the HTTP sender (tests, Electron renderer IPC) */
  send?: Sender
  debug?: boolean
}

export const DEFAULT_IGNORE: RegExp[] = [
  /^Script error\.?$/,
  /^Javascript error: Script error\.? on line 0$/,
  /^ResizeObserver loop completed with undelivered notifications.$/,
  /^ResizeObserver loop limit exceeded$/,
  /^Cannot redefine property: googletag$/,
  /^Can't find variable: gmo$/,
  /^undefined is not an object \(evaluating 'a\.[A-Z]'\)$/,
  /can't redefine non-configurable property "solana"/,
  /vv\(\)\.getRestrictions is not a function/,
  /Can't find variable: _AutofillCallbackHandler/,
  // Microsoft link scanners (Outlook Safe Links) call into the page with any method name (simulateEvent, update, ...)
  /Object Not Found Matching Id:\d+, MethodName:\w+, ParamCount:\d+/,
  /Java exception was raised during method invocation$/,
  /Java object is gone$/,
]
export const DEFAULT_DENY_URLS: RegExp[] = [/^(chrome|moz|safari(-web)?|ms-browser)-extension:/]
/**
 * Errors of the browser extension messaging API (chrome/browser.runtime, Safari web extensions). A web page cannot
 * call it, so on a site's own page they come from an installed extension, often with no frame at all (WebKit hides
 * extension frames). Dropped only on pages that are not extension pages (`extensionNoise`) and only while no frame
 * points at a web page script: an extension's own pages still report them.
 */
export const EXTENSION_NOISE: RegExp[] = [
  /Invalid call to runtime\.\w+\(\)/,
  /Extension context invalidated/,
  /Could not establish connection\. Receiving end does not exist/,
  /The message port closed before a response was received/,
  /message channel closed before a response was received/,
]
/** EXTENSION_NOISE unless the page itself is an extension page (`chrome-extension:` ...). */
export const extensionNoise = (protocol: string | undefined): RegExp[] =>
  protocol && /^(chrome|moz|safari(-web)?|ms-browser)-extension:$/.test(protocol) ? [] : EXTENSION_NOISE
/**
 * A script injected into the page (an extension's main-world script, a userscript, an automation tool) appends HTML as
 * if it were code. Chrome names every script that has an origin on the stack, also for eval'd code, so frames that are
 * all `<anonymous>` belong to no script the page loaded. Dropped only then: with a script URL, an app/file URL or no
 * frame at all the same message is reported.
 */
const INJECTED_NOISE: RegExp[] = [/^(SyntaxError: )?Failed to execute 'appendChild' on 'Node': Unexpected token '<'$/]
const injectedOnly = (e: ErrorEvent) => {
  const frames = (e.exception?.values ?? []).flatMap((v) => v.stacktrace?.frames ?? [])
  return frames.length > 0 && frames.every((f) => f.filename === "<anonymous>")
}
const webFrame = (e: ErrorEvent) =>
  (e.exception?.values ?? []).some((v) => (v.stacktrace?.frames ?? []).some((f) => /^https?:/.test(f.filename ?? "")))

export function messagesOf(e: ErrorEvent): string[] {
  const out: string[] = []
  if (e.logentry?.message) out.push(e.logentry.message)
  const last = e.exception?.values?.[e.exception.values.length - 1]
  if (last) { if (last.value) out.push(last.value); out.push(last.value ? `${last.type}: ${last.value}` : last.type) }
  return out
}

export function eventUrl(e: ErrorEvent): string | undefined {
  const frames = e.exception?.values?.[e.exception.values.length - 1]?.stacktrace?.frames ?? []
  for (let i = frames.length - 1; i >= 0; i--) {
    const f = frames[i]
    if (f.filename && f.filename !== "<anonymous>" && f.filename !== "[native code]") return f.filename
  }
  return undefined
}

const frameKey = (fs?: Frame[]) => (fs ?? []).map((f) => `${f.filename}:${f.lineno}:${f.colno}:${f.function}`).join("|")
function sameError(a: ErrorEvent, b: ErrorEvent): boolean {
  const ea = a.exception?.values ?? []
  const eb = b.exception?.values ?? []
  if (ea.length !== eb.length) return false
  if (!ea.length) {
    if (a.logentry?.message !== b.logentry?.message) return false
  } else {
    for (let i = 0; i < ea.length; i++) {
      if (ea[i].type !== eb[i].type || ea[i].value !== eb[i].value) return false
      if (frameKey(ea[i].stacktrace?.frames) !== frameKey(eb[i].stacktrace?.frames)) return false
    }
    if (!ea.some((v) => v.stacktrace?.frames?.length)) return false // no frames: don't treat as duplicate
  }
  return (a.fingerprint ?? []).join() === (b.fingerprint ?? []).join()
}

export function encodeAttachments(list: Attachment[]) {
  return list.map((a) => ({
    name: a.filename ?? a.name ?? "attachment",
    content_type: a.contentType ?? (typeof a.data === "string" ? "text/plain" : "application/octet-stream"),
    attachment_type: a.attachmentType,
    data: toBase64(a.data),
  }))
}

export type ClientHooks = {
  sdkName: string
  parser: StackParser
  platform: string
  /** scopes merged in order (global → isolation → current) */
  scopes: () => Scope[]
  /** scope that receives breadcrumbs (isolation scope on servers, global in the browser) */
  crumbs: () => Scope
  /** add ids (distinct/session/device) and runtime context to every item */
  decorate?: (item: Item) => void
  gzip?: TransportOptions["gzip"]
  send: Sender
  contexts?: Dict
  /** runtime noise dropped unless disableErrorDefaults, only when no frame is a web page script (browser: EXTENSION_NOISE) */
  ignore?: RegExp[]
  /** source context for frames (Node contextLines) */
  frameContext?: (frames: Frame[]) => void
  maxRetries?: number
  /** service when opts.service is unset (runtime fallback) */
  defaultService?: string
}

export class Client {
  transport: Transport
  private last?: ErrorEvent
  private bucket = new Bucket()
  private logBuf: Item[] = []
  private logTimer: ReturnType<typeof setTimeout> | null = null
  /** log.trace/debug/info/warn/error/fatal(message, attributes?) */
  readonly log: LogApi = logApi((l, m, a) => this.emitLog(l, m, a))
  /** normalised service id put on every item (explicit option, else the runtime fallback) */
  readonly service?: string
  constructor(public opts: CoreOptions, public hooks: ClientHooks) {
    this.service = normalizeService(opts.service) ?? normalizeService(hooks.defaultService)
    this.transport = new Transport({
      send: opts.send ?? hooks.send, gzip: opts.send ? null : hooks.gzip, sdk: { name: hooks.sdkName, version: VERSION },
      flushInterval: opts.flushInterval, flushAt: opts.flushAt, maxQueue: opts.maxQueue, maxRetries: hooks.maxRetries, debug: opts.debug,
    })
  }

  get enabled() { return this.opts.enabled !== false && !!this.opts.key }
  /** `getClient()?.getOptions().enabled` (Electron crash uploads read it) */
  getOptions() { return this.opts }

  base(type: string, ts?: Date | number | string): Item {
    const t = ts == null ? iso() : typeof ts === "string" ? ts : new Date(ts).toISOString()
    const it: Item = { type, uuid: uuidv7(), ts: t }
    if (this.opts.release) it.release = this.opts.release
    if (this.opts.environment) it.environment = this.opts.environment
    if (this.service) it.service = this.service
    try { this.hooks.decorate?.(it) } catch { /* never throw into the host */ }
    return it
  }

  enqueue(item: Item, urgent = false) {
    if (!this.enabled) return
    try { this.transport.push(item, urgent) } catch { /* */ }
  }

  addBreadcrumb(b: Breadcrumb, hint?: Dict, scope?: Scope) {
    try {
      let crumb: Breadcrumb | null | undefined = { timestamp: Date.now() / 1000, ...b }
      if (this.opts.beforeBreadcrumb) crumb = this.opts.beforeBreadcrumb(crumb, hint)
      if (!crumb) return
      const s = scope ?? this.hooks.crumbs()
      s.addBreadcrumb(crumb, this.opts.maxBreadcrumbs ?? 100)
    } catch { /* */ }
  }

  captureException(err: unknown, hint: Hint = {}): string | undefined {
    try {
      const mech: Mechanism = { type: "generic", handled: true, ...hint.mechanism }
      const built = exceptionFrom(err, this.hooks.parser, mech, hint.syntheticException ?? new Error("watch synthetic"))
      const ev = this.base("error") as ErrorEvent
      ev.level = hint.level ?? (mech.handled ? "error" : "fatal")
      if (mech.type === "onunhandledrejection" || mech.type === "unhandledRejection") ev.level = hint.level ?? "error"
      ev.exception = { values: built.values }
      if (built.extra) hint = { ...hint, extra: { ...built.extra, ...hint.extra } }
      return this.process(ev, { ...hint, originalException: err })
    } catch { return undefined }
  }

  captureMessage(message: string, levelOrHint?: Level | Hint): string | undefined {
    try {
      const hint: Hint = typeof levelOrHint === "string" ? { level: levelOrHint } : levelOrHint ?? {}
      const ev = this.base("error") as ErrorEvent
      ev.level = hint.level ?? "info"
      ev.logentry = { message: String(message) }
      return this.process(ev, { ...hint, originalException: message })
    } catch { return undefined }
  }

  // merge scopes + hint, filter, dedupe, sample, bucket, beforeSend, enqueue
  process(ev: ErrorEvent, hint: Hint): string | undefined {
    if (!this.enabled) return
    const o = this.opts
    let scopes = this.hooks.scopes()
    if (hint.captureContext) {
      const s = new Scope()
      hint.captureContext(s)
      scopes = [...scopes, s]
    }
    ev.platform = this.hooks.platform
    ev.tags = {}; ev.contexts = { ...this.hooks.contexts }; ev.extra = {}; ev.breadcrumbs = []
    const atts: Attachment[] = []
    for (const s of scopes) {
      Object.assign(ev.tags, s.tags); Object.assign(ev.contexts, s.contexts); Object.assign(ev.extra, s.extra)
      if (s.user) ev.user = { ...ev.user, ...s.user }
      if (s.level && !hint.level) ev.level = s.level
      if (s.fingerprint) ev.fingerprint = s.fingerprint
      ev.breadcrumbs.push(...s.breadcrumbs)
      atts.push(...s.attachments)
    }
    if (hint.tags) for (const k in hint.tags) if (hint.tags[k] != null) ev.tags[k] = String(hint.tags[k])
    if (hint.extra) Object.assign(ev.extra, hint.extra)
    if (hint.contexts) Object.assign(ev.contexts, hint.contexts)
    if (hint.user) ev.user = { ...ev.user, ...hint.user }
    if (hint.fingerprint) ev.fingerprint = hint.fingerprint
    if (hint.distinctId) ev.distinct_id = hint.distinctId
    if (hint.attachments) atts.push(...hint.attachments)
    ev.breadcrumbs = ev.breadcrumbs.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0)).slice(-(o.maxBreadcrumbs ?? 100))
    if (o.dist) ev.dist = o.dist
    if (ev.user?.id != null && !ev.distinct_id) ev.distinct_id = String(ev.user.id)
    const values = ev.exception?.values ?? []
    try { this.hooks.frameContext?.(values.flatMap((v) => v.stacktrace?.frames ?? [])) } catch { /* */ }
    const images = applyDebugIds(values, this.hooks.parser)
    if (images.length) ev.debug_meta = { images }

    // filters
    const msgs = messagesOf(ev)
    const ignore = [...(o.disableErrorDefaults ? [] : DEFAULT_IGNORE), ...(o.ignoreErrors ?? [])]
    if (msgs.some((m) => matches(m, ignore))) return this.dropped("ignored")
    if (!o.disableErrorDefaults && this.hooks.ignore?.length && !webFrame(ev) && msgs.some((m) => matches(m, this.hooks.ignore))) return this.dropped("ignored")
    if (!o.disableErrorDefaults && this.hooks.ignore?.length && injectedOnly(ev) && msgs.some((m) => matches(m, INJECTED_NOISE))) return this.dropped("ignored")
    const url = eventUrl(ev)
    if (url && matches(url, [...(o.disableErrorDefaults ? [] : DEFAULT_DENY_URLS), ...(o.denyUrls ?? [])])) return this.dropped("denied_url")
    if (url && o.allowUrls?.length && !matches(url, o.allowUrls)) return this.dropped("denied_url")
    if (this.last && sameError(this.last, ev)) return this.dropped("dedupe")
    this.last = ev
    if (o.sampleRate != null && o.sampleRate < 1 && Math.random() >= o.sampleRate) return this.dropped("sampled")
    if (!this.bucket.take()) return this.dropped("rate_limited")

    const finish = (out: ErrorEvent | null | undefined) => {
      if (!out) { this.transport.drop("before_send"); return }
      const n = normalize(out, 12, false) as ErrorEvent
      try { nameFetchHost(hint.originalException, n.exception?.values) } catch { /* */ }
      for (const k of ["extra", "contexts", "request"] as const) if (isObj(out[k])) n[k] = normalize(out[k], 4) as Dict
      if (atts.length && !n.attachments) n.attachments = encodeAttachments(atts)
      if (!n.fingerprint) delete n.fingerprint
      this.enqueue(n, true)
    }
    if (!o.beforeSend) { finish(ev); return ev.uuid }
    let r: ReturnType<NonNullable<CoreOptions["beforeSend"]>>
    try { r = o.beforeSend(ev, hint) } catch { this.transport.drop("before_send"); return }
    if (r && typeof (r as Promise<unknown>).then === "function") (r as Promise<ErrorEvent | null>).then(finish, () => this.transport.drop("before_send"))
    else finish(r as ErrorEvent | null)
    return ev.uuid
  }

  private dropped(reason: string): undefined { this.transport.drop(reason); return undefined }

  // ---------------------------------------------------------------- logs
  emitLog(level: LogLevel | string, message: unknown, attributes?: Dict, fields?: Dict) {
    if (!this.enabled) return
    try {
      const it = this.base("log")
      it.level = LOG_LEVELS.includes(level as LogLevel) ? level : "info"
      it.message = typeof message === "string" ? message : formatArgs([message])
      if (isObj(attributes) && Object.keys(attributes).length) it.attributes = normalize(attributes, 4)
      if (fields) Object.assign(it, fields)
      if (it.distinct_id == null) {
        const id = this.hooks.scopes().reduce<unknown>((v, s) => s.user?.id ?? v, undefined)
        if (id != null) it.distinct_id = String(id)
      }
      this.logBuf.push(it)
      const lo = this.opts.logs ?? {}
      const interval = this.opts.flushInterval === 0 ? 0 : lo.flushInterval ?? 5000
      if (this.logBuf.length >= (lo.flushAt ?? 50)) this.drainLogs(true)
      else if (!this.logTimer && interval) {
        this.logTimer = setTimeout(() => { this.logTimer = null; this.drainLogs(true) }, interval)
        ;(this.logTimer as { unref?: () => void }).unref?.()
      }
    } catch { /* */ }
  }

  /** move buffered logs into the transport queue (and start sending) */
  drainLogs(send = false) {
    if (this.logTimer) { clearTimeout(this.logTimer); this.logTimer = null }
    const l = this.logBuf.splice(0)
    for (const it of l) this.enqueue(it)
    if (send && l.length) void this.transport.run()
  }

  /** items not yet sent (log buffer + transport queue) */
  get pending() { return this.logBuf.length + this.transport.size }

  // ---------------------------------------------------------------- cron monitors
  checkIn(slug: string, status: "in_progress" | "ok" | "error", fields: Dict = {}): string {
    const it = this.base("check_in")
    const id = (fields.check_in_id as string | undefined) ?? uuidv7()
    Object.assign(it, { monitor_slug: slug, status, ...fields, check_in_id: id })
    this.enqueue(it, true)
    return id
  }

  /** in_progress check-in, run fn, ok/error check-in with duration (s); rethrows, returns fn's result */
  async withMonitor<T>(slug: string, fn: () => T | Promise<T>, schedule?: MonitorSchedule, opts?: MonitorOptions): Promise<T> {
    let cfg: Dict = {}
    let id: string | undefined
    try { cfg = monitorConfig(schedule, opts); id = this.checkIn(slug, "in_progress", cfg) } catch { /* */ }
    const t0 = Date.now()
    const done = (status: "ok" | "error", message?: string) => {
      try {
        const duration = Math.round(Date.now() - t0) / 1000
        this.checkIn(slug, status, { ...cfg, check_in_id: id, duration, ...(message != null ? { message: message.slice(-4096) } : {}) })
      } catch { /* */ }
    }
    let r: T
    try { r = await fn() } catch (e) {
      done("error", e instanceof Error ? e.message : typeof (e as { message?: unknown })?.message === "string" ? (e as { message: string }).message : String(e))
      throw e
    }
    done("ok")
    return r
  }

  flush(timeout = 2000) { this.drainLogs(); return this.transport.flush(timeout) }
  async close(timeout = 2000) { const ok = await this.flush(timeout); this.transport.stop(); this.opts.enabled = false; return ok }
}

export const ingestUrl = (host: string) => host.replace(/\/+$/, "") + "/v1/batch"
