// @kit/watch/browser: errors + product analytics + optional lazy replay, all sent to POST {host}/v1/batch.
import { Client, extensionNoise, ingestUrl, Scope, type Breadcrumb, type CoreOptions, type Hint, type Level, type User } from "../core/client.js"
import { FEEDBACK_EVENT, feedbackProps, type Feedback } from "../core/feedback.js"
import { logApi } from "../core/logs.js"
import { browserParser } from "../core/stack.js"
import type { Item, SendResult } from "../core/transport.js"
import { isObj, scrubUrl, uuidv7, VERSION, type Dict } from "../core/util.js"
import { consoleCrumbs, describeEl, domCrumbs, fetchCrumbs, globalHandlers, navigationCrumbs, onNavigate, xhrCrumbs } from "./instrument.js"

export type ReplayOptions = {
  /** privacy profile. "open" (default): only passwords, one-time codes, card fields and [data-watch-mask] are
   * masked. "mask-all": every text, input value and image/media element is masked. [data-watch-mask] / [data-watch-block]
   * markers work in both; `maskTextSelector`, `blockSelector`, `maskInputSelector` only add to the profile (tighten). */
  profile?: ReplayProfile
  sampleRate?: number; maskTextSelector?: string; blockSelector?: string
  /** mask every input value (always true in the "mask-all" profile) */
  maskAllInputs?: boolean
  /** extra CSS selector whose inputs are masked in addition to the sensitive defaults */
  maskInputSelector?: string
  /** rrweb custom events (type 5) added right after every full snapshot (Electron tags the renderer this way) */
  customEvents?: { tag: string; payload: unknown }[] | (() => { tag: string; payload: unknown }[])
  [k: string]: unknown
}
/** session replay privacy profiles (see ReplayOptions.profile) */
export type ReplayProfile = "mask-all" | "open"
/** web vitals (docs/HEATMAPS.md, appendix): one `$web_vitals` event per page view, sampled per page view */
export type WebVitalsOptions = { /** share of page views measured, 0..1 (default 1) */ sampleRate?: number }
/** heatmaps (docs/HEATMAPS.md): clicks, rage clicks, dead clicks as `$$heatmap` events */
export type HeatmapOptions = {
  /** how often buffered points are sent (default 5000 ms; also sent when the page is hidden) */
  flushIntervalMs?: number
  /** 3+ clicks within 1 s within 30 px add a `rageclick` point (default true) */
  rageClicks?: boolean
  /** clicks with no DOM mutation, scroll, selection or navigation within 2.5 s add a `deadclick` point (default true) */
  deadClicks?: boolean
}
/** a page view as seen by the lazy modules */
export type PageviewInfo = { id: string; path: string; url: string; at: number }
/** what the lazy vitals / heatmaps chunks may use of the SDK */
export interface ModuleHost {
  readonly opts: { debug?: boolean }
  capture(name: string, props?: Dict): string | undefined
  /** called on every $pageview (SPA navigations too) before it is captured: (previous page view, next page view) */
  onPageview(cb: (prev: PageviewInfo | undefined, next: PageviewInfo) => void): void
  /** called when the page is hidden or unloaded, right before the queue is flushed (beacon) */
  onHide(cb: () => void): void
  currentPageview(): PageviewInfo | undefined
}
type Scroll = { maxY: number; lastY: number; maxH: number; maxCY: number; lastCY: number; maxCH: number }
const clamp01 = (n: number) => Math.max(0, Math.min(1, n))
/** `$prev_pageview_*` scroll depth props (percentages are fractions 0..1, 1 when nothing scrolls) */
export function scrollProps(s: Scroll): Dict {
  return {
    $prev_pageview_last_scroll: s.lastY, $prev_pageview_last_scroll_percentage: s.maxH ? clamp01(s.lastY / s.maxH) : 1,
    $prev_pageview_max_scroll: s.maxY, $prev_pageview_max_scroll_percentage: s.maxH ? clamp01(s.maxY / s.maxH) : 1,
    $prev_pageview_last_content: s.lastCY, $prev_pageview_last_content_percentage: s.maxCH ? clamp01(s.lastCY / s.maxCH) : 1,
    $prev_pageview_max_content: s.maxCY, $prev_pageview_max_content_percentage: s.maxCH ? clamp01(s.maxCY / s.maxCH) : 1,
  }
}

export type BrowserOptions = CoreOptions & {
  persistence?: "localStorage+cookie" | "localStorage" | "cookie" | "sessionStorage" | "memory"
  crossSubdomainCookie?: boolean
  bootstrap?: { distinctID?: string; isIdentifiedID?: boolean }
  /** "history_change" (default): initial + SPA navigations; true: initial only; false: off */
  capturePageview?: boolean | "history_change"
  capturePageleave?: boolean
  autocapture?: boolean
  rageclick?: boolean
  /** window.onerror + onunhandledrejection */
  captureErrors?: boolean
  breadcrumbs?: false | { console?: boolean; fetch?: boolean; xhr?: boolean; history?: boolean; dom?: boolean }
  sessionIdleTimeoutSeconds?: number
  optOutByDefault?: boolean
  /** browser Do Not Track (navigator.doNotTrack = "1") counts as opted out (default false) */
  respectDnt?: boolean
  /** Global Privacy Control (navigator.globalPrivacyControl = true) counts as opted out (default true). A privacy
   * signal wins over a stored opt-in and is checked before anything is stored: no id, cookie or replay. */
  respectGpc?: boolean
  errorsIgnoreConsent?: boolean
  replay?: boolean | ReplayOptions
  /** Core Web Vitals (LCP, INP, CLS, FCP, TTFB with attribution) as one `$web_vitals` event per page view; default on.
   * Loaded lazily (web-vitals, Apache-2.0) after init, so the core bundle does not carry it. */
  webVitals?: boolean | WebVitalsOptions
  /** click / rage click / dead click heatmaps as `$$heatmap` events; default on, loaded lazily after init.
   * Scroll depth (`$prev_pageview_*` on $pageview / $pageleave) is always on with pageviews. */
  heatmaps?: boolean | HeatmapOptions
  /** analytics counterpart of beforeSend: return null to drop */
  beforeCapture?: (item: Item) => Item | null | undefined
  loaded?: (w: BrowserWatch) => void
}

