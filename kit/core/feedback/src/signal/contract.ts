/**
 * SIGNAL contract (thumbs, short free text): between the signal widget and the product API route. Dependency-free so the browser bundle,
 * the Worker and native bridges can share it. The route turns a valid body into one watch `$feedback` event;
 * watch owns the data (the product database stores nothing).
 */

/** Default path of the route on the product API. */
export const SIGNAL_PATH = "/api/signal";
/** Free text cap (code points), the same cap the watch SDK applies. */
export const SIGNAL_TEXT_MAX = 500;
/** Largest request body the route reads. */
export const SIGNAL_BODY_MAX = 8_192;

/** Kinds a user-facing widget may send (a subset of the watch kinds; the others are sent by product code). */
export const WIDGET_KINDS = ["thumbs", "free_text"] as const;
export type WidgetKind = (typeof WIDGET_KINDS)[number];

export interface SignalInput {
  kind: WidgetKind;
  /** thumbs: 1 = up, -1 = down. */
  rating?: 1 | -1;
  /** Free text, trimmed, at most 500 characters. */
  text?: string;
  /** Where the widget is shown (`pricing`, `settings`): lowercase slug. */
  surface?: string;
  /** Page path the feedback was sent from (no query string). */
  path?: string;
  /** Honeypot: humans never fill it. A non-empty value is accepted and dropped. */
  website?: string;
}

export type SignalResult = { ok: true; id: string | null } | { ok: false; error: SignalError };
export type SignalError = "invalid_json" | "invalid_kind" | "empty" | "too_large" | "method_not_allowed";

const SLUG = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Trims and caps at `max` code points (never splits a surrogate pair). */
export function capText(value: string, max = SIGNAL_TEXT_MAX): string {
  const points = Array.from(value.trim());
  return points.length > max ? points.slice(0, max).join("").trimEnd() : points.join("");
}

/**
 * Validates an untrusted body. Unknown fields are dropped (nothing the user did not type reaches watch), a bad
 * `surface` or `path` is dropped rather than rejected, and feedback with neither a rating nor text is `empty`.
 */
export function parseSignal(body: unknown): { ok: true; value: SignalInput } | { ok: false; error: SignalError } {
  if (!isRecord(body)) return { ok: false, error: "invalid_json" };
  const kind = body.kind;
  if (kind !== "thumbs" && kind !== "free_text") return { ok: false, error: "invalid_kind" };
  const value: SignalInput = { kind };
  if (body.rating === 1 || body.rating === -1) value.rating = body.rating;
  if (typeof body.text === "string") {
    const text = capText(body.text);
    if (text) value.text = text;
  }
  if (typeof body.surface === "string" && SLUG.test(body.surface)) value.surface = body.surface;
  if (typeof body.path === "string" && body.path.startsWith("/"))
    value.path = body.path.split(/[?#]/)[0]?.slice(0, 200) ?? "/";
  if (typeof body.website === "string" && body.website.trim()) value.website = "filled";
  if (kind === "thumbs" && value.rating === undefined) return { ok: false, error: "empty" };
  if (kind === "free_text" && value.text === undefined) return { ok: false, error: "empty" };
  return { ok: true, value };
}
