// Browser instrumentation: global error handlers and breadcrumbs (console, fetch, XHR, history, ui.click/ui.input).
// Behaviour follows sentry-javascript (MIT, Copyright (c) 2012 Functional Software, Inc. dba Sentry):
// instrument/globalError.ts, globalUnhandledRejection.ts, console.ts, fetch.ts, browser-utils xhr/history/dom.ts,
// htmlTreeAsString.ts. Every hook chains the previous one and swallows its own failures.
import type { Breadcrumb, Level } from "../core/client.js"
import { noteFetchHost } from "../core/event.js"
import { scrubUrl, type Dict } from "../core/util.js"

type W = Window & typeof globalThis & Dict
const w = (typeof window !== "undefined" ? window : undefined) as W | undefined
const tryIt = (f: () => void) => { try { f() } catch { /* never break the host page */ } }

export type ErrorCb = (err: unknown, mech: "onerror" | "onunhandledrejection", extra?: { url?: string; line?: number; col?: number; msg?: unknown }) => void

export function globalHandlers(cb: ErrorCb) {
  if (!w) return
  if (((Error as unknown) as { stackTraceLimit?: number }).stackTraceLimit! < 50) (Error as unknown as { stackTraceLimit: number }).stackTraceLimit = 50
  const oldErr = w.onerror
  w.onerror = function (this: unknown, msg: string | Event, url?: string, line?: number, col?: number, error?: Error) {
    tryIt(() => cb(error ?? msg, "onerror", { url, line, col, msg }))
    return typeof oldErr === "function" ? oldErr.apply(this, [msg, url, line, col, error]) : false
  } as OnErrorEventHandler
  const oldRej = w.onunhandledrejection
  w.onunhandledrejection = function (this: Window, e: PromiseRejectionEvent) {
    tryIt(() => {
      let reason: unknown = e
      if (e && "reason" in e) reason = e.reason
      else if (e && (e as unknown as { detail?: { reason?: unknown } }).detail?.reason) reason = (e as unknown as { detail: { reason: unknown } }).detail.reason
      cb(reason, "onunhandledrejection")
    })
    return typeof oldRej === "function" ? oldRej.apply(this, [e]) : undefined
  } as typeof w.onunhandledrejection
}

const str = (a: unknown) => {
  if (typeof a === "string") return a
  if (a instanceof Error) return `${a.name}: ${a.message}`
  try { return JSON.stringify(a) ?? String(a) } catch { return String(a) }
}

export function consoleCrumbs(add: (b: Breadcrumb) => void) {
  const c = globalThis.console as unknown as Dict
  if (!c) return
  for (const level of ["debug", "info", "warn", "error", "log", "assert", "trace"]) {
    const orig = c[level] as ((...a: unknown[]) => void) | undefined
    if (typeof orig !== "function" || (orig as { __watch?: boolean }).__watch) continue
    const wrapped = function (this: unknown, ...args: unknown[]) {
      tryIt(() => {
        if (level === "assert") {
          if (args[0]) return
          args = args.slice(1)
          add({ category: "console", level: "log", message: `Assertion failed: ${args.map(str).join(" ") || "console.assert"}`, data: { logger: "console" } })
          return
        }
        const lvl: Level = level === "warn" ? "warning" : level === "trace" ? "debug" : (level as Level)
        add({ category: "console", level: lvl, message: args.map(str).join(" ").slice(0, 2000), data: { logger: "console" } })
      })
      return orig.apply(this, args)
    }
    ;(wrapped as { __watch?: boolean }).__watch = true
    c[level] = wrapped
  }
}

const httpLevel = (s?: number): Level | undefined => (s == null ? undefined : s >= 500 ? "error" : s >= 400 ? "warning" : undefined)
const NET_ERR = /^(Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.)$/

export function fetchCrumbs(add: (b: Breadcrumb) => void, skip: (url: string) => boolean) {
  if (!w || typeof w.fetch !== "function" || (w.fetch as { __watch?: boolean }).__watch) return
  const orig = w.fetch
  const wrapped = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    let method = "GET"
    let url = ""
    tryIt(() => {
      url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url
      method = String(init?.method ?? (input as Request)?.method ?? "GET").toUpperCase()
    })
    const virtual = new Error()
    const start = Date.now()
    const own = skip(url)
    return orig.call(this ?? w, input as RequestInfo, init).then(
      (res: Response) => {
        if (!own) tryIt(() => add({ category: "fetch", type: "http", level: httpLevel(res.status), data: { method, url: scrubUrl(url), status_code: res.status, duration_ms: Date.now() - start } }))
        return res
      },
      (err: unknown) => {
        if (!own) tryIt(() => {
          add({ category: "fetch", type: "http", level: "error", data: { method, url: scrubUrl(url), duration_ms: Date.now() - start } })
          if (err instanceof TypeError && NET_ERR.test(err.message)) {
            if (!err.stack || !/\n/.test(err.stack)) err.stack = virtual.stack
            noteFetchHost(err, new URL(url, w.location.href).host)
          }
        })
        throw err
      },
    )
  }
  ;(wrapped as { __watch?: boolean }).__watch = true
  w.fetch = wrapped as typeof fetch
}