// e: [session id, entry props] of the current session; i: first-touch {r: referrer, u: url} for $initial_* (set once)
type State = { d: string; v: string; u: "anonymous" | "identified"; p: Dict; s?: [number, string, number]; g?: Record<string, string>; r?: [string, boolean]; e?: [string, Dict]; i?: { r: string; u: string } }
const DAY = 86400_000
const g = globalThis as unknown as Window & typeof globalThis
const hasDom = typeof window !== "undefined" && typeof document !== "undefined"
const tryIt = <T>(f: () => T, d?: T): T => { try { return f() } catch { return d as T } }

// ------------------------------------------------------------------ attribution
/** URL params copied as campaign props */
export const CAMPAIGN_PARAMS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "gclid", "gad_source", "gclsrc", "dclid",
  "gbraid", "wbraid", "fbclid", "msclkid", "twclid", "li_fat_id", "mc_cid", "igshid", "ttclid", "rdt_cid", "irclid"]
function campaign(url: string): Dict {
  const out: Dict = {}
  tryIt(() => { const q = new URL(url).searchParams; for (const k of CAMPAIGN_PARAMS) { const v = q.get(k); if (v) out[k] = v } })
  return out
}
const refDomain = (ref: string) => (ref ? tryIt(() => new URL(ref).host, "$direct") : "$direct")
/** $session_entry_* (url, pathname, host, referrer, referring domain, campaign params) for the page that started a session */
export function sessionEntryProps(url: string, ref: string): Dict {
  const u = scrubUrl(url)
  const out: Dict = { $session_entry_url: u, $session_entry_referrer: ref || "$direct", $session_entry_referring_domain: refDomain(ref) }
  tryIt(() => { const x = new URL(url); out.$session_entry_host = x.host; out.$session_entry_pathname = x.pathname })
  for (const [k, v] of Object.entries(campaign(url))) out[`$session_entry_${k}`] = v
  return out
}
/** $initial_* person props (set once) from the first-touch referrer + url */
export function initialPersonProps(i: { r: string; u: string }): Dict {
  const out: Dict = { $initial_referrer: i.r || "$direct", $initial_referring_domain: refDomain(i.r), $initial_current_url: scrubUrl(i.u) }
  tryIt(() => { const x = new URL(i.u); out.$initial_host = x.host; out.$initial_pathname = x.pathname })
  for (const [k, v] of Object.entries(campaign(i.u))) out[`$initial_${k}`] = v
  return out
}

// ------------------------------------------------------------------ storage

function cookieDomain(): string {
  const h = location.hostname
  if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":")) return ""
  const parts = h.split(".")
  for (let i = parts.length - 2; i >= 0; i--) {
    const d = parts.slice(i).join(".")
    document.cookie = `wt_probe=1;domain=.${d};path=/;SameSite=Lax`
    if (document.cookie.includes("wt_probe=1")) {
      document.cookie = `wt_probe=;domain=.${d};path=/;expires=Thu, 01 Jan 1970 00:00:00 GMT`
      return d
    }
  }
  return ""
}

class Store {
  private mem = new Map<string, string>()
  private domain: string | undefined
  constructor(readonly kind: NonNullable<BrowserOptions["persistence"]>, private crossSub: boolean) {}
  /** the cookie domain is probed (a cookie write) only when a cookie is really written, never on reads */
  private cookieDomain(): string {
    if (this.domain === undefined) this.domain = hasDom && this.crossSub ? tryIt(cookieDomain, "") : ""
    return this.domain
  }
  private ls(write = true): Storage | null {
    if (this.kind === "memory" || this.kind === "cookie") return null
    return tryIt(() => {
      const s = this.kind === "sessionStorage" ? sessionStorage : localStorage
      if (write) { s.setItem("wt_t", "1"); s.removeItem("wt_t") }
      return s
    }, null)
  }
  get(k: string): string | null {
    const s = this.ls(false)
    const v = s ? tryIt(() => s.getItem(k), null) : this.mem.get(k) ?? null
    if (v != null || !this.kind.includes("cookie") || !hasDom) return v
    const m = tryIt(() => document.cookie.match(new RegExp(`(?:^|; )${k}=([^;]*)`)), null)
    return m ? tryIt(() => decodeURIComponent(m[1]), null) : null
  }
  set(k: string, v: string | null, cookieValue?: string) {
    const s = this.ls()
    if (s) tryIt(() => (v == null ? s.removeItem(k) : s.setItem(k, v)))
    else if (v == null) this.mem.delete(k)
    else this.mem.set(k, v)
    if (this.kind.includes("cookie") && hasDom) tryIt(() => {
      const c = v == null ? "" : encodeURIComponent(cookieValue ?? v)
      const exp = v == null ? "Thu, 01 Jan 1970 00:00:00 GMT" : new Date(Date.now() + 365 * DAY).toUTCString()
      const d = this.cookieDomain()
      document.cookie = `${k}=${c};expires=${exp};path=/;SameSite=Lax${d ? `;domain=.${d}` : ""}${location.protocol === "https:" ? ";Secure" : ""}`
    })
  }
  session(k: string, v?: string): string | null {
    // memory mode touches no browser storage at all, session keys included
    const s = this.kind === "memory" ? null : tryIt(() => sessionStorage, null)
    if (v === undefined) return s ? tryIt(() => s.getItem(k), null) : this.mem.get("s:" + k) ?? null
    if (s) tryIt(() => s.setItem(k, v))
    else this.mem.set("s:" + k, v)
    return v
  }
}

// ------------------------------------------------------------------ autocapture helpers

const SENSITIVE_INPUT = (el: Element) => {
  const t = el.tagName
  if (t === "SELECT" || t === "TEXTAREA" || (el as HTMLElement).isContentEditable) return true
  if (t !== "INPUT") return false
  return !["button", "submit", "reset", "checkbox", "radio"].includes(((el as HTMLInputElement).type || "").toLowerCase())
}
const CC_SSN = /^(?:(4[0-9]{12}(?:[0-9]{3})?)|(5[1-5][0-9]{14})|(6(?:011|5[0-9]{2})[0-9]{12})|(3[47][0-9]{13})|(3(?:0[0-5]|[68][0-9])[0-9]{11})|((?:2131|1800|35[0-9]{3})[0-9]{11}))$|^\d{3}-?\d{2}-?\d{4}$/
const ACTIONABLE = "a,button,[role=button],[role=link],[role=menuitem],[role=tab],[role=checkbox],input,select,textarea,label,summary,[data-watch]"
const IGNORE = "[data-watch-ignore],.ph-no-capture,.watch-no-capture"

