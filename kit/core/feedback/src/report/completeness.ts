/**
 * Complete at submit time: the rules every report client (web widget, Discord modal, apps) runs before Send, so a
 * report arrives with what triage needs instead of a `needs_info` round trip with the user afterwards.
 *
 * Rules only, no model: a bug needs a short "what happened"; a vague one (too short, no expectation) gets at most two
 * targeted questions inline, asked once; the user may then send as is. Dependency-free.
 */
import type { ReportKind } from "./contract.ts";

/** What the form may ask for, by code (labels are the client's, localized). */
export type CaptureQuestion = "what_happened" | "expected";

/**
 * Fields triage needs on every report; a client attaches them by itself. A `needs_info` must name one of these (or
 * a user-only fact) as `missing: <field>`: a named field is a capture gap the client should close.
 */
export const CAPTURE_FIELDS = [
  "app_version",
  "os",
  "device",
  "locale",
  "route",
  "breadcrumbs",
  "errors",
  "session_id",
  "log_tail",
  "user_id",
  "screenshot",
  "what_happened",
  "expected",
  "steps",
  "command",
  "exit_code",
  "log_excerpt",
] as const;
export type CaptureField = (typeof CAPTURE_FIELDS)[number];
export const isCaptureField = (value: unknown): value is CaptureField => CAPTURE_FIELDS.includes(value as CaptureField);

/** Below this many letters or words a bug text says too little to act on ("broken", "sound error"). */
export const MIN_BUG_CHARS = 20;
export const MIN_BUG_WORDS = 4;

/** Words that already state an expectation, in the fleet's main languages (lower case). */
const EXPECTATION =
  /\b(expect(ed|ing)?|should|instead|supposed|want(ed)?|erwartet|sollte|statt|devrait|attendu|au lieu|esperaba|debería|en vez|deveria|esperava|dovrebbe|invece|verwacht|moet)\b|(nên|phải|lẽ ra|mong|đáng lẽ|thay vì|期待|应该|べき|はず)/iu;

const words = (text: string) => text.trim().split(/\s+/u).filter(Boolean).length;
const letters = (text: string) => Array.from(text.replace(/\s+/gu, "")).length;

export interface DraftFacts {
  kind: ReportKind;
  message: string;
  /** Screenshots or a recording attached. */
  attachments?: number;
}

export interface Completeness {
  /** Send must not go ahead (a bug with no text at all). */
  blocked: boolean;
  /** At most two questions, most useful first; empty = complete. */
  ask: CaptureQuestion[];
  /** A bug without a screenshot: show the one-tap capture, never block on it. */
  suggestScreenshot: boolean;
}

/** The rules: only bugs are checked; ideas, questions and praise go as written (text or image required elsewhere). */
export function checkDraft(draft: DraftFacts): Completeness {
  const text = draft.message.trim();
  const suggestScreenshot = draft.kind === "bug" && (draft.attachments ?? 0) === 0;
  if (draft.kind !== "bug") return { blocked: false, ask: [], suggestScreenshot: false };
  const ask: CaptureQuestion[] = [];
  const vague = letters(text) < MIN_BUG_CHARS || words(text) < MIN_BUG_WORDS;
  if (vague) ask.push("what_happened");
  if (!EXPECTATION.test(text) && (vague || letters(text) < 120)) ask.push("expected");
  return { blocked: text === "", ask: ask.slice(0, 2), suggestScreenshot };
}

/** The message with the answers to the inline questions appended under fixed English labels triage can read. */
export function withAnswers(message: string, answers: Partial<Record<CaptureQuestion, string>>): string {
  const label: Record<CaptureQuestion, string> = { what_happened: "What happened", expected: "Expected" };
  const lines = (Object.keys(label) as CaptureQuestion[])
    .map((key) => [key, answers[key]?.trim() ?? ""] as const)
    .filter(([, value]) => value !== "")
    .map(([key, value]) => `${label[key]}: ${value}`);
  return [message.trim(), ...lines].filter(Boolean).join("\n");
}

/** Secrets and personal data out of a log line before it leaves the device (emails, tokens, keys, long numbers). */
export function redactLine(line: string, max = 300): string {
  return line
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
    .replace(
      /\b(bearer|token|key|secret|password|passwd|pwd|auth|cookie|session)(["'\s:=]+)[^\s"',;]+/gi,
      "$1$2<redacted>",
    )
    .replace(/\b(eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,})\b/g, "<jwt>")
    .replace(/\b(sk|pk|rk|ghp|gho|glpat|xox[abp])[-_][\w-]{10,}\b/g, "<key>")
    .replace(/\b[a-f0-9]{32,}\b/gi, "<hex>")
    .replace(/\b\d{12,19}\b/g, "<number>")
    .replace(/\p{Cc}/gu, " ")
    .slice(0, max);
}

/**
 * The capture fields a stored report lacks, from its diagnostics and ids (what the triage session is told, so it
 * asks only for a fact the data cannot give). `platform` picks the fields that platform's client attaches.
 */
export function missingContext(report: {
  platform?: string | null;
  app_version?: string | null;
  session_id?: string | null;
  distinct_id?: string | null;
  attachment_count?: number | null;
  diagnostics?: Record<string, unknown> | null;
}): CaptureField[] {
  const d = report.diagnostics ?? {};
  const has = (...keys: string[]) =>
    keys.some((k) => {
      const v = d[k];
      return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== "";
    });
  const missing: CaptureField[] = [];
  const version = report.app_version ?? "";
  if (!version || version === "-" || version === "unknown") missing.push("app_version");
  const p = report.platform ?? "";
  if (p !== "discord" && !has("os", "os_version", "user_agent")) missing.push("os");
  if (["ios", "android", "macos", "windows"].includes(p) && !has("device_model", "device")) missing.push("device");
  if (!has("locale")) missing.push("locale");
  if (p === "web" && !has("path", "route")) missing.push("route");
  if (p !== "discord" && !has("breadcrumbs")) missing.push("breadcrumbs");
  if (!report.session_id && p !== "discord") missing.push("session_id");
  if (!report.distinct_id) missing.push("user_id");
  return missing;
}
