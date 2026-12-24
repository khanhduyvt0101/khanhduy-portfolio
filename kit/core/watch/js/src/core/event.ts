// Error shape normalisation: Error / ErrorEvent / DOMException / plain object / primitive → exception values,
// `cause` chain (root cause first), debug ids. Semantics follow sentry-javascript (MIT) eventbuilder.ts,
// linkederrors.ts and utils/debug-ids.ts.
import type { Frame, StackParser } from "./stack.js"
import { isObj, normalize, normalizeDebugId, type Dict } from "./util.js"

export type Mechanism = { type: string; handled: boolean; synthetic?: boolean; exception_id?: number; parent_id?: number; source?: string }
export type ExceptionValue = { type: string; value: string; module?: string; mechanism?: Mechanism; stacktrace?: { frames: Frame[] } }

const isErrorLike = (e: unknown): e is Error =>
  e instanceof Error || (isObj(e) && typeof e.message === "string" && (typeof e.stack === "string" || typeof e.name === "string"))

const tagOf = (v: unknown) => Object.prototype.toString.call(v)

export function describe(v: unknown): string {
  if (typeof v === "string") return v
  try { return JSON.stringify(normalize(v, 3)) ?? String(v) } catch { return String(v) }
}

function framesOf(err: Error, parser: StackParser): Frame[] {
  const stack = err.stack || (err as unknown as Dict).stacktrace
  if (typeof stack !== "string") return []
  const ftp = (err as unknown as { framesToPop?: unknown }).framesToPop
  const pop = typeof ftp === "number" ? ftp : 0
  try { return parser(stack, 0, pop) } catch { return [] }
}