function ownText(el: Element): string {
  if (SENSITIVE_INPUT(el)) return ""
  let t = ""
  el.childNodes.forEach((n) => { if (n.nodeType === 3) t += n.textContent ?? "" })
  t = t.replace(/\s+/g, " ").trim()
  if (!t && (el.tagName === "BUTTON" || el.tagName === "A")) t = ((el as HTMLElement).innerText ?? el.textContent ?? "").replace(/\s+/g, " ").trim()
  return t && !CC_SSN.test(t.replace(/[- ]/g, "")) ? t.slice(0, 255) : ""
}

// `$elements_chain` string format (read by heatmaps and HogQL queries).
export function elementsChain(target: Element): string {
  const out: string[] = []
  let el: Element | null = target
  for (let i = 0; el && i < 10 && el.tagName !== "BODY" && el.tagName !== "HTML"; i++, el = el.parentElement) {
    const sensitive = SENSITIVE_INPUT(el)
    const attrs: Record<string, string> = {}
    const classes = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).sort() : []
    for (const a of Array.from(el.attributes)) {
      const n = a.name
      if (n === "value" || n === "style" || /^on/.test(n)) continue
      if (sensitive && !["name", "id", "class", "aria-label", "type"].includes(n)) continue
      if (n === "id") attrs.attr_id = a.value
      else if (n !== "href") attrs[`attr__${n}`] = a.value.slice(0, 255)
    }
    const href = el.getAttribute("href")
    if (href && !sensitive) attrs.href = scrubUrl(href).slice(0, 2048)
    const text = ownText(el)
    if (text) attrs.text = text
    const parent: Element | null = el.parentElement
    if (parent) {
      const sibs = Array.from(parent.children)
      attrs["nth-child"] = String(sibs.indexOf(el) + 1)
      attrs["nth-of-type"] = String(sibs.filter((s) => s.tagName === el!.tagName).indexOf(el) + 1)
    }
    const esc = (s: string) => s.replace(/"/g, '\\"')
    const body = Object.keys(attrs).sort().map((k) => `${esc(k)}="${esc(attrs[k])}"`).join("")
    out.push(el.tagName.toLowerCase() + classes.map((c) => "." + c.replace(/"/g, "")).join("") + ":" + body)
  }
  return out.join(";")
}

// ------------------------------------------------------------------ the SDK

export class BrowserWatch implements ModuleHost {
  client?: Client
  /** log.info("msg", attrs): log items with distinct/session ids */
  readonly log = logApi((l, m, a) => this.client?.emitLog(l, m, a))
  opts!: BrowserOptions
  globalScope = new Scope()
  private stack: Scope[] = []
  private store!: Store
  /** the configured persistence; `store` is a memory store while this browser is opted out */
  private persist!: Store
  /** this page's opt-out ("0") / opt-in ("1") call, authoritative for this page even if storing it failed */
  private choice?: "0" | "1"
  private st!: State
  private ckey = ""
  private sessionProps: Dict = {}
  private pv?: PageviewInfo
  private pvCbs: ((prev: PageviewInfo | undefined, next: PageviewInfo) => void)[] = []
  private hideCbs: (() => void)[] = []
  private sc: Scroll = { maxY: 0, lastY: 0, maxH: 0, maxCY: 0, lastCY: 0, maxCH: 0 }
  private scrollQueued = false
  private modules: { stop(): void }[] = []
  private nativeFetch?: typeof fetch
  private keepaliveBytes = 0
  private keepaliveCount = 0
  private sessionCbs: ((sid: string, wid: string) => void)[] = []
  private replay?: { stop(): void; flush(): void }
  private clicks: { x: number; y: number; t: number }[] = []
  private lastActivity = 0
  private initialSent = false

  init(opts: BrowserOptions): this {
    if (this.client) return this
    try {
      this.opts = opts
      this.ckey = `wt_${(opts.key || "nokey").replace(/[^\w-]/g, "").slice(0, 32)}`
      this.persist = new Store(opts.persistence ?? "localStorage+cookie", opts.crossSubdomainCookie !== false)
      // GPC / DNT / a stored opt-out are read before anything is written: an opted-out browser keeps its id in memory
      this.store = this.hasOptedOut() ? new Store("memory", false) : this.persist
      this.st = this.load()
      this.nativeFetch = hasDom && typeof fetch === "function" ? fetch.bind(g) : undefined
      const base = ingestUrl(opts.host)
      const own = (u: string) => !!u && (u.startsWith(base) || u.includes("/v1/batch?k="))
      this.client = new Client(opts, {
        sdkName: "watch.browser", parser: browserParser, platform: "javascript", defaultService: "web",
        scopes: () => [this.globalScope, ...this.stack], crumbs: () => this.globalScope,
        decorate: (it) => this.decorate(it), send: (b, gz) => this.send(b, gz),
        gzip: typeof CompressionStream !== "undefined" && typeof Response !== "undefined" ? gzipStream : null,
        contexts: hasDom ? { browser: { name: "browser" }, page: { url: location.href } } : undefined,
        ignore: extensionNoise(typeof location !== "undefined" ? location.protocol : undefined),
      })
      const c = this.client
      const gate = c.enqueue.bind(c)
      c.enqueue = (it, urgent) => {
        if (this.hasOptedOut() && !(it.type === "error" && opts.errorsIgnoreConsent)) return
        gate(it, urgent)
      }
      if (!hasDom) return this
      const add = (b: Breadcrumb) => c.addBreadcrumb(b)
      const bc: { console?: boolean; fetch?: boolean; xhr?: boolean; history?: boolean; dom?: boolean } = opts.breadcrumbs === false ? {} : { console: true, fetch: true, xhr: true, history: true, dom: true, ...opts.breadcrumbs }
      if (bc.console) consoleCrumbs(add)
      if (bc.fetch) fetchCrumbs(add, own)
      if (bc.xhr) xhrCrumbs(add, own)
      if (bc.history) navigationCrumbs(add)
      if (bc.dom) domCrumbs(add)
      if (opts.captureErrors !== false) globalHandlers((err, mech, x) => {
        // window.onerror without an Error (or a stackless one): use the location the browser gave us
        if (mech === "onerror" && x?.url && !(err instanceof Error && /\n\s*(at |\S*@)/.test(err.stack ?? ""))) {
          const e = err instanceof Error ? err : new Error(typeof err === "string" ? err : String(x.msg))
          e.stack = `${e.name}: ${e.message}\n    at ? (${x.url}:${x.line ?? 0}:${x.col ?? 0})`
          err = e
        }
        c.captureException(err, { mechanism: { type: mech, handled: false }, level: "error" })
      })
      const pvMode = opts.capturePageview ?? "history_change"
      if (pvMode) {
        this.pageview()
        if (pvMode === "history_change") onNavigate((from, to) => {
          const a = new URL(from), b = new URL(to)
          if (a.pathname !== b.pathname || a.search !== b.search) this.pageview()
        })
      }
      if (opts.autocapture !== false) this.autocapture()
      for (const ev of ["click", "keydown", "scroll", "touchstart"]) addEventListener(ev, () => this.activity(), { capture: true, passive: true })
      const hide = (leave: boolean) => tryIt(() => this.unload(leave))
      addEventListener("onpagehide" in g ? "pagehide" : "unload", () => hide(opts.capturePageleave !== false))
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") hide(false) })
      addEventListener("online", () => void c.transport.run())
      addEventListener("scroll", () => this.scrollSoon(), { capture: true, passive: true })
      this.maybeReplay()
      this.lazyModules()
      opts.loaded?.(this)
    } catch (e) {
      if (opts?.debug) console.warn("[watch] init failed", e)
    }
    return this
  }

  // ---------------------------------------------------------------- identity + persistence
  private load(): State {
    const raw = this.store.get(this.ckey)
    let st: Partial<State> = {}
    if (raw) st = tryIt(() => JSON.parse(raw), {}) ?? {}
    if (!st.d) {
      const id = uuidv7()
      const b = this.opts.bootstrap
      st = { d: b?.distinctID ?? id, v: id, u: b?.distinctID && b.isIdentifiedID ? "identified" : "anonymous", p: {} }
    }
    st.v ??= uuidv7()
    st.p ??= {}
    st.u ??= "anonymous"
    if (!st.i && hasDom) st.i = { r: tryIt(() => document.referrer, ""), u: tryIt(() => location.href, "") }
    const out = st as State
    this.st = out
    this.save()
    return out
  }
  private save() {
    // another tab may have opted this browser out since this page started: never store the id again
    if (this.store === this.persist && this.hasOptedOut()) this.store = new Store("memory", false)
    const { d, v, u, s } = this.st
    this.store.set(this.ckey, JSON.stringify(this.st), JSON.stringify({ d, v, u, s }))
  }

  /** [session_id, window_id]; rotates after idle timeout (30 min) or 24 h. readOnly calls don't extend it */
  session(readOnly?: boolean): [string, string]
  /** Passive replay reads neither create nor rotate an expired session. */
  session(readOnly: true, rotate: false): [string, string] | null
  session(readOnly = false, rotate = true): [string, string] | null {
    const t = Date.now()
    const fresh = tryIt(() => JSON.parse(this.store.get(this.ckey) ?? "null") as State | null, null)
    if (fresh?.s && (!this.st.s || fresh.s[0] > this.st.s[0]) && fresh.d === this.st.d) this.st.s = fresh.s // another tab
    const idle = Math.min(36_000, Math.max(60, this.opts.sessionIdleTimeoutSeconds ?? 1800)) * 1000
    let [last, sid, start] = this.st.s ?? [0, "", 0]
    let wid = this.store.session(this.ckey + "_w") ?? ""
    let rotated = false
    if (!sid || t - last > idle || t - start > DAY) {
      if (!rotate) return null
      sid = uuidv7(t); start = t; last = t; rotated = true
      wid = this.store.session(this.ckey + "_w", uuidv7(t))!
    }
    if (!wid) wid = this.store.session(this.ckey + "_w", uuidv7(t))!
    if (!readOnly) last = t
    if (rotated || !readOnly) { this.st.s = [last, sid, start]; this.save() }
    if (rotated) for (const cb of this.sessionCbs) tryIt(() => cb(sid, wid))
    return [sid, wid]
  }
  onSession(cb: (sid: string, wid: string) => void) { this.sessionCbs.push(cb) }
  private activity() {
    const t = Date.now()
    if (t - this.lastActivity < 5000) return
    this.lastActivity = t
    this.session(false)
  }

  private decorate(it: Item) {
    if (!this.st) return
    it.distinct_id ??= this.st.d
    it.device_id = this.st.v
    const [sid, wid] = it.type === "replay"
      ? this.session(true, false) ?? []
      : this.session(it.type !== "event" || it.name === "$pageleave")
    it.session_id = sid
    it.window_id = wid
    if (it.type === "error" && hasDom) it.request = { url: scrubUrl(location.href), headers: { Referer: document.referrer || undefined, "User-Agent": navigator.userAgent } }
  }

  /** entry props of the current session: computed on the session's first event, persisted so every tab and every
   *  later page of the session carries the same entry url/referrer/UTM */
  private entryProps(sid: string): Dict {
    if (!hasDom) return {}
    if (this.st.e?.[0] !== sid) {
      const fresh = tryIt(() => JSON.parse(this.store.get(this.ckey) ?? "null") as State | null, null)
      if (fresh?.e?.[0] === sid) this.st.e = fresh.e // another tab started this session
      else { this.st.e = [sid, sessionEntryProps(location.href, document.referrer)]; this.save() }
    }
    return this.st.e![1]
  }

  private autoProps(): Dict {
    if (!hasDom) return { $lib: "watch-js", $lib_version: VERSION }
    const ref = document.referrer
    return {
      $current_url: scrubUrl(location.href), $host: location.host, $pathname: location.pathname,
      $referrer: ref || "$direct", $referring_domain: ref ? tryIt(() => new URL(ref).host, "$direct") : "$direct",
      $screen_height: screen?.height, $screen_width: screen?.width, $viewport_height: innerHeight, $viewport_width: innerWidth,
      $browser_language: navigator.language, $lib: "watch-js", $lib_version: VERSION, $pageview_id: this.pv?.id,
    }
  }

  // ---------------------------------------------------------------- analytics API
  capture(name: string, props?: Dict, opts?: { timestamp?: Date | number | string; send_instantly?: boolean; $set?: Dict; $set_once?: Dict }): string | undefined {
    const c = this.client
    if (!c || !name || this.hasOptedOut()) return
    return tryIt(() => {
      let it: Item | null | undefined = c.base("event", opts?.timestamp)
      it.name = String(name)
      const entry = tryIt(() => this.entryProps(this.session(true)[0]), {})
      const p: Dict = { ...this.autoProps(), ...entry, ...this.st.p, ...this.sessionProps, ...(isObj(props) ? props : {}) }
      if (this.st.g && Object.keys(this.st.g).length) p.$groups = { ...this.st.g }
      it.props = p
      if (opts?.$set) it.$set = opts.$set
      // first event of each page load: first-touch $initial_* as $set_once (the server keeps only the first value)
      const initial = !this.initialSent && this.st.i ? initialPersonProps(this.st.i) : null
      if (initial) this.initialSent = true
      if (opts?.$set_once || initial) it.$set_once = { ...initial, ...opts?.$set_once }
      if (this.opts.beforeCapture) it = this.opts.beforeCapture(it)
      if (!it) return undefined
      c.enqueue(it, !!opts?.send_instantly)
      return it.uuid as string
    })
  }

  /** headless feedback (docs/FEEDBACK.md): captures `$feedback` with kind/rating/reason/text + context ids; carries the
   * current session/window id like every capture. Returns the event uuid, undefined when kind is invalid. */
  feedback(f: Feedback, opts?: { timestamp?: Date | number | string; send_instantly?: boolean }): string | undefined {
    const p = tryIt(() => feedbackProps(f), null)
    if (!p) { if (this.opts?.debug) console.warn("[watch] feedback: kind must be one of scan_correction | cancel_reason | paywall_reason | thumbs | free_text"); return }
    return this.capture(FEEDBACK_EVENT, p, opts)
  }

  private item(type: string, fields: Dict) {
    const c = this.client
    if (!c || this.hasOptedOut()) return
    tryIt(() => c.enqueue(Object.assign(c.base(type), fields)))
  }

  identify(id?: string | number, $set?: Dict, $setOnce?: Dict) {
    if (!this.client || id == null || id === "" || this.hasOptedOut()) return
    const nid = String(id)
    if (["undefined", "null", "anonymous", "0", "[object Object]"].includes(nid.toLowerCase())) return
    const prev = this.st.d
    if (nid !== prev && this.st.u === "anonymous") {
      this.st.d = nid
      this.st.u = "identified"
      this.save()
      const initial = this.st.i ? initialPersonProps(this.st.i) : {}
      this.item("identify", { distinct_id: nid, props: { $anon_distinct_id: prev, $device_id: this.st.v }, $set: $set ?? {}, $set_once: { ...initial, ...$setOnce } })
      return
    }
    if (nid !== prev) { this.st.d = nid } // identified → other id: no merge (call reset() first)
    this.st.u = "identified"
    this.save()
    if ($set || $setOnce) this.setPersonProperties($set, $setOnce)
  }

  setPersonProperties($set?: Dict, $setOnce?: Dict) {
    if (!$set && !$setOnce) return
    this.capture("$set", {}, { $set: $set ?? {}, $set_once: $setOnce ?? {} })
  }

  alias(alias: string, original = this.st?.d) {
    if (!alias || !original) return
    if (alias === original) return this.identify(alias)
    this.item("alias", { distinct_id: original, props: { alias: String(alias), distinct_id: original } })
  }

  group(type: string, key: string | number, props?: Dict) {
    if (!this.st || !type || key == null) return
    this.st.g = { ...this.st.g, [type]: String(key) }
    this.save()
    this.item("group", { group: { type, key: String(key), $set: props ?? {} } })
  }
  resetGroups() { if (this.st) { this.st.g = {}; this.save() } }

  register(props: Dict) { if (this.st && isObj(props)) { Object.assign(this.st.p, props); this.save() } }
  register_once(props: Dict, defaultValue?: unknown) {
    if (!this.st || !isObj(props)) return
    for (const k in props) if (!(k in this.st.p) || this.st.p[k] === defaultValue) this.st.p[k] = props[k]
    this.save()
  }
  register_for_session(props: Dict) { Object.assign(this.sessionProps, props) }
  unregister(k: string) { if (this.st) { delete this.st.p[k]; this.save() } }
  unregister_for_session(k: string) { delete this.sessionProps[k] }
  get_property(k: string) { return this.st?.p[k] }
  get_distinct_id() { return this.st?.d ?? "" }
  getDeviceId() { return this.st?.v ?? "" }
  getSessionId() { return this.st ? this.session(true)[0] : "" }
  getWindowId() { return this.st ? this.session(true)[1] : "" }

  /** new anonymous id, new session, super props and groups cleared; device id kept unless all; consent kept */
  reset(all = false) {
    if (!this.st) return
    const id = uuidv7()
    // a new anonymous person: first touch is the current page
    this.st = { d: id, v: all ? id : this.st.v, u: "anonymous", p: {}, i: hasDom ? { r: tryIt(() => document.referrer, ""), u: tryIt(() => location.href, "") } : undefined }
    this.initialSent = false
    this.sessionProps = {}
    this.save()
    this.session(false)
    this.globalScope.setUser(null)
  }

  // ---------------------------------------------------------------- consent
  private consentKey() { return this.ckey + "_consent" }
  /** a browser privacy signal is on: Global Privacy Control (unless respectGpc is false) or Do Not Track (respectDnt) */
  privacySignal(): boolean {
    if (!hasDom) return false
    const nav = navigator as Navigator & { globalPrivacyControl?: boolean }
    if (this.opts.respectGpc !== false && nav.globalPrivacyControl === true) return true
    return !!this.opts.respectDnt && (nav.doNotTrack === "1" || (g as unknown as Dict).doNotTrack === "1")
  }
  hasOptedOut(): boolean {
    if (!this.persist) return false
    if (this.privacySignal()) return true
    // this page's own choice wins (a storage write that failed must not undo an opt-out)
    if (this.choice !== undefined) return this.choice === "0"
    const c = this.persist.get(this.consentKey())
    if (c === "1") return false
    if (c === "0") return true
    return !!this.opts.optOutByDefault
  }
  optOut() {
    if (!this.persist) return
    this.choice = "0"
    this.replay?.stop()
    this.replay = undefined
    for (const m of this.modules) tryIt(() => m.stop())
    this.modules = []
    // nothing collected before the switch leaves after it (errors excepted)
    const t = this.client?.transport
    if (t) { t.q = t.q.filter((e) => e.item.type === "error"); t.replay = [] }
    // under a browser signal nothing was stored and nothing is written now
    if (this.store !== this.persist) return
    this.persist.set(this.consentKey(), "0")
    // forget the stored id and session: this page continues with a fresh id kept in memory only
    this.persist.set(this.ckey, null)
    tryIt(() => sessionStorage.removeItem(this.ckey + "_w"))
    this.store = new Store("memory", false)
    this.reset(true)
  }
  optIn() {
    if (!this.persist || this.privacySignal()) return
    this.choice = "1"
    this.persist.set(this.consentKey(), "1")
    if (this.store !== this.persist) { this.store = this.persist; this.save() }
    this.capture("$opt_in")
    this.maybeReplay()
    if (hasDom && !this.modules.length) this.lazyModules()
  }
  opt_out_capturing() { this.optOut() }
  opt_in_capturing() { this.optIn() }
  has_opted_out_capturing() { return this.hasOptedOut() }

  // ---------------------------------------------------------------- pageviews + autocapture
  pageview(props?: Dict) {
    if (!hasDom) return
    const t = Date.now()
    const id = uuidv7(t)
    const p: Dict = { $title: document.title }
    const prev = this.pv
    if (prev) Object.assign(p, { $prev_pageview_id: prev.id, $prev_pageview_pathname: prev.path, $prev_pageview_duration: (t - prev.at) / 1000 }, this.scrollNow())
    tryIt(() => new URLSearchParams(location.search).forEach((v, k) => { if (/^(utm_\w+|ref)$/.test(k) || CAMPAIGN_PARAMS.includes(k)) p[k] = v }))
    const next = { id, path: location.pathname, url: location.href, at: t }
    for (const cb of this.pvCbs) tryIt(() => cb(prev, next))
    this.pv = next
    this.sc = { maxY: 0, lastY: 0, maxH: 0, maxCY: 0, lastCY: 0, maxCH: 0 }
    tryIt(() => this.scrollTrack())
    this.capture("$pageview", { ...p, ...props })
  }

  private autocapture() {
    const handler = (e: Event) => tryIt(() => {
      if (this.hasOptedOut()) return
      let t = e.target as Element | null
      if (!t || t.nodeType !== 1) t = (t as Node | null)?.parentElement ?? null
      if (!t || t.closest(IGNORE)) return
      const target = e.type === "submit" ? t : t.closest(ACTIONABLE)
      if (e.type === "click" && this.opts.rageclick !== false) this.rage(e as MouseEvent, t)
      if (!target) return
      if (target.tagName === "INPUT" && ["password", "hidden"].includes((target as HTMLInputElement).type)) return
      this.capture("$autocapture", { $event_type: e.type, $elements_chain: elementsChain(target), $el_text: ownText(target) || undefined })
    })
    document.addEventListener("click", handler, true)
    document.addEventListener("submit", handler, true)
  }

  private rage(e: MouseEvent, t: Element) {
    const now = Date.now()
    const last = this.clicks[this.clicks.length - 1]
    if (last && (Math.abs(e.clientX - last.x) + Math.abs(e.clientY - last.y) > 30 || now - last.t > 1000)) this.clicks = []
    this.clicks.push({ x: e.clientX, y: e.clientY, t: now })
    if (this.clicks.length === 3) this.capture("$rageclick", { $elements_chain: elementsChain(t), $el_text: ownText(t) || undefined })
  }

  // ---------------------------------------------------------------- errors API
  captureException(err: unknown, hint?: Hint) { return this.client?.captureException(err, hint) }
  captureMessage(msg: string, levelOrHint?: Level | Hint) { return this.client?.captureMessage(msg, levelOrHint) }
  addBreadcrumb(b: Breadcrumb) { this.client?.addBreadcrumb(b) }
  setUser(u: User | null) { this.globalScope.setUser(u) }
  setTag(k: string, v: unknown) { this.globalScope.setTag(k, v) }
  setTags(t: Dict) { this.globalScope.setTags(t) }
  setContext(k: string, v: Dict | null) { this.globalScope.setContext(k, v) }
  setExtra(k: string, v: unknown) { this.globalScope.setExtra(k, v) }
  getScope() { return this.stack[this.stack.length - 1] ?? this.globalScope }
  withScope<T>(fn: (s: Scope) => T): T {
    const s = new Scope()
    this.stack.push(s)
    let r: T
    try { r = fn(s) } finally { this.stack.splice(this.stack.indexOf(s), 1) }
    return r
  }
  isEnabled() { return !!this.client?.enabled }
  setEnabled(on: boolean) { if (this.client) this.client.opts.enabled = on }
  flush(timeout = 2000) { this.replay?.flush(); return this.client?.flush(timeout) ?? Promise.resolve(true) }

  // ---------------------------------------------------------------- transport
  private async send(body: string | Uint8Array, gz: boolean): Promise<SendResult> {
    const f = this.nativeFetch
    if (!f) return { status: 0 }
    const url = `${ingestUrl(this.opts.host)}?k=${encodeURIComponent(this.opts.key)}${gz ? "&z=gz" : ""}`
    const size = typeof body === "string" ? body.length : body.byteLength
    // the 64 KB keepalive budget is shared by every in-flight keepalive request on the page
    const keepalive = this.keepaliveBytes + size < 60_000 && this.keepaliveCount < 15
    if (keepalive) { this.keepaliveBytes += size; this.keepaliveCount++ }
    try {
      const r = await f(url, { method: "POST", body: body as BodyInit, keepalive, credentials: "omit", headers: { "content-type": "text/plain" } })
      return { status: r.status, retryAfter: r.headers.get("retry-after") }
    } finally {
      if (keepalive) { this.keepaliveBytes -= size; this.keepaliveCount-- }
    }
  }

  /** page is going away: $pageleave, then everything queued as plain JSON via sendBeacon (split under 64 KB).
   * Replay chunks go out in pieces under 60 KB (keepalive fetch within the shared budget, else sendBeacon, else a
   * plain fetch): a chunk too big for one beacon used to be dropped, so a quick bounce lost its full snapshot. */
  unload(leave = true) {
    const c = this.client
    if (!c) return
    for (const cb of this.hideCbs) tryIt(cb)
    if (leave && this.pv) this.capture("$pageleave", { $prev_pageview_id: this.pv.id, $prev_pageview_pathname: this.pv.path, $prev_pageview_duration: (Date.now() - this.pv.at) / 1000, ...this.scrollNow() })
    this.replay?.flush()
    const url = `${ingestUrl(this.opts.host)}?k=${encodeURIComponent(this.opts.key)}`
    const t = c.transport
    if (Date.now() < t.pausedUntil && t.pauseKind !== "backoff") return
    const post = (body: string, keepalive: boolean) => tryIt(() => void this.nativeFetch?.(url, { method: "POST", body, keepalive, credentials: "omit", headers: { "content-type": "text/plain" } })?.catch(() => {}))
    const beacon = (entries: ReturnType<typeof t.take>) => {
      const body = t.body(entries)
      if (body.length > 64_000 && entries.length > 1) {
        const h = entries.length >> 1
        beacon(entries.slice(0, h)); beacon(entries.slice(h)); return
      }
      const ok = tryIt(() => navigator.sendBeacon?.(url, body), false)
      if (!ok) post(body, body.length < 60_000)
    }
    const piece = (it: Item) => {
      const body = t.body([{ item: it, size: 0 }])
      const size = utf8Len(body)
      if (this.keepaliveBytes + size < 60_000 && this.keepaliveCount < 15 && this.nativeFetch) {
        this.keepaliveBytes += size; this.keepaliveCount++
        const done = () => { this.keepaliveBytes -= size; this.keepaliveCount-- }
        const p = tryIt(() => this.nativeFetch!(url, { method: "POST", body, keepalive: true, credentials: "omit", headers: { "content-type": "text/plain" } }))
        if (p) { p.then(done, done); return }
        done()
      }
      // sendBeacon takes up to ~64 KB; a single rrweb event larger than that gets a plain fetch as the last resort
      if (!tryIt(() => navigator.sendBeacon?.(url, body), false)) post(body, false)
    }
    for (let b = t.take(); b.length; b = t.take()) {
      if (b.every((e) => e.item.type === "replay")) {
        for (const e of b) for (const it of splitReplay(e.item, REPLAY_PIECE_BYTES, this.stampReplay)) piece(it)
      } else beacon(b)
    }
  }
  /** strictly increasing ts for replay chunks: the server orders a session's chunks by (ts, arrival) */
  private lastReplayTs = 0
  private stampReplay = (t: number) => { const v = Math.max(t, this.lastReplayTs + 1); this.lastReplayTs = v; return v }

  // ---------------------------------------------------------------- scroll depth (always on with pageviews)
  private scrollSoon() {
    if (this.scrollQueued) return
    this.scrollQueued = true
    const run = () => { this.scrollQueued = false; tryIt(() => this.scrollTrack()) }
    if (typeof requestAnimationFrame === "function" && document.visibilityState !== "hidden") requestAnimationFrame(run)
    else run()
  }
  private scrollTrack() {
    const de = document.documentElement
    const vh = innerHeight || de.clientHeight || 0
    const y = Math.max(0, Math.round(scrollY || de.scrollTop || 0))
    const ch = Math.max(de.scrollHeight || 0, document.body?.scrollHeight || 0, vh)
    const s = this.sc
    s.lastY = y; s.maxY = Math.max(s.maxY, y); s.maxH = Math.max(s.maxH, ch - vh)
    s.lastCY = y + vh; s.maxCY = Math.max(s.maxCY, y + vh); s.maxCH = Math.max(s.maxCH, ch)
  }
  /** scroll props of the current page view, measured now (the page may have grown since the last scroll) */
  private scrollNow(): Dict { tryIt(() => this.scrollTrack()); return scrollProps(this.sc) }

  // ---------------------------------------------------------------- lazy modules: web vitals + heatmaps
  onPageview(cb: (prev: PageviewInfo | undefined, next: PageviewInfo) => void) { this.pvCbs.push(cb) }
  onHide(cb: () => void) { this.hideCbs.push(cb) }
  currentPageview() { return this.pv }
  /** loads ./vitals.js and ./heatmaps.js on idle after init (separate chunks for bundlers; web-vitals stays out of the core) */
  private lazyModules() {
    const v = this.opts.webVitals ?? true, h = this.opts.heatmaps ?? true
    const vo = typeof v === "object" ? v : {}, ho = typeof h === "object" ? h : {}
    const fail = (what: string) => (e: unknown) => { if (this.opts.debug) console.warn(`[watch] ${what} failed to load`, e) }
    const start = () => {
      if (this.hasOptedOut()) return
      if (v !== false && (vo.sampleRate ?? 1) > 0) import("./vitals.js").then((m) => { if (!this.hasOptedOut()) this.modules.push(m.startVitals(this, vo)) }).catch(fail("web vitals"))
      if (h !== false) import("./heatmaps.js").then((m) => { if (!this.hasOptedOut()) this.modules.push(m.startHeatmaps(this, ho)) }).catch(fail("heatmaps"))
    }
    const ric = (g as unknown as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number }).requestIdleCallback
    if (typeof ric === "function") ric(start, { timeout: 2000 })
    else setTimeout(start, 1)
  }

  // ---------------------------------------------------------------- replay (lazy chunk)
  private maybeReplay() {
    const r = this.opts.replay
    if (!r || this.replay || this.hasOptedOut() || !hasDom) return
    const rate = typeof r === "object" && r.sampleRate != null ? r.sampleRate : 1
    const [sid] = this.session(true)
    if (!this.st.r || this.st.r[0] !== sid) { this.st.r = [sid, Math.random() < rate]; this.save() }
    if (!this.st.r[1]) return
    const ro = typeof r === "object" ? r : {}
    import("./replay.js").then((m) => {
      if (!this.hasOptedOut() && !this.replay) this.replay = m.startReplay(this, ro)
    }).catch((e) => { if (this.opts.debug) console.warn("[watch] replay failed to load", e) })
  }
  /** for the replay module; `urgent` sends at once (the chunk with a full snapshot) */
  enqueueReplay(seq: number, events: unknown[], sid?: string, wid?: string, urgent = false) {
    const c = this.client
    if (!c || this.hasOptedOut()) return
    const it = c.base("replay")
    const t0 = Date.parse(it.ts)
    if (Number.isFinite(t0)) it.ts = new Date(this.stampReplay(t0)).toISOString()
    it.replay = { seq, events }
    if (sid) { it.session_id = sid; it.window_id = wid }
    c.enqueue(it, urgent)
  }
}

/** body budget of one unload replay piece (keepalive fetch and sendBeacon both cap at 64 KB) */
export const REPLAY_PIECE_BYTES = 60_000
/** UTF-8 byte length without allocating (keepalive and beacon limits are bytes, not UTF-16 units) */
export function utf8Len(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n++
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { n += 4; i++ }
    else n += 3
  }
  return n
}
/** Split one replay chunk into chunks whose batch body ({v, sdk, sent_at, items: [piece]}) stays under maxBytes, in
 * event order. Each piece is a regular replay chunk for the server (own uuid, first keeps the original; seq*1000+i);
 * `stamp` gives them strictly increasing ts so the stored order is the event order. A single event bigger than the
 * budget becomes a piece of its own. */
export function splitReplay(it: Item, maxBytes = REPLAY_PIECE_BYTES, stamp: (t: number) => number = (t) => t): Item[] {
  const r = it.replay as { seq?: number; events?: unknown[] } | undefined
  const events = Array.isArray(r?.events) ? r!.events : []
  const t0 = Date.parse(it.ts)
  const at = (i: number) => (Number.isFinite(t0) ? new Date(stamp(t0 + i)).toISOString() : it.ts)
  // envelope: everything but the events, with room for the batch wrapper, sent_at and a dropped-count report
  const overhead = utf8Len(JSON.stringify({ ...it, replay: { ...r, seq: 0, events: [] } })) + 600
  const total = overhead + events.reduce<number>((n, ev) => n + utf8Len(JSON.stringify(ev) ?? "") + 1, 0)
  if (total <= maxBytes || events.length < 2) return [{ ...it, ts: at(0) }]
  const parts: unknown[][] = []
  let cur: unknown[] = []
  let bytes = overhead
  for (const ev of events) {
    const n = utf8Len(JSON.stringify(ev) ?? "") + 1
    if (cur.length && bytes + n > maxBytes) { parts.push(cur); cur = []; bytes = overhead }
    cur.push(ev); bytes += n
  }
  if (cur.length) parts.push(cur)
  return parts.map((evs, i) => ({
    ...it, uuid: i === 0 ? it.uuid : uuidv7(), ts: at(i),
    replay: { ...r, seq: (r?.seq ?? 0) * 1000 + i, events: evs },
  }))
}

async function gzipStream(s: string): Promise<Uint8Array> {
  const cs = new Blob([s]).stream().pipeThrough(new CompressionStream("gzip"))
  return new Uint8Array(await new Response(cs).arrayBuffer())
}

// ------------------------------------------------------------------ default instance + function API
export const watch = new BrowserWatch()
export const init = (o: BrowserOptions) => watch.init(o)
export const capture: BrowserWatch["capture"] = (...a) => watch.capture(...a)
export const captureException: BrowserWatch["captureException"] = (...a) => watch.captureException(...a)
export const captureMessage: BrowserWatch["captureMessage"] = (...a) => watch.captureMessage(...a)
export const identify: BrowserWatch["identify"] = (...a) => watch.identify(...a)
export const feedback: BrowserWatch["feedback"] = (...a) => watch.feedback(...a)
export const alias: BrowserWatch["alias"] = (...a) => watch.alias(...a)
export const reset: BrowserWatch["reset"] = (...a) => watch.reset(...a)
export const register: BrowserWatch["register"] = (...a) => watch.register(...a)
export const register_once: BrowserWatch["register_once"] = (...a) => watch.register_once(...a)
export const unregister: BrowserWatch["unregister"] = (...a) => watch.unregister(...a)
export const group: BrowserWatch["group"] = (...a) => watch.group(...a)
export const setPersonProperties: BrowserWatch["setPersonProperties"] = (...a) => watch.setPersonProperties(...a)
export const optOut = () => watch.optOut()
export const optIn = () => watch.optIn()
export const hasOptedOut = () => watch.hasOptedOut()
export const get_distinct_id = () => watch.get_distinct_id()
export const getSessionId = () => watch.getSessionId()
export const addBreadcrumb: BrowserWatch["addBreadcrumb"] = (b) => watch.addBreadcrumb(b)
export const setUser: BrowserWatch["setUser"] = (u) => watch.setUser(u)
export const setTag: BrowserWatch["setTag"] = (k, v) => watch.setTag(k, v)
export const setContext: BrowserWatch["setContext"] = (k, v) => watch.setContext(k, v)
export const withScope: BrowserWatch["withScope"] = (fn) => watch.withScope(fn)
export const flush = (t?: number) => watch.flush(t)
export const log = watch.log
export { describeEl, Scope }
export type { Breadcrumb, Hint, Level, User }
export { FEEDBACK_EVENT, FEEDBACK_KINDS, FEEDBACK_TEXT_MAX, feedbackProps } from "../core/feedback.js"
export type { Feedback, FeedbackKind } from "../core/feedback.js"
export default watch
