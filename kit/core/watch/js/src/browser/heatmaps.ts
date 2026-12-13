// Heatmap capture (lazy chunk, loaded after init on idle; docs/HEATMAPS.md). Clicks, rage clicks and dead clicks are
// buffered per page URL and sent as `$$heatmap` events with `$heatmap_data: {url: [{x, y, target_fixed, type,
// scroll_y, selector}]}` every flushIntervalMs (5 s) and when the page is hidden / unloaded (through the SDK's unload
// flush). The wire format and the rage/dead click rules follow posthog-js heatmaps + dead-click autocapture (MIT,
// re-implemented, see THIRD_PARTY_NOTICES.md). Privacy: only coordinates and a short CSS selector (tag, id, data-*
// test attributes, classes) are captured, never text or input values. Nothing here throws.
import { scrubUrl, type Dict } from "../core/util.js"
import type { HeatmapOptions, ModuleHost } from "./index.js"

export type HeatmapPoint = { x: number; y: number; target_fixed: boolean; type: "click" | "rageclick" | "deadclick"; scroll_y: number; selector?: string }
export const RAGE_CLICKS = 3, RAGE_MS = 1000, RAGE_PX = 30, DEAD_MS = 2500
const MAX_POINTS = 500
const SEL_ATTRS = ["data-testid", "data-test", "data-cy", "data-qa", "data-watch", "data-ph-capture-attribute", "name", "role"]
const NO_DEAD = "input,select,textarea,option,label,[contenteditable],video,audio,iframe"

const cssEsc = (v: string) => v.replace(/["\\]/g, "\\$&").slice(0, 60)
// classes that are generated (css modules hashes, tailwind arbitrary values / variants) make poor selectors
const goodClass = (c: string) => c.length > 0 && c.length <= 40 && !/[:[\]/()@!]/.test(c) && !/^(css|sc|jsx|emotion)-[\w-]{4,}$/.test(c) && !/\d{3,}/.test(c)
function part(el: Element): string {
  const tag = el.tagName.toLowerCase()
  if (el.id && /^[A-Za-z][\w-]{0,60}$/.test(el.id)) return `${tag}#${el.id}`
  for (const a of SEL_ATTRS) { const v = el.getAttribute(a); if (v) return `${tag}[${a}="${cssEsc(v)}"]` }
  const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(goodClass).slice(0, 2) : []
  return tag + cls.map((c) => "." + c).join("")
}
/** short CSS selector of the clicked element (closest actionable element), up to 3 levels, stopping at an id */
export function selectorOf(target: Element): string {
  const start = target.closest?.("a,button,[role=button],[role=link],input,select,textarea,label,summary,[data-watch],[data-testid]") ?? target
  const parts: string[] = []
  for (let el: Element | null = start, i = 0; el && i < 3 && el.tagName !== "BODY" && el.tagName !== "HTML"; i++, el = el.parentElement) {
    const p = part(el)
    parts.unshift(p)
    if (p.includes("#") || p.includes("[")) break
  }
  return parts.join(" > ")
}
/** inside a position: fixed / sticky ancestor (its y is relative to the viewport, not the page) */
export function inFixed(el: Element | null): boolean {
  for (let n = el, i = 0; n && n.nodeType === 1 && n.tagName !== "BODY" && n.tagName !== "HTML" && i < 30; n = n.parentElement, i++) {
    const p = getComputedStyle(n).position
    if (p === "fixed" || p === "sticky") return true
  }
  return false
}

/** start capturing; returns {flush, stop}. `deadMs` is injectable for tests. */
export function startHeatmaps(host: ModuleHost, o: HeatmapOptions = {}, deadMs = DEAD_MS) {
  const every = Math.max(1000, o.flushIntervalMs ?? 5000)
  let buf: Record<string, HeatmapPoint[]> = {}
  let count = 0
  let stopped = false
  const deadTimers = new Set<ReturnType<typeof setTimeout>>()
  let recent: { x: number; y: number; t: number }[] = []
  // dead clicks: timestamps of the last page reaction of each kind; the observer only runs while clicks are pending
  let changedAt = 0
  let pending = 0
  let mo: MutationObserver | undefined
  const changed = () => { changedAt = Date.now() }

  const flush = () => {
    try {
      if (stopped || !count) return
      const data = buf
      buf = {}; count = 0
      host.capture("$$heatmap", { $heatmap_data: data } as Dict)
    } catch (e) { if (host.opts?.debug) console.warn("[watch] heatmaps", e) }
  }
  const push = (p: HeatmapPoint, url: string) => {
    (buf[url] ??= []).push(p)
    if (++count >= MAX_POINTS) flush()
  }
  const watchDead = (p: HeatmapPoint, url: string, at: number) => {
    if (!mo && typeof MutationObserver !== "undefined") {
      mo = new MutationObserver(changed)
      mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
    }
    pending++
    const timer = setTimeout(() => {
      deadTimers.delete(timer)
      try {
        if (stopped) return
        if (--pending <= 0) { mo?.disconnect(); mo = undefined; pending = 0 }
        if (changedAt >= at || scrubUrl(location.href) !== url || hasSelection()) return
        push({ ...p, type: "deadclick" }, url)
      } catch { /* ignore */ }
    }, deadMs)
    deadTimers.add(timer)
  }
  const onClick = (e: Event) => {
    try {
      if (stopped) return
      const me = e as MouseEvent
      let t = me.target as Element | null
      if (t && t.nodeType !== 1) t = (t as Node).parentElement
      if (!t || t.closest("[data-watch-ignore],.ph-no-capture,.watch-no-capture")) return
      const url = scrubUrl(location.href)
      const now = Date.now()
      const fixed = inFixed(t)
      const p: HeatmapPoint = { x: Math.round(me.clientX), y: Math.round(me.clientY), target_fixed: fixed, type: "click", scroll_y: Math.round(scrollY || 0), selector: selectorOf(t) }
      push(p, url)
      if (o.rageClicks !== false) {
        const last = recent[recent.length - 1]
        if (last && (Math.hypot(p.x - recent[0].x, p.y - recent[0].y) > RAGE_PX || now - recent[0].t > RAGE_MS)) recent = []
        recent.push({ x: p.x, y: p.y, t: now })
        if (recent.length === RAGE_CLICKS) push({ ...p, type: "rageclick" }, url)
      }
      if (o.deadClicks !== false && !t.closest(NO_DEAD)) watchDead(p, url, now)
    } catch (err) { if (host.opts?.debug) console.warn("[watch] heatmaps", err) }
  }
  const hasSelection = () => { try { return !!getSelection()?.toString() } catch { return false } }
  const opts = { capture: true, passive: true } as const
  document.addEventListener("click", onClick, opts)
  addEventListener("scroll", changed, opts)
  document.addEventListener("selectionchange", changed, opts)
  host.onPageview(changed)
  host.onHide(flush)
  const timer = setInterval(flush, every)
  return {
    flush,
    stop() {
      flush()
      stopped = true
      for (const t of deadTimers) clearTimeout(t)
      deadTimers.clear()
      clearInterval(timer)
      mo?.disconnect()
      document.removeEventListener("click", onClick, opts)
      removeEventListener("scroll", changed, opts)
      document.removeEventListener("selectionchange", changed, opts)
    },
  }
}
