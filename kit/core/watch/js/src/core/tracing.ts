// Lightweight manual tracing for Node/Bun and Workers: W3C traceparent + OTLP/HTTP JSON.
// No OpenTelemetry dependency or Node imports. Workers pass parents explicitly; Node injects async-local context.
// Reuses Transport's bounded batching, retry/backoff and flush semantics.
export type ContextStore = { getStore(): TraceContext | undefined; run<T>(value: TraceContext, fn: () => T): T }
import { Transport, type Item, type SendResult } from "./transport.js"
import { normalize, scrubUrl, VERSION, type Dict } from "./util.js"

export type TraceContext = { traceId: string; spanId: string; sampled: boolean }
export function parseTraceparent(value: string | null | undefined): TraceContext | null {
  const m = value?.trim().match(/^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/i)
  if (!m || /^0+$/.test(m[1]) || /^0+$/.test(m[2])) return null
  return { traceId: m[1].toLowerCase(), spanId: m[2].toLowerCase(), sampled: !!(parseInt(m[3], 16) & 1) }
}
export const traceparent = (c: TraceContext) => `00-${c.traceId}-${c.spanId}-${c.sampled ? "01" : "00"}`
const random = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("")
const anyValue = (v: unknown): Dict => typeof v === "boolean" ? { boolValue: v } : typeof v === "number" ? { doubleValue: v } : { stringValue: typeof v === "string" ? v : JSON.stringify(v) }
const attributes = (a: Dict) => Object.entries(normalize(a) as Dict).map(([key, v]) => ({ key, value: anyValue(v) }))

export type TraceOptions = {
  key: string; host: string; service: string; release?: string; environment?: string
  /** Optional async-local context implementation; Node entry point supplies AsyncLocalStorage. */
  context?: ContextStore
  flushInterval?: number; flushAt?: number; maxQueue?: number
  /** testing/custom transport (same status contract as the SDK transport), OTLP JSON body */
  send?: (body: string | Uint8Array, gzip: boolean) => Promise<SendResult>
  /** use the supplied fetch for spans; default global fetch. No global monkey-patching. */
  fetch?: typeof fetch
}
export type Span = TraceContext & {
  setAttribute(key: string, value: unknown): void
  setError(error: unknown): void
  /** fetch with a child CLIENT span + outgoing traceparent; optional, not a global wrapper */
  fetch: typeof fetch
}
export type StartSpanOptions = { parent?: TraceContext | string | null; kind?: number }

class TraceTransport extends Transport {
  constructor(o: TraceOptions) {
    const fetcher = o.fetch ?? globalThis.fetch
    super({ sdk: { name: "watch.tracing", version: VERSION }, flushInterval: o.flushInterval ?? 10000, flushAt: o.flushAt ?? 100, maxQueue: o.maxQueue ?? 2000,
      send: o.send ?? (async (body) => {
        const r = await fetcher(o.host.replace(/\/+$/, "") + "/v1/traces", { method: "POST", headers: { authorization: `Bearer ${o.key}`, "content-type": "application/json" }, body: body as BodyInit, signal: AbortSignal.timeout(15000) })
        await r.arrayBuffer().catch(() => null)
        return { status: r.status, retryAfter: r.headers.get("retry-after") }
      }),
    })
    this.resource = attributes({ "service.name": o.service, ...(o.release ? { "service.version": o.release } : {}), ...(o.environment ? { "deployment.environment.name": o.environment } : {}) })
  }
  resource: Dict[]
  body(entries: { item: Item; size: number }[]): string {
    return JSON.stringify({ resourceSpans: [{ resource: { attributes: this.resource }, scopeSpans: [{ scope: { name: "watch.tracing", version: VERSION }, spans: entries.map(({ item }) => item.span) }] }] })
  }
}

/** Isolated tracer. Workers: create per invocation and flush with ctx.waitUntil; parents are explicit.
 * Node entry point injects AsyncLocalStorage for nested + parallel span parents. */
export function createTracer(o: TraceOptions) {
  const context = o.context ?? { getStore: () => undefined, run: <T>(_value: TraceContext, fn: () => T) => fn() }
  const transport = new TraceTransport(o)
  const fetcher = o.fetch ?? globalThis.fetch
  async function startSpan<T>(name: string, attrs: Dict, fn: (span: Span) => T | Promise<T>, opts: StartSpanOptions = {}): Promise<T> {
    const parent = opts.parent === undefined ? context.getStore() : typeof opts.parent === "string" ? parseTraceparent(opts.parent) : opts.parent
    const c: TraceContext = { traceId: parent?.traceId ?? random(16), spanId: random(8), sampled: parent?.sampled ?? true }
    const start = Date.now(), tick = performance.now(), data = { ...attrs }
    let error: unknown, failed = false
    const span: Span = { ...c, setAttribute(k, v) { data[k] = v }, setError(e) { failed = true; error = e }, fetch: ((input, init) => tracedFetch(input, init, c)) as typeof fetch }
    try { return await context.run(c, () => fn(span)) }
    catch (e) { span.setError(e); throw e }
    finally {
      if (c.sampled) {
        const dur = Math.max(0, Math.round((performance.now() - tick) * 1000)), startUs = start * 1000
        const message = failed ? String(error instanceof Error ? error.message : error).slice(0, 1000) : undefined
        transport.push({ type: "span", uuid: c.spanId, ts: new Date(start).toISOString(), span: {
          traceId: c.traceId, spanId: c.spanId, ...(parent ? { parentSpanId: parent.spanId } : {}), name: name.slice(0, 300), kind: opts.kind ?? 1,
          startTimeUnixNano: `${startUs}000`, endTimeUnixNano: `${startUs + dur}000`, attributes: attributes(data), status: failed ? { code: 2, message } : { code: 1 },
          ...(failed ? { events: [{ name: "exception", timeUnixNano: `${startUs + dur}000`, attributes: attributes({ "exception.type": error instanceof Error ? error.name : "Error", "exception.message": message }) }] } : {}),
        } }, failed)
      }
    }
  }
  async function tracedFetch(input: RequestInfo | URL, init?: RequestInit, parent?: TraceContext): Promise<Response> {
    const req = new Request(input, init)
    const url = new URL(req.url)
    return startSpan(`${req.method} ${url.host}`, { "http.request.method": req.method, "url.full": scrubUrl(req.url) }, async (s) => {
      const headers = new Headers(req.headers)
      // An explicit caller-supplied traceparent is respected; otherwise inject the client span's context.
      if (!headers.has("traceparent")) headers.set("traceparent", traceparent(s))
      const r = await fetcher(new Request(req, { headers }))
      s.setAttribute("http.response.status_code", r.status)
      if (r.status >= 500) s.setError(new Error(`HTTP ${r.status}`))
      return r
    }, { kind: 3, parent })
  }
  return { startSpan, fetch: tracedFetch as typeof fetch, current: () => context.getStore(),
    flush: (timeout = 2000) => transport.flush(timeout), close: async (timeout = 2000) => { const ok = await transport.flush(timeout); transport.stop(); return ok }, transport: transport as Transport }
}
