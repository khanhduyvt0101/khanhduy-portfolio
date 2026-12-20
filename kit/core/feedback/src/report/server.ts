/**
 * Server helper: a product backend (API Worker, bot, any process with `fetch`) submits a report for one of its users
 * with the app's server key (the `user` identity of the feedback service) and reads that user's reports back.
 *
 *   const feedback = createFeedbackClient({ url, appId, serverKey, environment, platform: "web", appVersion });
 *   await feedback.submitReport({ userId, kind: "bug", message, images });
 *
 * Environment rule (the same as telemetry and email): only `production` sends. Every other environment captures
 * the report in `captured` and answers ok, so previews, local development and tests never write into the one
 * production instance. The server key never reaches a browser or an app build.
 */
// Relative on purpose: core modules sit side by side in the kit and in a product (`kit/core/<module>`).
import { isTestRunner, resolveEnvironment } from "../../../config/src/environment.ts";
import {
  capMessage,
  isReportKind,
  MAX_IMAGES,
  type Report,
  type ReportKind,
  type ReportPlatform,
  type ReportResult,
} from "./contract.ts";

export interface FeedbackServiceConfig {
  /** Base URL of the feedback service (public). */
  url?: string | undefined;
  /** App id registered in the service (public). */
  appId?: string | undefined;
  /** Per-app server key (secret, production only). */
  serverKey?: string | undefined;
  /** Declared environment (`APP_ENV`). Missing or unknown = capture. */
  environment: string | undefined;
  platform: ReportPlatform;
  /** Release of the backend; the service requires a version on every report. */
  appVersion?: string | undefined;
  fetch?: typeof fetch;
}

export interface ReportSubmission {
  /** Opaque id of the user: 1-200 printable ASCII characters without spaces. */
  userId: string;
  kind?: ReportKind;
  message: string;
  /** Up to 3 images (JPEG, PNG, WebP or HEIC, at most 2 MB each, without location metadata). */
  images?: Blob[];
  /** Use the server-only path: up to five opaque files (10 MiB each); cannot be combined with images. */
  files?: File[];
  /** Stable source timestamp in Unix milliseconds; omit if the source did not provide one. */
  clientCreatedAt?: number;
  /** Idempotency key (UUID). Created here when omitted; pass the same id to retry. */
  id?: string;
  /** True for a team member or a pre-release channel: stored in the same instance, only flagged. */
  internal?: boolean;
  /** Slug naming the channel (`preview`, `internal`). */
  distribution?: string;
  /** Address the user agreed to be contacted on when the report is fixed. */
  contactEmail?: string;
  /** The product's analytics person id. */
  distinctId?: string;
  /** The analytics session id of the report (Watch `getSessionId()`): triage reads that session's events. */
  sessionId?: string;
  locale?: string;
  /** Small free JSON object (page path, viewport, guild id, ...). */
  diagnostics?: Record<string, unknown>;
}

/** A report kept in memory instead of sent (every environment but production). Newest last, at most 50. */
export interface CapturedReport extends Report {
  userId: string;
  internal: true;
  environment: string;
  images: number;
  diagnostics: Record<string, unknown>;
}
export const captured: CapturedReport[] = [];

export interface FeedbackClient {
  /**
   * `send` (production, configured), `capture` (any other environment), `not_configured` (production, a value
   * missing) or `off` (production, `url` is `none`: the company runs no feedback service and said so).
   */
  readonly mode: "send" | "capture" | "not_configured" | "off";
  submitReport(input: ReportSubmission): Promise<ReportResult>;
  /** The user's reports, newest first; null when the service could not be read. */
  listMine(userId: string, options?: { limit?: number; locale?: string }): Promise<Report[] | null>;
  /** One report of the user; null when unknown, foreign, deleted or unreachable. */
  getStatus(userId: string, id: string, options?: { locale?: string }): Promise<Report | null>;
}

const USER_ID = /^[\x21-\x7e]{1,200}$/;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const isLoopback = (url: string) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(url);

