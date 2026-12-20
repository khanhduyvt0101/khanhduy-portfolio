/**
 * The report route of a product API: `POST /api/feedback` forwards the signed-in user's text and up to 3 images to
 * the feedback service; `GET /api/feedback` lists that user's reports with their status. Fetch API only:
 *
 *   app.on(["GET", "POST"], REPORT_PATH, reportRoute({ service, user, allow: perUserLimit() }));   // Hono
 *
 * The browser never sees the server key or the service: it talks to this route with its session.
 */
import { redactLine } from "./completeness.ts";
import {
  capMessage,
  isReportKind,
  MAX_BREADCRUMBS,
  MAX_ERRORS,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  MAX_LOG_LINES,
  MAX_REQUEST_BYTES,
  type Report,
  type ReportContext,
  type ReportError,
  type ReportResult,
} from "./contract.ts";
import type { FeedbackClient } from "./server.ts";

export interface ReportUser {
  id: string;
  /** Used as the contact address only when the user ticked "tell me when it is fixed". */
  email?: string | undefined;
  /** Team member: the report is flagged `internal`. */
  internal?: boolean | undefined;
}

export interface ReportRouteOptions {
  /** The service client, or a function returning it (a Worker reads its bindings per request). */
  service: FeedbackClient | (() => FeedbackClient);
  /** The signed-in user of the request from the product's session; null = 401. */
  user: (request: Request) => ReportUser | null | undefined | Promise<ReportUser | null | undefined>;
  /** Return false to refuse a submission (rate limit, blocked user): the route answers 429. */
  allow?: (request: Request, user: ReportUser) => boolean | Promise<boolean>;
  /** Called when a report could not be delivered (service down, production without its key). Report it. */
  onError?: (error: Error, context: { code: string }) => void;
}

const json = (body: ReportResult | { ok: true; reports: Report[] }, status: number, retryAfter?: number) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "no-store", ...(retryAfter ? { "retry-after": String(retryAfter) } : {}) },
  });
const fail = (error: ReportError, status: number) => json({ ok: false, error }, status);

/** A simple per-user limit kept in memory (per process or isolate); the service enforces the real quotas. */
export function perUserLimit(options: { max?: number; windowMs?: number } = {}) {
  const max = options.max ?? 5;
  const windowMs = options.windowMs ?? 60_000;
  const seen = new Map<string, number[]>();
  return (_request: Request, user: ReportUser): boolean => {
    const now = Date.now();
    const recent = (seen.get(user.id) ?? []).filter((at) => now - at < windowMs);
    if (recent.length < max) recent.push(now);
    else return false;
    if (seen.size > 5000) seen.clear();
    seen.set(user.id, recent);
    return true;
  };
}

