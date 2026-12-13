// Headless feedback helper (docs/FEEDBACK.md): one `$feedback` product event with a fixed property convention,
// so the watch Feedback page / `GET /v1/feedback` / `watch feedback` can filter and count it. No UI.
import { isObj, type Dict } from "./util.js"

export const FEEDBACK_EVENT = "$feedback"
export const FEEDBACK_KINDS = ["scan_correction", "cancel_reason", "paywall_reason", "thumbs", "free_text"] as const
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number]
/** apps cap free text at this many characters (code points) */
export const FEEDBACK_TEXT_MAX = 500
const REASON_MAX = 100

export type Feedback = {
  kind: FeedbackKind
  /** thumbs: 1 = up, -1 = down; otherwise e.g. 1-5 */
  rating?: number
  /** short snake_case code: too_expensive, just_browsing, wait_for_reset, missing_feature, not_using, found_alternative, other */
  reason?: string
  /** optional free text, trimmed and capped at 500 characters */
  text?: string
  scan_id?: string
  predicted_id?: string
  chosen_id?: string
  confidence?: number
  model?: string
  surface?: string
  placement?: string
  trigger?: string
  interval?: string
  issue_id?: string | number
  $exception_fingerprint?: string
  [k: string]: unknown
}

export const isFeedbackKind = (k: unknown): k is FeedbackKind => typeof k === "string" && (FEEDBACK_KINDS as readonly string[]).includes(k)

/** `$feedback` properties for `f`, or null when `kind` is not one of FEEDBACK_KINDS. Drops undefined/null values,
 * a non-finite rating and empty reason/text; trims reason/text and caps text at FEEDBACK_TEXT_MAX code points. */
export function feedbackProps(f: Feedback): Dict | null {
  if (!isObj(f) || !isFeedbackKind(f.kind)) return null
  const out: Dict = {}
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== null) out[k] = v
  if (out.rating !== undefined) {
    const r = typeof out.rating === "string" && out.rating.trim() !== "" ? Number(out.rating) : out.rating
    if (typeof r === "number" && Number.isFinite(r)) out.rating = r
    else delete out.rating
  }
  for (const k of ["reason", "text"] as const) {
    if (out[k] === undefined) continue
    let s = String(out[k]).trim()
    const max = k === "text" ? FEEDBACK_TEXT_MAX : REASON_MAX
    const cps = Array.from(s)
    if (cps.length > max) s = cps.slice(0, max).join("").trimEnd()
    if (s) out[k] = s
    else delete out[k]
  }
  return out
}