export function createFeedbackClient(config: FeedbackServiceConfig): FeedbackClient {
  const environment = resolveEnvironment(config.environment);
  const url = (config.url ?? "").trim().replace(/\/+$/, "");
  const appId = (config.appId ?? "").trim();
  const serverKey = (config.serverKey ?? "").trim();
  const mode: FeedbackClient["mode"] =
    environment !== "production"
      ? "capture"
      : url.toLowerCase() === "none"
        ? "off"
        : !url || !appId || !serverKey
          ? "not_configured"
          : // A test runner that was handed production values may only reach a local fake, never a real instance.
            isTestRunner() && !isLoopback(url)
            ? "capture"
            : "send";
  const send = config.fetch ?? fetch;
  const headers = (userId: string) => ({
    authorization: `Bearer ${serverKey}`,
    "x-app-id": appId,
    "x-platform": config.platform,
    "x-user-id": userId,
  });

  async function read(userId: string, path: string): Promise<Record<string, unknown> | null> {
    if (mode !== "send" || !USER_ID.test(userId)) return null;
    try {
      const response = await send(`${url}${path}`, { headers: headers(userId) });
      return response.ok ? ((await response.json()) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  return {
    mode,
    async submitReport(input) {
      if (!USER_ID.test(input.userId)) return { ok: false, error: "invalid_user" };
      if (input.kind !== undefined && !isReportKind(input.kind)) return { ok: false, error: "invalid_kind" };
      const images = input.images ?? [];
      if (images.length > MAX_IMAGES) return { ok: false, error: "too_many_images" };
      const files = input.files;
      if (files && (images.length > 0 || files.length > 5 || files.some((file) => file.size > 10 * 1024 * 1024))) {
        return { ok: false, error: "service_error", code: "invalid_files" };
      }
      const message = files ? input.message : capMessage(input.message);
      if (!message.trim() && images.length === 0 && !files?.length) return { ok: false, error: "empty" };
      const id = input.id ?? crypto.randomUUID();
      const kind = input.kind ?? "bug";
      const diagnostics = input.diagnostics ?? {};

      if (mode === "not_configured" || mode === "off") return { ok: false, error: "not_configured" };
      if (mode === "capture") {
        const now = Date.now();
        captured.push({
          id,
          created_at: now,
          updated_at: now,
          platform: config.platform,
          kind,
          message,
          status: "received",
          userId: input.userId,
          internal: true,
          environment,
          images: images.length,
          diagnostics,
        });
        if (captured.length > 50) captured.shift();
        console.log(`[feedback:captured] ${kind} report (${environment})`);
        // Local development only: show what would have been sent (no image bytes), so the form can be checked.
        if (environment === "development") {
          const sizes = images.map((image) => image.size);
          console.log(`[feedback:captured] ${JSON.stringify({ id, kind, message, images: sizes, diagnostics })}`);
        }
        return { ok: true, id, captured: true };
      }

      // Only fields of the service's strict `meta` schema; an unknown field would be refused.
      const meta: Record<string, unknown> = {
        id,
        app_id: appId,
        platform: config.platform,
        message,
        app_version: config.appVersion?.trim() || "unknown",
        kind,
        internal: input.internal === true,
        diagnostics,
        ...(input.clientCreatedAt !== undefined ? { client_created_at: input.clientCreatedAt } : {}),
      };
      if (input.distribution && SLUG.test(input.distribution)) meta.distribution = input.distribution;
      if (input.contactEmail) meta.contact_email = input.contactEmail;
      if (input.distinctId) meta.distinct_id = input.distinctId.slice(0, 200);
      if (input.sessionId) meta.session_id = input.sessionId.slice(0, 200);
      if (input.locale) meta.locale = input.locale.slice(0, 200);
      const form = new FormData();
      form.set("meta", JSON.stringify(meta));
      for (const [index, image] of images.entries()) form.set(`image${index}`, image, `image${index}`);
      for (const [index, file] of (files ?? []).entries()) form.set(`file${index}`, file);
      try {
        const response = await send(`${url}/v1/feedback${files ? "/server" : ""}`, {
          method: "POST",
          headers: headers(input.userId),
          body: form,
        });
        const body = (await response.json().catch(() => null)) as {
          ok?: boolean;
          id?: string;
          error?: { code?: string };
        } | null;
        if (response.ok && body?.ok === true && body.id === id) return { ok: true, id, captured: false };
        const retryAfter = Number(response.headers.get("retry-after"));
        const code = body?.error?.code ?? `http_${response.status}`;
        return response.status === 429
          ? { ok: false, error: "rate_limited", code, ...(retryAfter > 0 ? { retryAfter } : {}) }
          : { ok: false, error: "service_error", code };
      } catch {
        return { ok: false, error: "network" };
      }
    },
    async listMine(userId, options = {}) {
      if (mode === "capture") return captured.filter((report) => report.userId === userId).reverse();
      const query = new URLSearchParams({ limit: String(options.limit ?? 20) });
      if (options.locale) query.set("locale", options.locale);
      const body = await read(userId, `/v1/feedback/mine?${query}`);
      return body && Array.isArray(body.reports) ? (body.reports as Report[]) : null;
    },
    async getStatus(userId, id, options = {}) {
      if (mode === "capture") return captured.find((report) => report.userId === userId && report.id === id) ?? null;
      const query = options.locale ? `?locale=${encodeURIComponent(options.locale)}` : "";
      const body = await read(userId, `/v1/feedback/${encodeURIComponent(id)}${query}`);
      return (body?.report as Report | undefined) ?? null;
    },
  };
}
