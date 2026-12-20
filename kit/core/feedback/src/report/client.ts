/** Browser side of reports without UI: posts one report to the product API and reads the user's list back. */
import { redactLine } from "./completeness.ts";
import {
  MAX_BREADCRUMBS,
  MAX_ERRORS,
  MAX_IMAGE_BYTES,
  MAX_LOG_LINES,
  REPORT_PATH,
  type Report,
  type ReportContext,
  type ReportKind,
  type ReportResult,
} from "./contract.ts";

export interface ReportClientOptions {
  /** Full URL or path of the report route. Default `/api/feedback` on the current origin. */
  endpoint?: string;
  /** Send cookies cross-origin (API on another subdomain). Default true. */
  credentials?: boolean;
  fetch?: typeof fetch;
  /**
   * Extra request headers, read at send time: pass the telemetry wrapper's `watchHeaders` so the report carries the
   * Watch session and person id (the route stores them as the report's `session_id` / `distinct_id`).
   */
  headers?: () => Record<string, string>;
}

export interface ReportDraft {
  kind: ReportKind;
  message: string;
  images?: Blob[];
  /** The user asked to be told when it is fixed: the backend adds the account's email as the contact. */
  notify?: boolean;
  /** Release of the page (the product's public config). */
  release?: string;
  /** Idempotency key (UUID); pass the same one when the user retries a failed send. */
  id?: string;
}

const trail = {
  breadcrumbs: [] as { at: number; name: string }[],
  errors: [] as { at: number; message: string }[],
  logs: [] as { at: number; line: string }[],
  started: false,
};
const push = <T>(ring: T[], item: T, max: number) => {
  ring.push(item);
  if (ring.length > max) ring.splice(0, ring.length - max);
};

/** One breadcrumb (a screen, a step, an action code; never user text). Route changes are recorded by themselves. */
export function addBreadcrumb(name: string): void {
  const value = redactLine(name, 120);
  if (value) push(trail.breadcrumbs, { at: Date.now(), name: value }, MAX_BREADCRUMBS);
}

const errorText = (value: unknown) =>
  value instanceof Error ? `${value.name}: ${value.message}` : typeof value === "string" ? value : String(value);

/**
 * Starts the automatic context once per page: route changes (history API) as breadcrumbs, uncaught errors and
 * rejections, console warnings and errors (redacted, last lines only). Call it at startup (the web pack's telemetry
 * seam does); the widget calls it too, so a page that skipped it still gets what happens after the form opened.
 */
export function startCapture(): void {
  if (trail.started || typeof window === "undefined") return;
  trail.started = true;
  const route = () => addBreadcrumb(window.location.pathname);
  route();
  for (const method of ["pushState", "replaceState"] as const) {
    const original = history[method].bind(history);
    history[method] = (...args: Parameters<History["pushState"]>) => {
      original(...args);
      route();
    };
  }
  window.addEventListener("popstate", route);
  window.addEventListener("error", (event) =>
    push(trail.errors, { at: Date.now(), message: redactLine(errorText(event.error ?? event.message)) }, MAX_ERRORS),
  );
  window.addEventListener("unhandledrejection", (event) =>
    push(trail.errors, { at: Date.now(), message: redactLine(errorText(event.reason)) }, MAX_ERRORS),
  );
  for (const level of ["warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      push(
        trail.logs,
        { at: Date.now(), line: redactLine(`${level}: ${args.map(errorText).join(" ")}`) },
        MAX_LOG_LINES,
      );
      original(...args);
    };
  }
}

/** Tests only: forget the trail. */
export function resetCaptureForTests(): void {
  trail.breadcrumbs.length = 0;
  trail.errors.length = 0;
  trail.logs.length = 0;
}

/**
 * Path, viewport, user agent, locale, the last breadcrumbs, errors and console lines of the page: collected
 * automatically, never typed by the user.
 */
export function collectContext(release?: string): ReportContext {
  const context: ReportContext = {};
  if (release) context.release = release;
  if (trail.breadcrumbs.length) context.breadcrumbs = [...trail.breadcrumbs];
  if (trail.errors.length) context.errors = [...trail.errors];
  if (trail.logs.length) context.logs = [...trail.logs];
  if (typeof window === "undefined") return context;
  context.path = window.location.pathname;
  context.viewport = `${window.innerWidth}x${window.innerHeight}`;
  context.user_agent = navigator.userAgent;
  context.locale = navigator.language;
  return context;
}

/**
 * One-tap screenshot of the screen through the browser's screen-share prompt (one frame, then the share stops).
 * Null when the browser has no screen capture or the user cancelled; the file picker and paste stay available.
 */
export async function captureScreenshot(): Promise<Blob | null> {
  const media = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  if (!media?.getDisplayMedia || typeof document === "undefined") return null;
  let stream: MediaStream | null = null;
  try {
    stream = await media.getDisplayMedia({ video: true, audio: false });
    const video = document.createElement("video");
    video.muted = true;
    video.srcObject = stream;
    await video.play();
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")?.drawImage(video, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    return blob ? await prepareImage(blob) : null;
  } catch {
    return null;
  } finally {
    for (const track of stream?.getTracks() ?? []) track.stop();
  }
}

/** True when `captureScreenshot` can work here (desktop browsers; most mobile browsers cannot). */
export const canCaptureScreen = (): boolean =>
  typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";

/**
 * Re-encodes a screenshot as JPEG at most 2000 px wide or high: under the 2 MB cap and without metadata (the
 * service refuses images that carry a location). Returns the original when the browser cannot decode it.
 */
export async function prepareImage(file: Blob, maxSide = 2000): Promise<Blob> {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    for (const quality of [0.85, 0.6]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= MAX_IMAGE_BYTES) return blob;
    }
    return file;
  } catch {
    return file;
  }
}

const init = (options: ReportClientOptions): RequestInit => ({
  credentials: options.credentials === false ? "same-origin" : "include",
});

/** Resolves with the route's answer; a network failure resolves as `{ ok: false, error: "network" }`. */
export async function sendReport(draft: ReportDraft, options: ReportClientOptions = {}): Promise<ReportResult> {
  const form = new FormData();
  form.set("kind", draft.kind);
  form.set("message", draft.message);
  form.set("context", JSON.stringify(collectContext(draft.release)));
  if (draft.notify) form.set("notify", "1");
  if (draft.id) form.set("id", draft.id);
  for (const [index, image] of (draft.images ?? []).entries()) form.set(`image${index}`, image, `image${index}`);
  try {
    const response = await (options.fetch ?? fetch)(options.endpoint ?? REPORT_PATH, {
      method: "POST",
      body: form,
      ...init(options),
      ...(options.headers ? { headers: options.headers() } : {}),
    });
    return (await response.json()) as ReportResult;
  } catch {
    return { ok: false, error: "network" };
  }
}

/** The signed-in user's reports, newest first; null when signed out or unreachable. */
export async function fetchMyReports(options: ReportClientOptions = {}): Promise<Report[] | null> {
  try {
    const response = await (options.fetch ?? fetch)(options.endpoint ?? REPORT_PATH, init(options));
    const body = (await response.json()) as { ok?: boolean; reports?: Report[] };
    return body.ok === true && Array.isArray(body.reports) ? body.reports : null;
  } catch {
    return null;
  }
}
