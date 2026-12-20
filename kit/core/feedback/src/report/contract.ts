/**
 * REPORT contract: a bug, idea, question or praise with optional screenshots and a status, owned by the feedback
 * service (`services/feedback`, wire contract in its `docs/API.md`). Dependency-free: shared by the browser widget,
 * the product backend and the bot helper. Signals (thumbs, short text) are not reports: see `../signal`.
 */

/** Path of the report route on the product API: `POST` submits, `GET` lists the signed-in user's reports. */
export const REPORT_PATH = "/api/feedback";

export const REPORT_KINDS = ["bug", "idea", "question", "praise"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
export const isReportKind = (value: unknown): value is ReportKind => REPORT_KINDS.includes(value as ReportKind);

/** Platforms the service accepts (its `shared/src/constants.ts` owns the list). */
export const REPORT_PLATFORMS = ["ios", "android", "web", "macos", "windows", "discord"] as const;
export type ReportPlatform = (typeof REPORT_PLATFORMS)[number];

/** Caps of the service (API.md section 3), checked early so a user gets the reason without a round trip. */
export const MAX_IMAGES = 3;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_MESSAGE_CHARS = 4_000;
export const MAX_REQUEST_BYTES = 8 * 1024 * 1024;

/** What the user sees (API.md "Status mapping"). */
export type ReportStatus = "received" | "in_progress" | "fix_on_the_way" | "fixed" | "closed";

/** One report as the service returns it to its sender (the fields the thin clients show). */
export interface Report {
  id: string;
  created_at: number;
  updated_at: number;
  platform?: string;
  kind?: ReportKind;
  message: string;
  status: ReportStatus;
  closed_reason?: "wont_fix" | "duplicate" | null;
  fix?: { version?: string | null; build?: number | null; note?: string | null } | null;
}

/** Context the web widget collects by itself. Nothing here is typed by the user. */
export interface ReportContext {
  /** Page path without query string. */
  path?: string;
  /** Release of the page that sent it. */
  release?: string;
  /** `1280x720`. */
  viewport?: string;
  user_agent?: string;
  locale?: string;
  /** The last `MAX_BREADCRUMBS` route changes and marks, oldest first (`{ at, name }`, name = path or a code). */
  breadcrumbs?: { at: number; name: string }[];
  /** The last `MAX_ERRORS` uncaught errors of the page, redacted (`{ at, message }`). */
  errors?: { at: number; message: string }[];
  /** The last `MAX_LOG_LINES` console warnings and errors, redacted. */
  logs?: { at: number; line: string }[];
}

/** Ring sizes of the automatic context (the same on every client). */
export const MAX_BREADCRUMBS = 20;
export const MAX_ERRORS = 5;
export const MAX_LOG_LINES = 30;

export type ReportError =
  | "unauthorized"
  | "rate_limited"
  | "invalid_body"
  | "invalid_kind"
  | "empty"
  | "too_many_images"
  | "image_too_large"
  | "too_large"
  | "invalid_user"
  | "not_configured"
  | "service_error"
  | "network"
  | "method_not_allowed";

/**
 * `captured: true` = nothing left the process (every environment but production): the report sits in the
 * capture list of the backend and the user still sees the confirmation.
 */
export type ReportResult =
  | { ok: true; id: string; captured: boolean }
  | { ok: false; error: ReportError; code?: string; retryAfter?: number };

/** Trims and caps at `max` code points (the unit the service counts). */
export function capMessage(value: string, max = MAX_MESSAGE_CHARS): string {
  const points = Array.from(value.trim());
  return points.length > max ? points.slice(0, max).join("").trimEnd() : points.join("");
}
