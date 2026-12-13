// Small shared helpers: ids, safe JSON normalisation, key scrubbing, pattern matching, base64.
export type Dict = Record<string, unknown>

/** SDK version ($lib_version, batch sdk.version): generated from package.json at build time */
export { VERSION } from "./version.ts"
/** Canonical debug id: lowercase dashed UUID. Bun writes 32 hex digits without dashes, often uppercase
 * (`bun build --sourcemap`, also --compile); the injector, the runtime and the uploader all go through this,
 * and the server applies the same rule, so a source map is found by debug id alone. Other strings: lowercased. */
export function normalizeDebugId(id: unknown): string | undefined {
  if (typeof id !== "string" || !id) return undefined
  const h = id.trim().toLowerCase()
  return /^[0-9a-f]{32}$/.test(h) ? `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` : h
}
/** service id (docs/SERVICES.md): lowercase, trimmed, [^a-z0-9-] -> "-", max 63 chars; empty -> undefined */
export function normalizeService(v: unknown): string | undefined {
  if (v == null) return undefined
  const s = String(v).trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 63)
  return s || undefined
}
export const isObj = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v)
export const now = () => Date.now()
export const iso = (t = Date.now()) => new Date(t).toISOString()

const rnd = (n: number): Uint8Array => {
  const b = new Uint8Array(n)
  const c = (globalThis as { crypto?: Crypto }).crypto
  if (c?.getRandomValues) c.getRandomValues(b)
  else for (let i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256)
  return b
}

// UUIDv7 (RFC 9562): 48-bit ms timestamp, version 7, variant 10, random rest. Monotonic within one ms.
let lastMs = 0
let seq = 0
export function uuidv7(t = Date.now()): string {
  const b = rnd(16)
  // monotonic: same (or earlier) ms → counter + 1; counter overflow borrows the next ms
  if (t <= lastMs) { t = lastMs; seq++; if (seq > 0xfff) { t = ++lastMs; seq = 0 } } else { lastMs = t; seq = ((b[6] & 0x07) << 8) | b[7] }
  for (let i = 5; i >= 0; i--) { b[i] = t % 256; t = Math.floor(t / 256) }
  b[6] = 0x70 | (seq >> 8)
  b[7] = seq & 0xff
  b[8] = (b[8] & 0x3f) | 0x80
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

// Keys removed from props/extra/request (sentry-python data_collection denylist). `$`-prefixed and our own
// session/window ids are exempt, otherwise "session" would eat $session_id.
const DENY = /^(?:.*[_-])?(auth|authorization|token|secret|password|passwd|pwd|api[_-]?key|apikey|jwt|bearer|sso|saml|csrf|xsrf|credentials?|cookie|set[_-]cookie|session|sid|identity|private[_-]?key)$/i
const EXEMPT = new Set(["session_id", "window_id", "sessionid_hash"])
export const isDeniedKey = (k: string) => !k.startsWith("$") && !EXEMPT.has(k) && DENY.test(k.replace(/([a-z0-9])([A-Z])/g, "$1_$2"))

// JSON-safe copy: depth 3 objects deep below the given root, 1000 keys per level,
// strings capped, cycles/functions/errors/bigints turned into strings, denied keys "[Filtered]".
export function normalize(v: unknown, depth = 4, scrub = true, seen: unknown[] = []): unknown {
  if (v == null || typeof v === "boolean") return v
  if (typeof v === "number") return Number.isFinite(v) ? v : String(v)
  if (typeof v === "string") return v.length > 8192 ? v.slice(0, 8192) + "…" : v
  if (typeof v === "bigint") return v.toString()
  if (typeof v === "function") return `[Function: ${(v as { name?: string }).name || "anonymous"}]`
  if (typeof v === "symbol") return v.toString()
  if (v instanceof Date) return isNaN(+v) ? null : v.toISOString()
  if (v instanceof Error) return `${v.name}: ${v.message}`
  if (typeof v !== "object") return String(v)
  if (seen.includes(v)) return "[Circular]"
  if (depth <= 0) return Array.isArray(v) ? "[Array]" : "[Object]"
  const s = [...seen, v]
  if (Array.isArray(v)) return v.slice(0, 1000).map((x) => normalize(x, depth - 1, scrub, s))
  if (typeof (v as { toJSON?: unknown }).toJSON === "function") {
    try { return normalize((v as { toJSON(): unknown }).toJSON(), depth - 1, scrub, s) } catch { return "[toJSON failed]" }
  }
  const out: Dict = {}
  let n = 0
  for (const k in v as Dict) {
    if (n++ >= 1000) break
    let x: unknown
    try { x = (v as Dict)[k] } catch { x = "[getter threw]" }
    out[k] = scrub && isDeniedKey(k) ? "[Filtered]" : normalize(x, depth - 1, scrub, s)
  }
  return out
}

export type Pattern = string | RegExp
export const matches = (s: string, pats: Pattern[] | undefined, exact = false) =>
  !!pats?.some((p) => (typeof p === "string" ? (exact ? s === p : s.includes(p)) : p.test(s)))

export function toBase64(data: Uint8Array | ArrayBuffer | string): string {
  const b = typeof data === "string" ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data)
  const B = (globalThis as { Buffer?: { from(b: Uint8Array): { toString(e: string): string } } }).Buffer
  if (B) return B.from(b).toString("base64")
  let s = ""
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000))
  return btoa(s)
}

