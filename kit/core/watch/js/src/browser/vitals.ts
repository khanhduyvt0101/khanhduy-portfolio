// Web Vitals capture (lazy chunk, loaded after init on idle; docs/HEATMAPS.md "Web vitals capture (SDK)"). Uses
// Google's web-vitals library (Apache-2.0, attribution build) and sends ONE `$web_vitals` event per page view in the
// shape: `$web_vitals_<M>_value` (ms; CLS unitless) + `$web_vitals_<M>_event` {name, value, delta, id,
// rating, navigationType, attribution} with a compact attribution (selectors, urls and timing phases only, never text).
// The event goes out when the page is hidden / unloaded (through the SDK's unload flush) or on an SPA route change,
// carrying every metric reported so far. Sampling is per page view (`webVitals.sampleRate`). Nothing here throws.
import { onCLS, onFCP, onINP, onLCP, onTTFB } from "web-vitals/attribution"
import type { MetricWithAttribution } from "web-vitals/attribution"
import { scrubUrl, type Dict } from "../core/util.js"
import type { ModuleHost, PageviewInfo, WebVitalsOptions } from "./index.js"

export const VITALS = ["LCP", "INP", "CLS", "FCP", "TTFB"] as const
type Name = (typeof VITALS)[number]
type Reporter = (cb: (m: MetricWithAttribution) => void, opts?: { reportAllChanges?: boolean }) => void
export type VitalsLib = Record<`on${Name}`, Reporter>
const LIB: VitalsLib = { onLCP: onLCP as Reporter, onINP: onINP as Reporter, onCLS: onCLS as Reporter, onFCP: onFCP as Reporter, onTTFB: onTTFB as Reporter }

const r2 = (n: unknown, d = 2) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : undefined)
const s = (v: unknown, max = 300) => (typeof v === "string" && v ? v.slice(0, max) : undefined)

/** the attribution fields worth keeping (selectors, urls, phases); entries and DOM nodes are dropped */
export function compactAttribution(m: MetricWithAttribution): Dict {
  const a = (m.attribution ?? {}) as unknown as Dict
  switch (m.name) {
    case "LCP": return { target: s(a.target), url: s(typeof a.url === "string" ? scrubUrl(a.url) : undefined, 500), timeToFirstByte: r2(a.timeToFirstByte), resourceLoadDelay: r2(a.resourceLoadDelay), resourceLoadDuration: r2(a.resourceLoadDuration), elementRenderDelay: r2(a.elementRenderDelay) }
    case "INP": return { interactionTarget: s(a.interactionTarget), interactionType: s(a.interactionType), interactionTime: r2(a.interactionTime), inputDelay: r2(a.inputDelay), processingDuration: r2(a.processingDuration), presentationDelay: r2(a.presentationDelay), loadState: s(a.loadState) }
    case "CLS": return { largestShiftTarget: s(a.largestShiftTarget), largestShiftValue: r2(a.largestShiftValue, 4), largestShiftTime: r2(a.largestShiftTime), loadState: s(a.loadState) }
    case "FCP": return { timeToFirstByte: r2(a.timeToFirstByte), firstByteToFCP: r2(a.firstByteToFCP), loadState: s(a.loadState) }
    case "TTFB": return { waitingDuration: r2(a.waitingDuration), cacheDuration: r2(a.cacheDuration), dnsDuration: r2(a.dnsDuration), connectionDuration: r2(a.connectionDuration), requestDuration: r2(a.requestDuration) }
    default: return {}
  }
}

type Entry = { name: string; value: number; delta: number; id: string; rating: string; navigationType: string; attribution: Dict }
type Page = { pv?: PageviewInfo; sampled: boolean; sent: boolean; metrics: Partial<Record<Name, Entry>>; clsBase: number }

/** start collecting; returns {flush, stop}. `lib` is injectable for tests. */
export function startVitals(host: ModuleHost, o: WebVitalsOptions = {}, lib: VitalsLib = LIB, rnd: () => number = Math.random) {
  const rate = typeof o.sampleRate === "number" ? Math.max(0, Math.min(1, o.sampleRate)) : 1
  const fresh = (pv?: PageviewInfo, clsBase = 0): Page => ({ pv, sampled: rnd() < rate, sent: false, metrics: {}, clsBase })
  let cur = fresh(host.currentPageview())
  let lastCls = 0
  let stopped = false

  const flush = () => {
    try {
      if (stopped || !cur.sampled || cur.sent) return
      const m = cur.metrics
      // CLS is only reported once it is non-zero (or on hide): FCP without CLS means no shift happened yet
      if (!m.CLS && m.FCP && cur.clsBase === 0) m.CLS = { name: "CLS", value: 0, delta: 0, id: "", rating: "good", navigationType: m.FCP.navigationType, attribution: {} }
      if (!Object.keys(m).length) return
      cur.sent = true
      const props: Dict = {}
      for (const k of VITALS) {
        const e = m[k]
        if (!e) continue
        props[`$web_vitals_${k}_value`] = e.value
        props[`$web_vitals_${k}_event`] = e
      }
      // the page view the metrics belong to (on an SPA route change location already shows the next page)
      if (cur.pv) Object.assign(props, { $current_url: scrubUrl(cur.pv.url), $pathname: cur.pv.path, $pageview_id: cur.pv.id })
      host.capture("$web_vitals", props)
    } catch (e) { if (host.opts?.debug) console.warn("[watch] web vitals", e) }
  }

  const report = (m: MetricWithAttribution) => {
    try {
      if (stopped) return
      const name = m.name as Name
      if (name === "CLS") lastCls = m.value
      if (!cur.sampled || cur.sent) return
      // CLS accumulates over the whole document: an SPA page view gets the shifts since its route change
      const value = name === "CLS" ? Math.max(0, m.value - cur.clsBase) : m.value
      cur.metrics[name] = {
        name, value: r2(value, name === "CLS" ? 4 : 2) ?? 0, delta: r2(m.delta, name === "CLS" ? 4 : 2) ?? 0, id: m.id, rating: m.rating,
        navigationType: m.navigationType, attribution: compactAttribution(m),
      }
    } catch { /* never throw into web-vitals */ }
  }
  for (const k of VITALS) { try { lib[`on${k}`](report, { reportAllChanges: true }) } catch (e) { if (host.opts?.debug) console.warn("[watch] web vitals", k, e) } }

  host.onHide(flush)
  host.onPageview((_prev, next) => {
    flush()
    // later SPA page views only get metrics that report again (CLS growth, a new worst INP); LCP/FCP/TTFB are per load
    cur = fresh(next, lastCls)
  })
  return { flush, stop() { flush(); stopped = true } }
}