export function xhrCrumbs(add: (b: Breadcrumb) => void, skip: (url: string) => boolean) {
  const X = w?.XMLHttpRequest?.prototype as (XMLHttpRequest & Dict) | undefined
  if (!X || (X.open as { __watch?: boolean }).__watch) return
  const open = X.open
  const send = X.send
  X.open = function (this: XMLHttpRequest & Dict, ...a: unknown[]) {
    tryIt(() => { this.__watch_xhr = { method: String(a[0]).toUpperCase(), url: String(a[1]) } })
    return (open as (...x: unknown[]) => void).apply(this, a)
  } as typeof X.open
  ;(X.open as { __watch?: boolean }).__watch = true
  X.send = function (this: XMLHttpRequest & Dict, body?: Document | XMLHttpRequestBodyInit | null) {
    tryIt(() => {
      const info = this.__watch_xhr as { method: string; url: string } | undefined
      if (!info || skip(info.url)) return
      const start = Date.now()
      this.addEventListener("loadend", () => tryIt(() => add({
        category: "xhr", type: "http", level: this.status === 0 ? "error" : httpLevel(this.status),
        data: { method: info.method, url: scrubUrl(info.url), status_code: this.status, duration_ms: Date.now() - start },
      })))
    })
    return send.call(this, body)
  }
}

// One history hook shared by navigation breadcrumbs and $pageview (SPA). cb(from, to) only when the URL changed.
const navCbs: ((from: string, to: string) => void)[] = []
let lastHref: string | undefined
export function onNavigate(cb: (from: string, to: string) => void) {
  if (!w) return
  navCbs.push(cb)
  if (navCbs.length > 1) return
  lastHref = w.location.href
  const fire = () => {
    const to = w.location.href
    const from = lastHref!
    if (from === to) return
    lastHref = to
    for (const f of navCbs) tryIt(() => f(from, to))
  }
  for (const m of ["pushState", "replaceState"] as const) {
    const orig = w.history[m]
    w.history[m] = function (this: History, ...a: Parameters<History["pushState"]>) {
      const r = orig.apply(this, a)
      if (a[2] != null) tryIt(fire)
      return r
    }
  }
  w.addEventListener("popstate", () => tryIt(fire))
}

export function navigationCrumbs(add: (b: Breadcrumb) => void) {
  const rel = (u: string) => { try { const x = new URL(u); return x.origin === w!.location.origin ? x.pathname + x.search + x.hash : u } catch { return u } }
  onNavigate((from, to) => add({ category: "navigation", data: { from: scrubUrl(rel(from)), to: scrubUrl(rel(to)) } }))
}

// `tag#id.class[attr="v"]` for up to 5 ancestors, 80 chars max (htmlTreeAsString)
const KEY_ATTRS = ["data-watch", "data-testid", "type", "name", "title", "alt", "aria-label"]
export function describeEl(el: Element | null): string {
  const out: string[] = []
  let len = 0
  for (let i = 0; el && i < 5 && el.nodeType === 1; i++, el = el.parentElement) {
    let s = el.tagName.toLowerCase()
    const named = el.getAttribute("data-watch") ?? el.getAttribute("data-testid")
    if (named) s += `[${el.hasAttribute("data-watch") ? "data-watch" : "data-testid"}="${named}"]`
    else {
      if (el.id) s += `#${el.id}`
      const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean) : []
      for (const c of cls) s += `.${c}`
      for (const a of KEY_ATTRS.slice(2)) { const v = el.getAttribute(a); if (v) s += `[${a}="${v}"]` }
    }
    if (s === "html" || (i > 0 && len + s.length + 3 >= 80)) break
    out.push(s)
    len += s.length + 3
  }
  return out.reverse().join(" > ")
}

export function domCrumbs(add: (b: Breadcrumb) => void) {
  if (!w?.document) return
  let lastInput: EventTarget | null = null
  let lastAt = 0
  w.document.addEventListener("click", (e) => tryIt(() => {
    add({ category: "ui.click", message: describeEl(e.target as Element) })
  }), true)
  w.document.addEventListener("keypress", (e) => tryIt(() => {
    const t = e.target as HTMLElement
    if (!t || !(t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return
    if (t === lastInput && Date.now() - lastAt < 1000) return
    lastInput = t
    lastAt = Date.now()
    add({ category: "ui.input", message: describeEl(t) }) // never the value
  }), true)
}
