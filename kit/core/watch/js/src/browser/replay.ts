// Session replay, loaded lazily by the browser SDK (`replay: true`). Records with @rrweb/record (MIT) under a named
// privacy profile: "open" (default: only passwords, one-time codes, card fields and anything inside
// [data-watch-mask] masked) or "mask-all" (every text, input value and image/media element masked); [data-watch-mask] and
// [data-watch-block] markers hold in both. Cuts chunks every 5 s or 512 KB (immediately after a full snapshot)
// and sends each chunk as its own batch: {type:"replay", session_id, window_id, replay:{seq, events}}. A chunk holding a
// full snapshot is sent right away (urgent) so it leaves while the page is alive: a quick bounce whose pagehide comes
// before the first timer flush would otherwise have to push a >64 KB snapshot through the unload path.
import type { BrowserWatch, ReplayOptions } from "./index.js"

const MASK_MARKERS = "[data-watch-mask], [data-watch-mask] *, .ph-mask"
const BLOCK_MARKERS = "[data-watch-block], .ph-no-capture"
const MEDIA = "img, picture, video, audio, canvas, svg image"
const join = (...parts: (string | undefined)[]) => parts.filter((p) => !!p && p.trim()).join(", ")

/** rrweb mask/block options of a profile; the product's own selectors are added, never replace the markers */
export function replayPrivacy(o: ReplayOptions = {}): { maskTextSelector: string; blockSelector: string; maskAllInputs: boolean } {
  const all = o.profile === "mask-all"
  return {
    maskTextSelector: all ? "*" : join(MASK_MARKERS, o.maskTextSelector),
    blockSelector: join(BLOCK_MARKERS, all ? MEDIA : undefined, o.blockSelector),
    maskAllInputs: all || o.maskAllInputs === true,
  }
}

// rrweb asks maskInputFn only for the types listed in maskInputOptions, so every type is listed and the function decides.
const INPUT_TYPES = ["color", "date", "datetime-local", "email", "month", "number", "range", "search", "tel", "text", "time", "url", "week", "textarea", "select", "password"]
const SENSITIVE_AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\s|$)/i
const SENSITIVE_NAME = /(passw|passcode|one[-_ ]?time|otp|totp|2fa|mfa[-_]?code|cvc|cvv|csc|card[-_ ]?num|cc[-_]?num)/i

/** true for inputs that must never be recorded in clear: passwords, OTP/2FA codes, card fields, [data-watch-mask] */
export function isSensitiveInput(el: unknown, extraSelector?: string): boolean {
  try {
    const e = el as HTMLInputElement | null
    if (!e || typeof e.getAttribute !== "function") return false
    const type = (e.getAttribute("type") || "").toLowerCase()
    if (type === "password" || e.hasAttribute("data-rr-is-password")) return true
    if (SENSITIVE_AUTOCOMPLETE.test(e.getAttribute("autocomplete") || "")) return true
    if (SENSITIVE_NAME.test(`${e.getAttribute("name") || ""} ${e.getAttribute("id") || ""}`)) return true
    if (typeof e.closest === "function" && e.closest("[data-watch-mask], .ph-mask")) return true
  } catch { /* */ }
  // the product's extra selector on its own: an invalid one never disables the built-in markers above
  try {
    const e = el as HTMLInputElement | null
    if (extraSelector && e && typeof e.closest === "function" && e.closest(extraSelector)) return true
  } catch { /* */ }
  return false
}

type RecordFn = ((o: Record<string, unknown>) => (() => void) | undefined) & { takeFullSnapshot?: (isCheckout?: boolean) => void }

export function startReplay(w: BrowserWatch, o: ReplayOptions = {}, load: () => Promise<{ record: RecordFn }> = () => import("@rrweb/record") as unknown as Promise<{ record: RecordFn }>) {
  let buf: unknown[] = []
  let bytes = 0
  let seq = 0
  let stopRec: (() => void) | undefined
  let rec: RecordFn | undefined
  let stopped = false
  let [sid, wid] = w.session(true)

  const flush = (urgent = false) => {
    if (!buf.length) return
    try { w.enqueueReplay(seq++, buf, sid, wid, urgent) } catch { /* */ }
    buf = []
    bytes = 0
  }
  const emit = (ev: { type: number }) => {
    try {
      const current = w.session(true, false)
      if (!current) return
      const [s, wi] = current
      // the session changed without a rotation callback here (another tab rotated it and this tab adopted it):
      // the new session needs its own full snapshot or its replay is incremental events nothing can play
      if (s !== sid) {
        flush(); sid = s; wid = wi; seq = 0
        if (ev.type !== 2 && ev.type !== 4) { try { rec?.takeFullSnapshot?.(true) } catch { /* */ } }
      }
      buf.push(ev)
      bytes += JSON.stringify(ev).length
      if (ev.type === 2) for (const c of custom()) buf.push({ type: 5, timestamp: (ev as { timestamp?: number }).timestamp ?? Date.now(), data: c })
      if (ev.type === 2 || bytes > 512_000) flush(ev.type === 2) // 2 = FullSnapshot: send it now
    } catch { /* */ }
  }
  const timer = setInterval(() => flush(), 5000)
  w.onSession((s, wi) => {
    if (stopped) return
    flush()
    sid = s; wid = wi; seq = 0
    try { rec?.takeFullSnapshot?.(true) } catch { /* */ }
  })
  const { sampleRate: _s, profile: _p, maskTextSelector: _m, blockSelector: _b, customEvents, maskAllInputs: _a, maskInputSelector, ...rest } = o
  const privacy = replayPrivacy(o)
  const custom = () => { try { return (typeof customEvents === "function" ? customEvents() : customEvents) ?? [] } catch { return [] } }
  load().then(({ record }) => {
    if (stopped) return
    rec = record
    stopRec = record({
      emit,
      maskTextSelector: privacy.maskTextSelector,
      blockClass: "watch-block", blockSelector: privacy.blockSelector,
      ignoreClass: "watch-ignore", inlineStylesheet: true, collectFonts: false, recordCanvas: false,
      recordCrossOriginIframes: false, inlineImages: false, slimDOMOptions: "all",
      sampling: { mousemove: 50, scroll: 150, media: 800, input: "last" }, checkoutEveryNms: 10 * 60_000,
      errorHandler: () => true, ...rest,
      // sensitive inputs are always masked; `maskAllInputs: true` masks every input value
      maskAllInputs: false,
      maskInputOptions: Object.fromEntries(INPUT_TYPES.map((t) => [t, true])),
      maskInputFn: (text: string, el: unknown) => privacy.maskAllInputs || isSensitiveInput(el, maskInputSelector) ? "*".repeat(text.length) : text,
    }) ?? undefined
  }).catch(() => { clearInterval(timer) })

  return {
    flush: () => flush(),
    stop() { stopped = true; try { stopRec?.() } catch { /* */ } clearInterval(timer); flush() },
  }
}
