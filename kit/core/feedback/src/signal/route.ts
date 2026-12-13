/**
 * Server side of the SIGNAL path: `POST /api/signal` on the product API. Reports (bug, idea, ...) are `../report`. Validates the body and forwards it
 * to watch as one `$feedback` event. Written against the Fetch API, so it runs in any Worker framework:
 *
 *   app.post(SIGNAL_PATH, signalRoute({ distinctId: (request) => sessionUserId(request) }));   // Hono
 */
// Relative on purpose: core modules sit side by side in the kit and in a product (`kit/core/<module>`).
import { kitWatch } from "../../../watch/js/kit/worker.ts";
import { parseSignal, SIGNAL_BODY_MAX, type SignalInput, type SignalResult } from "./contract.ts";

export interface SignalRouteOptions {
  /** Who sent it: the signed-in user id, else an anonymous visitor id. Undefined = no person attached. */
  distinctId?: (request: Request) => string | undefined | Promise<string | undefined>;
  /**
   * Sends the event; returns its id, or undefined when telemetry is off (the route then answers `id: null`).
   * Default: the current invocation's watch client (`withKitWatch`). Replace it in tests or to add product properties.
   */
  send?: (
    feedback: WatchSignal,
    distinctId: string | undefined,
    request: Request,
  ) => string | undefined | Promise<string | undefined>;
  /** Return false to refuse (rate limit, blocked user): the route answers 429. */
  allow?: (request: Request, feedback: SignalInput) => boolean | Promise<boolean>;
}

/** The properties of the `$feedback` event the route sends. */
export type WatchSignal = {
  kind: SignalInput["kind"];
  rating?: 1 | -1;
  text?: string;
  surface?: string;
  path?: string;
  source: "web_widget";
};

const json = (body: SignalResult | { ok: false; error: "rate_limited" }, status: number) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** Handles one feedback request. Never throws: watch being down must not break the page. */
export async function handleSignal(request: Request, options: SignalRouteOptions = {}): Promise<Response> {
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  if (raw.length > SIGNAL_BODY_MAX) return json({ ok: false, error: "too_large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const parsed = parseSignal(body);
  if (!parsed.ok) return json(parsed, 400);
  const { website, ...input } = parsed.value;
  // Honeypot filled: answer like a success so a bot learns nothing, send nothing.
  if (website) return json({ ok: true, id: null }, 200);
  if (options.allow && !(await options.allow(request, input))) return json({ ok: false, error: "rate_limited" }, 429);
  try {
    const distinctId = await options.distinctId?.(request);
    const send = options.send ?? ((f, id) => kitWatch()?.feedback(f, id));
    const id = await send({ ...input, source: "web_widget" }, distinctId, request);
    return json({ ok: true, id: id ?? null }, 200);
  } catch {
    return json({ ok: true, id: null }, 200);
  }
}

/** Hono-compatible handler (`c.req.raw` is the Fetch request). */
export function signalRoute(options: SignalRouteOptions = {}) {
  return (c: { req: { raw: Request } }): Promise<Response> => handleSignal(c.req.raw, options);
}
