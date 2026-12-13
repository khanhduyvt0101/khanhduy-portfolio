/**
 * spend-guard client for product code (Bun, Node ≥ 20, Cloudflare Workers). Zero dependencies; copy this file into
 * the app (e.g. `src/lib/spend-guard.ts`). Source of truth: the cashbook service, `sdk/ts/spend-guard.ts`.
 *
 *   const guard = createSpendGuard({ url, client, secret, project: "acme", env: "prod" })
 *   const d = await guard.check({ vendor: "google-docai", feature: "bank-statement", usd: 0.75, subject: workspaceId })
 *   if (d.decision === "deny") return fallbackOr503()
 *   if (d.decision === "degrade") useCheaperPath()
 *   ...call the vendor...
 *   guard.report({ vendor: "google-docai", feature: "bank-statement", usd: actualCost, subject: workspaceId })
 *
 * Latency: check() NEVER waits on the network in the request path. It decides in-process (microseconds) from the
 * project's guard state (vendor statuses, rules with their spent, hot subjects, kill switches), refreshed in the
 * background every `ttl` s (60), plus what this process reported since the last refresh. So a product can gate a TTS call
 * without adding a round trip. Call `await guard.ready()` at boot so the first request already has state.
 *  - Before the first state arrives (or when Spend Guard is down and no state was ever loaded) it answers from
 *    policy immediately: allow in prod (`failOpen` default true for env "prod"), deny elsewhere.
 *  - Per-subject rules (user/workspace/IP) are enforced from the server's hot-subject list (subjects at ≥ 50% of
 *    their limit) plus this process's own counters.
 *  - Optional `checkRemote()` asks the server live (bounded by `timeoutMs`, default 300 ms, falls back to local) for
 *    slow, expensive paths where exactness matters more than a few ms (e.g. a $0.75 Document AI fallback).
 *  - report() batches usage events and sends them every 10 s / 100 events (Workers: pass waitUntil).
 */

export type Decision = "allow" | "degrade" | "deny"
export type GuardResult = {
  decision: Decision
  status: "ok" | "warn" | "over" | "killed" | "unknown"
  reason: string
  rule: number | null
  remaining: number | null
  source: "state" | "remote" | "offline"
}
export type CheckArgs = { vendor: string; feature?: string; usd?: number; subject?: string }
export type ReportArgs = CheckArgs & { usd: number; outcome?: "ok" | "denied" | "degraded" | "failed"; id?: string; ts?: string | Date }

export type SpendGuardOptions = {
  /** e.g. http://cashbook.internal:3950 (private network) or https://cashbook.example.com (public, behind an access proxy) */
  url: string
  client: string
  secret: string
  project: string
  env?: string
  failOpen?: boolean
  /** Access-proxy service token for the public URL's /v1/* (for runtimes that cannot reach the private network) */
  accessClientId?: string
  accessClientSecret?: string
  fetch?: typeof fetch
  /** Workers: keep the flush alive after the response (ctx.waitUntil) */
  waitUntil?: (p: Promise<unknown>) => void
  onError?: (e: unknown) => void
}

type State = {
  at: string
  ttl: number
  default: { decision: Decision; status: GuardResult["status"]; reason: string }
  vendors: Record<string, { decision: Decision; status: GuardResult["status"]; reason: string; remaining: number | null; rule: number | null }>
  rules: { id: number; vendor: string; feature: string; env: string; per: "total" | "subject"; period: "day" | "month"; limit: number; spent: number | null; action: "deny" | "degrade" }[]
  /** per-subject rules: spent of subjects at ≥ 50% of the limit, by rule id */
  subjects?: Record<string, Record<string, number>>
  kills: { id: number; vendor: string; feature: string; env: string; reason: string; until: string | null }[]
  nonProdDailyUsd: number
}

const enc = new TextEncoder()
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("")
const RANK: Record<Decision, number> = { allow: 0, degrade: 1, deny: 2 }
const m = (r: string, v: string) => r === "*" || r === v

/** one process-wide beforeExit hook flushes every guard (no listener per instance) */
const exitFlushers = new Set<() => Promise<void>>()
let exitHooked = false
function onNaturalExit(fn: () => Promise<void>) {
  exitFlushers.add(fn)
  if (exitHooked) return
  const proc = (globalThis as { process?: { once?: (ev: string, fn: () => void) => void } }).process
  if (typeof proc?.once !== "function") return
  exitHooked = true
  proc.once("beforeExit", () => {
    for (const f of exitFlushers) void f()
  })
}

