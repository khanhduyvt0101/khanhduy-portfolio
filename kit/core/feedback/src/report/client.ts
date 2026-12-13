/** Browser side of reports without UI: posts one report to the product API and reads the user's list back. */
import {
  MAX_IMAGE_BYTES,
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

/** Path, viewport, user agent and locale of the page: collected automatically, never typed by the user. */
export function collectContext(release?: string): ReportContext {
  const context: ReportContext = {};
  if (release) context.release = release;
  if (typeof window === "undefined") return context;
  context.path = window.location.pathname;
  context.viewport = `${window.innerWidth}x${window.innerHeight}`;
  context.user_agent = navigator.userAgent;
  context.locale = navigator.language;
  return context;
}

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