export const safe = <A extends unknown[], R>(fn: (...a: A) => R, fallback?: R) => (...a: A): R => {
  try { return fn(...a) } catch { return fallback as R }
}

// Token bucket: 50 burst, refill 10 per 10 s guards against error storms.
// Plain fields, no parameter properties: Node loads this file (via sourcemaps.ts, vite.ts) by type stripping.
export class Bucket {
  private tokens: number
  private at = Date.now()
  private cap: number
  private refill: number
  private perMs: number
  constructor(cap = 50, refill = 10, perMs = 10_000) {
    this.cap = cap
    this.refill = refill
    this.perMs = perMs
    this.tokens = cap
  }
  take(t = Date.now()): boolean {
    this.tokens = Math.min(this.cap, this.tokens + (Math.max(0, t - this.at) / this.perMs) * this.refill)
    this.at = t
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}

// Strip query-string values whose key looks secret (tokens in URLs end up in breadcrumbs and request.url).
export function scrubUrl(u: string): string {
  const q = u.indexOf("?")
  if (q < 0) return u
  const h = u.indexOf("#", q)
  const query = u.slice(q + 1, h < 0 ? undefined : h)
  const parts = query.split("&").map((p) => {
    const i = p.indexOf("=")
    const k = decodeURIComponentSafe(i < 0 ? p : p.slice(0, i))
    return i >= 0 && isDeniedKey(k) ? `${p.slice(0, i)}=%5BFiltered%5D` : p
  })
  return u.slice(0, q + 1) + parts.join("&") + (h < 0 ? "" : u.slice(h))
}
const decodeURIComponentSafe = (s: string) => { try { return decodeURIComponent(s) } catch { return s } }

// Request summary for error context: method, URL with secret query values filtered, allowlisted headers only
// (no cookies, no authorization).
const HEADER_ALLOW = new Set(["accept", "content-type", "content-length", "user-agent", "x-request-id", "referer", "cf-ray", "x-forwarded-proto", "host"])
export function requestInfo(req: { method: string; url: string; headers: { forEach(cb: (v: string, k: string) => void): void } }): Dict {
  const headers: Dict = {}
  try { req.headers.forEach((v, k) => { if (HEADER_ALLOW.has(k.toLowerCase())) headers[k] = v }) } catch { /* */ }
  let url = req.url
  try { url = scrubUrl(req.url) } catch { /* */ }
  return { method: req.method, url, headers }
}