function isState(x: unknown): x is State {
  const s = x as Partial<State> | null
  return !!s && Array.isArray(s.rules) && Array.isArray(s.kills) && typeof s.vendors === "object" && s.vendors !== null && typeof s.default === "object"
}

export function createSpendGuard(o: SpendGuardOptions) {
  const env = (o.env ?? "prod").toLowerCase() === "production" ? "prod" : (o.env ?? "prod").toLowerCase()
  const failOpen = o.failOpen ?? env === "prod"
  const f = o.fetch ?? fetch
  const base = o.url.replace(/\/$/, "")
  /** Workers: the current request's ctx.waitUntil (setWaitUntil per request; a singleton must not keep the first ctx) */
  let waitUntilFn = o.waitUntil
  let closed = false
  let key: Promise<CryptoKey> | null = null
  let state: State | null = null
  let stateAt = 0
  let pulling: Promise<void> | null = null
  /** spend this process reported since the last state pull, per vendor|feature|subject */
  let sinceState = new Map<string, number>()
  type Queued = { ev: Record<string, unknown>; k: string; usd: number }
  let queue: Queued[] = []
  /** batch being sent right now (counted locally until the server state includes it) */
  let inflight: Queued[] = []
  let flushing: Promise<void> | null = null
  /** no state pulls before this time (backoff while Spend Guard is unreachable) */
  let nextPullAt = 0
  let pullFails = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  async function post<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
    key ??= crypto.subtle.importKey("raw", enc.encode(o.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    const raw = JSON.stringify(body)
    const ts = String(Math.floor(Date.now() / 1000))
    const nonce = crypto.randomUUID().replace(/-/g, "")
    const digest = hex(await crypto.subtle.digest("SHA-256", enc.encode(raw)))
    const sig = hex(await crypto.subtle.sign("HMAC", await key, enc.encode(`${o.client}.${ts}.${nonce}.${digest}`)))
    const headers: Record<string, string> = { "content-type": "application/json", "x-spend-client": o.client, "x-spend-timestamp": ts, "x-spend-nonce": nonce, "x-spend-signature": sig }
    if (o.accessClientId && o.accessClientSecret) Object.assign(headers, { "cf-access-client-id": o.accessClientId, "cf-access-client-secret": o.accessClientSecret })
    // race our own timer too: a fetch that ignores its AbortSignal must never hold a request
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(`spend-guard ${path} timeout ${timeoutMs}ms`)), timeoutMs)))
    try {
      const r = await Promise.race([f(base + path, { method: "POST", headers, body: raw, signal: AbortSignal.timeout(timeoutMs) }), timeout])
      const j = (await r.json().catch(() => ({}))) as Record<string, unknown>
      if (!r.ok) throw new Error(`spend-guard ${path} ${r.status} ${String(j["error"] ?? "")}`)
      return j as T
    } finally {
      clearTimeout(timer)
    }
  }

  async function pull() {
    try {
      const st = await post<unknown>("/v1/guard/state", { project: o.project, env }, 3000)
      if (!isState(st)) throw new Error("spend-guard /v1/guard/state: unexpected body")
      state = st
      stateAt = Date.now()
      pullFails = 0
      // keep counting what the server can't have yet: events still queued or being sent
      sinceState = new Map()
      for (const q of [...inflight, ...queue]) if (q.usd > 0) sinceState.set(q.k, (sinceState.get(q.k) ?? 0) + q.usd)
    } catch (e) {
      o.onError?.(e)
      pullFails++
      nextPullAt = Date.now() + Math.min(300_000, 5_000 * 2 ** Math.min(pullFails - 1, 6)) // 5 s, 10 s, … ≤ 5 min; keep the last state
    }
  }

  /** kick a background refresh when stale; never awaited in the request path */
  function refreshIfStale() {
    if (pulling || Date.now() < nextPullAt) return
    if (state && Date.now() - stateAt <= (state.ttl ?? 60) * 1000) return
    pulling = pull().finally(() => (pulling = null))
    waitUntilFn?.(pulling)
  }

  /** await the first state (call at boot); resolves false after timeoutMs without throwing */
  async function ready(timeoutMs = 3000): Promise<boolean> {
    refreshIfStale()
    if (state) return true
    let t: ReturnType<typeof setTimeout> | undefined
    await Promise.race([pulling, new Promise((r) => (t = setTimeout(r, timeoutMs)))])
    clearTimeout(t)
    return state !== null
  }

  function local(s: State, a: CheckArgs): GuardResult {
    const feature = (a.feature ?? "*").toLowerCase()
    const vendor = a.vendor.toLowerCase()
    const subject = a.subject ?? ""
    const usd = a.usd ?? 0
    const now = new Date().toISOString()
    const kill = s.kills.find((k) => m(k.vendor, vendor) && m(k.feature, feature) && m(k.env, env) && (!k.until || k.until > now))
    if (kill) return { decision: "deny", status: "killed", reason: kill.reason, rule: null, remaining: 0, source: "state" }
    const v = s.vendors[vendor] ?? s.default
    let best: GuardResult = { decision: v.decision, status: v.status, reason: v.reason, rule: (v as { rule?: number | null }).rule ?? null, remaining: (v as { remaining?: number | null }).remaining ?? null, source: "state" }
    const mine = (vend: string, feat: string, subj: string | null) => {
      let t = 0
      for (const [k, n] of sinceState) {
        const [kv = "", kf = "", ks = ""] = k.split("|")
        if (m(vend, kv) && m(feat, kf) && (subj === null || ks === subj)) t += n
      }
      return t
    }
    for (const r of s.rules) {
      if (!m(r.vendor, vendor) || !m(r.feature, feature) || !m(r.env, env)) continue
      let spent: number
      if (r.per === "subject") {
        if (!subject) continue
        spent = (s.subjects?.[String(r.id)]?.[subject] ?? 0) + mine(r.vendor, r.feature, subject)
      } else {
        if (r.spent === null) continue
        spent = r.spent + mine(r.vendor, r.feature, null)
      }
      const left = r.limit - spent
      if (best.remaining === null || left < best.remaining) best = { ...best, remaining: Math.max(0, left) }
      // a stricter action wins; at the same action a per-subject rule is the more precise reason to name
      const sameButSubject = RANK[r.action] === RANK[best.decision] && best.decision !== "allow" && r.per === "subject"
      if (spent + usd > r.limit && (RANK[r.action] > RANK[best.decision] || sameButSubject)) best = { ...best, decision: r.action, reason: `rule #${r.id}: $${spent.toFixed(2)}/$${r.limit}`, rule: r.id }
    }
    if (env !== "prod" && !s.rules.some((r) => r.env === env)) {
      // project-wide default ceiling for this env: server remaining minus everything this process spent since
      const left = ((v as { remaining?: number | null }).remaining ?? s.nonProdDailyUsd) - mine("*", "*", null)
      if (usd > left) best = { ...best, decision: "deny", remaining: Math.max(0, left), reason: `${env}: over $${s.nonProdDailyUsd}/day` }
    }
    return best
  }

  /** Synchronous, no I/O: the decision for the request path. */
  function decide(a: CheckArgs): GuardResult {
    refreshIfStale()
    if (state) return local(state, a)
    return failOpen
      ? { decision: "allow", status: "unknown", reason: "no guard state yet (fail open in prod)", rule: null, remaining: null, source: "offline" }
      : { decision: "deny", status: "unknown", reason: "no guard state (fail closed outside prod)", rule: null, remaining: null, source: "offline" }
  }

  /** Same as decide(), as a Promise for call sites that prefer await. Adds no network wait. */
  async function check(a: CheckArgs): Promise<GuardResult> {
    return decide(a)
  }

  /** Live server decision for slow/expensive paths; bounded by timeoutMs, falls back to decide(). */
  async function checkRemote(a: CheckArgs, timeoutMs = 300): Promise<GuardResult> {
    try {
      const r = await post<GuardResult>("/v1/guard/check", { project: o.project, env, vendor: a.vendor, feature: (a.feature ?? "*").toLowerCase(), usd: a.usd ?? 0, subject: a.subject }, timeoutMs)
      return { ...r, source: "remote" }
    } catch (e) {
      o.onError?.(e)
      return decide(a)
    }
  }

  function report(a: ReportArgs) {
    const usd = Number(a.usd)
    if (!Number.isFinite(usd) || usd < 0) return
    const feature = (a.feature ?? "*").toLowerCase()
    const k = `${a.vendor.toLowerCase()}|${feature}|${a.subject ?? ""}`
    const counted = a.outcome === "denied" ? 0 : usd
    if (counted) sinceState.set(k, (sinceState.get(k) ?? 0) + counted)
    queue.push({ k, usd: counted, ev: {
      id: a.id ?? crypto.randomUUID(),
      project: o.project,
      env,
      vendor: a.vendor,
      feature,
      subject: a.subject,
      usd,
      outcome: a.outcome ?? "ok",
      ts: a.ts instanceof Date ? a.ts.toISOString() : (a.ts ?? new Date().toISOString()),
    } })
    if (queue.length >= 100) void schedule(0)
    else void schedule(10_000)
  }

  function schedule(ms: number) {
    if (closed) ms = 0
    if (timer && ms > 0) return
    if (timer) clearTimeout(timer)
    if (waitUntilFn) {
      // Workers: send now inside the request's waitUntil; reports arriving meanwhile join the running flush
      timer = null
      waitUntilFn(flush())
      return
    }
    timer = setTimeout(() => {
      timer = null
      void flush()
    }, ms)
    ;(timer as { unref?: () => void }).unref?.()
  }

  /** Send queued usage events. One flush at a time: concurrent callers share the running one. */
  function flush(): Promise<void> {
    if (flushing) return flushing
    const run = (async () => {
      {
        while (queue.length) {
          inflight = queue.splice(0, 500)
          try {
            const r = await post<{ rejected?: { i: number; reason: string }[] }>("/v1/usage", { events: inflight.map((q) => q.ev) }, 5000)
            // rejected events are invalid for good (wrong project/vendor/ts): drop them, but say so
            if (r.rejected?.length) o.onError?.(new Error(`spend-guard usage: ${r.rejected.length} event(s) rejected, first: ${r.rejected[0]?.reason ?? ""}`))
            inflight = []
          } catch (e) {
            o.onError?.(e)
            queue = [...inflight, ...queue] // put back in order; event ids make a resend safe
            inflight = []
            if (queue.length > 10_000) queue = queue.slice(-10_000) // never grow without bound
            retryLater()
            return
          }
        }
      }
    })()
    // clear only after assignment: an empty queue finishes synchronously, and clearing inside the async body would
    // leave a settled promise in `flushing` forever (every later flush() would return without sending)
    const p: Promise<void> = run.finally(() => {
      if (flushing === p) flushing = null
    })
    flushing = p
    return p
  }

  function retryLater() {
    if (waitUntilFn || timer) return // Workers: the next request's report() flushes again
    timer = setTimeout(() => {
      timer = null
      void flush()
    }, 30_000)
    ;(timer as { unref?: () => void }).unref?.()
  }

  /** Flush what is queued (call from graceful shutdown); resolves after timeoutMs at most. */
  async function close(timeoutMs = 3000): Promise<void> {
    closed = true // later report()s flush at once instead of waiting on a timer
    if (timer) clearTimeout(timer)
    timer = null
    let t: ReturnType<typeof setTimeout> | undefined
    await Promise.race([flush(), new Promise((r) => (t = setTimeout(r, timeoutMs)))])
    clearTimeout(t)
  }

  // Bun/Node: flush on a natural exit too (signals are the app's business: call close() in its shutdown hook)
  if (!o.waitUntil) onNaturalExit(flush)

  /** Workers: call at the start of each request with that request's ctx.waitUntil. */
  function setWaitUntil(fn: ((p: Promise<unknown>) => void) | undefined) {
    waitUntilFn = fn
  }

  /** check → run (or the degraded path) → report the real cost. */
  async function guarded<T>(a: CheckArgs, run: (d: GuardResult) => Promise<{ value: T; usd: number }>, onDeny: (d: GuardResult) => T | Promise<T>): Promise<T> {
    const d = decide(a)
    if (d.decision === "deny") {
      report({ ...a, usd: 0, outcome: "denied" })
      return onDeny(d)
    }
    try {
      const { value, usd } = await run(d)
      report({ ...a, usd, outcome: d.decision === "degrade" ? "degraded" : "ok" })
      return value
    } catch (e) {
      report({ ...a, usd: a.usd ?? 0, outcome: "failed" }) // a failed paid call usually still costs: count the estimate
      throw e
    }
  }

  return { decide, check, checkRemote, ready, report, flush, close, guarded, setWaitUntil, refresh: pull, _state: () => state }
}

export type SpendGuard = ReturnType<typeof createSpendGuard>