/** Keeps only the known context keys, each a short string: nothing else from the browser reaches the service. */
function readContext(raw: unknown): ReportContext {
  let value: unknown = null;
  try {
    value = typeof raw === "string" ? JSON.parse(raw) : null;
  } catch {
    return {};
  }
  if (typeof value !== "object" || value === null) return {};
  const input = value as Record<string, unknown>;
  const text = (key: string, max: number) => (typeof input[key] === "string" ? input[key].slice(0, max) : undefined);
  const context: ReportContext = {};
  const path = text("path", 400)?.split(/[?#]/)[0]?.slice(0, 200);
  if (path?.startsWith("/")) context.path = path;
  const release = text("release", 64);
  if (release) context.release = release;
  const viewport = text("viewport", 20);
  if (viewport && /^\d{1,5}x\d{1,5}$/.test(viewport)) context.viewport = viewport;
  const userAgent = text("user_agent", 300);
  if (userAgent) context.user_agent = userAgent;
  const locale = text("locale", 35);
  if (locale) context.locale = locale;
  // The rings: the newest items only, each re-redacted here (the browser's redaction is not trusted).
  const ring = <K extends string>(key: string, field: K, max: number, chars: number) => {
    const list = Array.isArray(input[key]) ? (input[key] as unknown[]).slice(-max) : [];
    return list.flatMap((raw) => {
      const item = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
      const value = typeof item[field] === "string" ? redactLine(item[field] as string, chars) : "";
      const at = typeof item.at === "number" && Number.isFinite(item.at) ? Math.trunc(item.at) : 0;
      return value ? [{ at, [field]: value } as { at: number } & Record<K, string>] : [];
    });
  };
  const breadcrumbs = ring("breadcrumbs", "name", MAX_BREADCRUMBS, 120);
  if (breadcrumbs.length) context.breadcrumbs = breadcrumbs;
  const errors = ring("errors", "message", MAX_ERRORS, 300);
  if (errors.length) context.errors = errors;
  const logs = ring("logs", "line", MAX_LOG_LINES, 300);
  if (logs.length) context.logs = logs;
  return context;
}

/** The browser's Watch ids (`watchHeaders()` of the telemetry wrapper), when the client sent them. */
function watchIds(request: Request): { sessionId?: string; watchId?: string } {
  const id = (name: string) => {
    const value = request.headers.get(name)?.trim() ?? "";
    return /^[\w.:-]{1,100}$/.test(value) ? value : undefined;
  };
  const sessionId = id("x-watch-session");
  const watchId = id("x-watch-id");
  return { ...(sessionId ? { sessionId } : {}), ...(watchId ? { watchId } : {}) };
}

/** Handles one request of the report route. Never throws: a failing service must not break the page. */
export async function handleReport(request: Request, options: ReportRouteOptions): Promise<Response> {
  if (request.method !== "POST" && request.method !== "GET") return fail("method_not_allowed", 405);
  const user = await Promise.resolve(options.user(request)).catch(() => null);
  if (!user) return fail("unauthorized", 401);
  const service = typeof options.service === "function" ? options.service() : options.service;
  const failed = (code: string) => options.onError?.(new Error(`feedback report not delivered: ${code}`), { code });

  if (request.method === "GET") {
    const reports = await service.listMine(user.id, { limit: 20 });
    // Attachment URLs point into the service and need its key: the list carries text and status only.
    return json(
      {
        ok: true,
        reports: (reports ?? []).map(({ id, created_at, updated_at, kind, message, status, closed_reason, fix }) => ({
          id,
          created_at,
          updated_at,
          ...(kind ? { kind } : {}),
          message,
          status,
          closed_reason: closed_reason ?? null,
          fix: fix ?? null,
        })),
      },
      200,
    );
  }

  if (Number(request.headers.get("content-length") ?? 0) > MAX_REQUEST_BYTES) return fail("too_large", 413);
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail("invalid_body", 400);
  }
  const kind = form.get("kind") ?? "bug";
  if (!isReportKind(kind)) return fail("invalid_kind", 400);
  const images: Blob[] = [];
  for (const [name, entry] of form.entries()) {
    // Typed through `unknown`: some runtimes' FormData types say the values are strings only.
    const value: unknown = entry;
    if (!name.startsWith("image") || !(value instanceof Blob) || value.size === 0) continue;
    if (images.length >= MAX_IMAGES) return fail("too_many_images", 400);
    if (value.size > MAX_IMAGE_BYTES) return fail("image_too_large", 413);
    images.push(value);
  }
  const text = form.get("message");
  const message = capMessage(typeof text === "string" ? text : "");
  if (!message && images.length === 0) return fail("empty", 400);
  if (options.allow && !(await options.allow(request, user))) return fail("rate_limited", 429);

  const context = readContext(form.get("context"));
  const watch = watchIds(request);
  const id = form.get("id");
  const result = await service.submitReport({
    userId: user.id,
    kind,
    message,
    images,
    internal: user.internal === true,
    distinctId: user.id,
    ...(watch.sessionId ? { sessionId: watch.sessionId } : {}),
    // the account id and the anonymous browser id before sign-in: triage finds the user's events with either
    diagnostics: { ...context, user_id: user.id, ...(watch.watchId ? { watch_id: watch.watchId } : {}) },
    ...(typeof id === "string" && /^[0-9a-f-]{36}$/.test(id) ? { id } : {}),
    ...(context.locale ? { locale: context.locale } : {}),
    ...(form.get("notify") === "1" && user.email ? { contactEmail: user.email } : {}),
  });
  if (result.ok) return json(result, 200);
  if (result.error === "rate_limited") return json({ ok: false, error: "rate_limited" }, 429, result.retryAfter);
  if (result.error === "not_configured") {
    if (service.mode !== "off") failed("not_configured"); // a declared absence is not an error to report
    return fail("not_configured", 503);
  }
  if (result.error === "service_error" || result.error === "network") {
    failed(result.code ?? result.error);
    return fail(result.error, 502);
  }
  return fail(result.error, 400);
}

/** Hono-compatible handler (`c.req.raw` is the Fetch request). Mount it for GET and POST on `REPORT_PATH`. */
export function reportRoute(options: ReportRouteOptions) {
  return (c: { req: { raw: Request } }): Promise<Response> => handleReport(c.req.raw, options);
}
