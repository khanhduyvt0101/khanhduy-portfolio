/**
 * First-party ingest path (kit/core/docs/standards/tracking.md rule 13): the browser SDK posts to `/k/v1/batch` on the
 * product's own domain and the product's server forwards the batch to watch ingest. Content blockers that drop
 * requests to a telemetry host leave a path on the site's own domain alone, so the numbers stop depending on them.
 *
 * Framework-neutral (`Request` -> `Response | null`, `null` for every other path): mount it in a Worker's `fetch`, a
 * Hono app (`c.req.raw`) or Bun.serve before the site's routes.
 *
 * What the forward keeps and drops:
 * - The visitor's address and Cloudflare geo go to watch in `x-watch-client-*` headers with the shared proxy secret
 *   (`x-watch-proxy-auth`, a server secret `WATCH_PROXY_SECRET` that watch holds too), so watch's geo and its
 *   own-infrastructure marking (QA traffic -> dev) keep working. watch matches the address and never stores it.
 *   Without the secret the route answers 503: forwarding anyway would file every visitor at the server's location and
 *   our own QA traffic as real users.
 * - Only `POST /k/v1/batch` and `POST /k/v1/traces` (+ `OPTIONS`), at most 10 MB (watch's own replay batch limit).
 * - Request headers: content type and encoding, the SDK's `authorization`, user agent and language. Never cookies.
 *   Response: status and body, no cookies.
 * - Same origin only; `allowOrigins` names other origins of the product (the app host posting to the API's path).
 */

export const INGEST_PATH = "/k";
export const MAX_INGEST_BYTES = 10 << 20;
const ROUTES = new Set(["/v1/batch", "/v1/traces"]);
const FORWARD = ["content-type", "content-encoding", "authorization", "user-agent", "accept-language"];

export type IngestProxyOptions = {
  /** watch ingest origin (`https://ingest.example.com`): the product's `WATCH_HOST`. */
  upstream: string | undefined;
  /** shared proxy secret (`WATCH_PROXY_SECRET`); unset = 503. */
  secret: string | undefined;
  /** path prefix (default `/k`) */
  path?: string;
  /** other origins allowed to post here (CORS), e.g. the app host for the API's path */
  allowOrigins?: readonly string[];
  /** the visitor's address; default `CF-Connecting-IP` (Cloudflare), never a bare `X-Forwarded-For` */
  clientIp?: (request: Request) => string | null;
  maxBytes?: number;
  fetch?: typeof fetch;
};

type CfGeo = { country?: string; city?: string; region?: string; regionCode?: string };

const enc = (v: string | undefined) => (v ? encodeURIComponent(v).slice(0, 200) : undefined);

/** The SDK host to configure in the page for this proxy: `<site origin>/k`. */
export const proxyHost = (origin: string, path = INGEST_PATH): string => `${origin.replace(/\/+$/, "")}${path}`;

/** Answers `<path>/v1/batch|traces`; `null` for any other path. */
export async function ingestProxyResponse(request: Request, opts: IngestProxyOptions): Promise<Response | null> {
  const url = new URL(request.url);
  const prefix = opts.path ?? INGEST_PATH;
  if (!url.pathname.startsWith(`${prefix}/`)) return null;
  const route = url.pathname.slice(prefix.length);
  const origin = request.headers.get("origin");
  const allowed = !origin || origin === url.origin || (opts.allowOrigins ?? []).includes(origin);
  const cors: Record<string, string> =
    origin && allowed && origin !== url.origin
      ? {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers": "content-type, content-encoding, authorization",
          "access-control-max-age": "86400",
          vary: "origin",
        }
      : {};
  const answer = (status: number, extra: Record<string, string> = {}) =>
    new Response(null, { status, headers: { "cache-control": "no-store", ...cors, ...extra } });
  if (!ROUTES.has(route)) return answer(404);
  if (!allowed) return answer(403);
  if (request.method === "OPTIONS") return answer(204);
  if (request.method !== "POST") return answer(405, { allow: "POST, OPTIONS" });
  if (!opts.secret || !opts.upstream) return answer(503);

  const max = opts.maxBytes ?? MAX_INGEST_BYTES;
  if (Number(request.headers.get("content-length") ?? 0) > max) return answer(413);
  const body = await request.arrayBuffer();
  if (body.byteLength > max) return answer(413);

  const headers = new Headers();
  for (const name of FORWARD) {
    const v = request.headers.get(name);
    if (v) headers.set(name, v);
  }
  headers.set("x-watch-proxy-auth", opts.secret);
  const ip = (opts.clientIp ?? ((r: Request) => r.headers.get("cf-connecting-ip")))(request);
  if (ip) headers.set("x-watch-client-ip", ip);
  const geo = (request as Request & { cf?: CfGeo }).cf;
  const set = (name: string, v: string | undefined) => v && headers.set(name, v);
  if (geo?.country && /^[A-Z]{2}$/.test(geo.country)) headers.set("x-watch-client-country", geo.country);
  set("x-watch-client-city", enc(geo?.city));
  set("x-watch-client-region", enc(geo?.region));
  set("x-watch-client-region-code", enc(geo?.regionCode));

  const target = `${opts.upstream.replace(/\/+$/, "")}${route}${url.search}`;
  try {
    const r = await (opts.fetch ?? fetch)(target, { method: "POST", headers, body });
    const out = new Headers({ "cache-control": "no-store", ...cors });
    const type = r.headers.get("content-type");
    if (type) out.set("content-type", type);
    return new Response(await r.arrayBuffer(), { status: r.status, headers: out });
  } catch {
    // the SDK keeps the batch and retries
    return answer(502);
  }
}