function one(err: Error, parser: StackParser): ExceptionValue {
  let value = typeof err.message === "string" ? err.message : String(err.message)
  // React minified errors carry the useful text in the URL; keep it whole
  if (/Minified React error #\d+;/i.test(value) && !value.includes("invariant=")) value = value.trim()
  const ex: ExceptionValue = { type: err.name || err.constructor?.name || "Error", value }
  const frames = framesOf(err, parser)
  if (frames.length) ex.stacktrace = { frames }
  return ex
}

export type Built = { values: ExceptionValue[]; extra?: Dict; synthetic?: boolean }

// Host of a fetch that got no response ("Load failed", "Failed to fetch"). Kept beside the error, never written into
// its message: the page's own code (and its beforeSend / ignoreErrors) compares the browser's exact text.
const fetchHosts = new WeakMap<object, string>()
export const noteFetchHost = (err: object, host: string) => { fetchHosts.set(err, host) }

/** Adds the host to the reported text of a failed fetch ("Load failed (api.example.com)"); the error itself stays as thrown. */
export function nameFetchHost(err: unknown, values: ExceptionValue[] | undefined) {
  let cur = err
  for (let i = 0; i < 6 && isObj(cur); i++) {
    const host = fetchHosts.get(cur)
    const message = (cur as { message?: unknown }).message
    if (host) for (const v of values ?? []) if (v.value === message) v.value = `${message} (${host})`
    cur = (cur as { cause?: unknown }).cause
  }
}

// Turn anything thrown into exception values. `syntheticStack` (an Error created at the capture call) gives
// primitives and plain objects a stack.
export function exceptionFrom(input: unknown, parser: StackParser, mechanism: Mechanism, syntheticStack?: Error): Built {
  let err: Error | undefined
  let extra: Dict | undefined
  let synthetic = false
  if (isObj(input) && "error" in input && tagOf(input) === "[object ErrorEvent]" && (input as { error?: unknown }).error) {
    input = (input as { error: unknown }).error
  }
  if (isErrorLike(input)) err = input
  else if (tagOf(input) === "[object DOMException]" || tagOf(input) === "[object DOMError]") {
    const d = input as { name?: string; message?: string; code?: number }
    const name = d.name || (tagOf(input) === "[object DOMError]" ? "DOMError" : "DOMException")
    err = Object.assign(new Error(d.message ? `${name}: ${d.message}` : name), { name })
    if (syntheticStack) err.stack = syntheticStack.stack
    if (d.code != null) extra = { code: d.code }
  } else {
    synthetic = true
    let type = "Error"
    let msg: string
    if (isObj(input)) {
      const ev = input as { type?: unknown; constructor?: { name?: string } }
      const isEvent = typeof Event !== "undefined" && input instanceof Event
      type = isEvent ? "Event" : ev.constructor?.name && ev.constructor.name !== "Object" ? ev.constructor.name : "Error"
      const keys = Object.keys(input).sort().slice(0, 10)
      msg = isEvent ? `Event \`${String(ev.type)}\` (type=${String(ev.type)}) captured as exception`
        : `Object captured as exception with keys: ${keys.join(", ") || "[object has no keys]"}`
      extra = { __serialized__: normalize(input, 3) }
    } else msg = typeof input === "string" ? input : describe(input)
    err = Object.assign(new Error(msg), { name: type })
    err.stack = syntheticStack?.stack ?? ""
  }
  const values: ExceptionValue[] = []
  // cause chain, max 5 (linkedErrors): thrown error last, root cause first
  const seen = new Set<unknown>()
  let cur: unknown = err
  let id = 0
  while (isErrorLike(cur) && !seen.has(cur) && values.length < 6) {
    seen.add(cur)
    const ex = one(cur, parser)
    ex.mechanism = id === 0 ? { ...mechanism, synthetic: synthetic || undefined, exception_id: 0 }
      : { type: "chained", source: "cause", handled: mechanism.handled, exception_id: id, parent_id: id - 1 }
    values.unshift(ex)
    cur = (cur as { cause?: unknown }).cause
    id++
  }
  if (cur != null && !isErrorLike(cur) && values.length && values.length < 6) {
    values.unshift({ type: "Cause", value: describe(cur), mechanism: { type: "chained", source: "cause", handled: mechanism.handled, exception_id: id, parent_id: id - 1 } })
  }
  // Error subclasses with extra enumerable fields (code, status, ...) are useful context
  if (!synthetic && err) {
    const own: Dict = {}
    for (const k of Object.keys(err)) if (!["stack", "message", "name", "cause", "framesToPop"].includes(k)) own[k] = (err as unknown as Dict)[k]
    if (Object.keys(own).length) extra = { ...extra, [err.name || "Error"]: normalize(own, 3) }
  }
  return { values, extra, synthetic }
}

// ---- debug ids (bundler-injected `_sentryDebugIds` map: stack string → id, native `_debugIds` wins)
// ids are canonicalised (normalizeDebugId), so bundles that registered Bun's undashed form still match by debug id
let dbgCache: { n: number; s?: object; d?: object; map: Map<string, string> } | undefined
export function debugIdMap(parser: StackParser): Map<string, string> {
  const g = globalThis as { _sentryDebugIds?: Record<string, string>; _debugIds?: Record<string, string> }
  const all = { ...g._sentryDebugIds, ...g._debugIds }
  const keys = Object.keys(all)
  if (dbgCache && dbgCache.n === keys.length && dbgCache.s === g._sentryDebugIds && dbgCache.d === g._debugIds) return dbgCache.map
  const map = new Map<string, string>()
  for (const k of keys) {
    const id = normalizeDebugId(all[k])
    if (!id) continue
    const frames = parser(k)
    for (let i = frames.length - 1; i >= 0; i--) {
      if (frames[i].filename) { map.set(frames[i].filename!, id); break }
    }
  }
  dbgCache = { n: keys.length, s: g._sentryDebugIds, d: g._debugIds, map }
  return map
}

export function applyDebugIds(values: ExceptionValue[], parser: StackParser): { type: string; code_file: string; debug_id: string }[] {
  const map = debugIdMap(parser)
  if (!map.size) return []
  const images = new Map<string, string>()
  for (const v of values) for (const f of v.stacktrace?.frames ?? []) {
    const id = f.filename ? map.get(f.filename) : undefined
    if (id) { f.debug_id = id; images.set(f.filename!, id) }
  }
  return [...images].map(([code_file, debug_id]) => ({ type: "sourcemap", code_file, debug_id }))
}
