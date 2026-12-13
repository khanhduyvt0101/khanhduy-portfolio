import { carryResponse } from "@khanhduy-portfolio/util/attribution";
import { hostsFor } from "@khanhduy-portfolio/util/hosts";
import { product } from "@khanhduy-portfolio/util/product";
import { ingestProxyResponse } from "@kit/watch/kit/proxy";
import { withKitWatch } from "@kit/watch/kit/worker";
import { createRequestHandler } from "react-router";

const render = createRequestHandler(() => import("virtual:react-router/server-build"), import.meta.env.MODE);

/** The headers `public/_headers` gives static files, on the Worker's own responses too (pages, SEO files, 404). */
const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "strict-transport-security": "max-age=31536000",
};

/** Static-export paths that moved, answered 308 to the new path (relative, as Cloudflare Pages did). */
const OLD_PATHS: Record<string, string> = { "/index.html": "/", "/analytics-frame.html": "/analytics-frame" };

/**
 * The canonical origin is `https://www.khanhduy.com` (as on the Next.js site). The apex answers 308 to the same path
 * and query on www: this replaces the separate `khanhduy-redirect` Pages project.
 */
export function apexRedirect(request: Request): Response | null {
  const url = new URL(request.url);
  // Old static-export URLs answered 308 with a relative Location (Pages); keep both for old links. The assets
  // binding would answer `/analytics-frame.html` with 307, so wrangler.jsonc routes it to the Worker first.
  const moved = OLD_PATHS[url.pathname];
  if (moved)
    return new Response(null, { status: 308, headers: { location: `${moved}${url.search}`, ...SECURITY_HEADERS } });
  if (url.hostname !== product.domain) return null;
  const www = new URL(hostsFor({ kind: "production" }).website);
  url.protocol = www.protocol;
  url.hostname = www.hostname;
  url.port = "";
  return new Response(null, { status: 308, headers: { location: url.toString(), ...SECURITY_HEADERS } });
}

export function withSecurityHeaders(response: Response, env: { APP_ENV?: string }): Response {
  // Redirects from `Response.redirect` and some platform responses have immutable headers: copy first.
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS))
    if (!out.headers.has(name)) out.headers.set(name, value);
  if (env.APP_ENV !== "production") out.headers.set("x-robots-tag", "noindex, nofollow");
  if (!out.headers.has("cache-control") && out.headers.get("content-type")?.startsWith("text/html"))
    out.headers.set("cache-control", "public, max-age=0, must-revalidate");
  return out;
}

/**
 * Worker `khanhduy-portfolio-web`: server-renders the React Router app. Wrapped by watch (service `website-worker`) so
 * errors that escape rendering are reported; loader and render errors are reported in `app/entry.server.tsx`.
 * `/k/*` is the first-party ingest path (tracking.md rule 13): the page's telemetry goes to this site and this Worker
 * forwards it to watch with the visitor's address and geo under `WATCH_PROXY_SECRET` (on when `WATCH_PROXY` is `1`).
 * A page visit with `?kt=` (a checkout or sign-in return carrying the visitor's touch) restores missing touch cookies
 * and redirects to the same page without it (kit/core/attribution `carryResponse`).
 */
export default withKitWatch(
  (env: Env) => ({
    productId: product.id,
    key: env.WATCH_KEY,
    host: env.WATCH_HOST,
    release: env.APP_RELEASE,
    environment: env.APP_ENV,
    service: "website-worker",
    force: (env as { KIT_WATCH_FORCE?: string }).KIT_WATCH_FORCE,
    forceKey: (env as { KIT_WATCH_FORCE_KEY?: string }).KIT_WATCH_FORCE_KEY,
  }),
  {
    fetch: async (request: Request, env: Env) =>
      apexRedirect(request) ??
      withSecurityHeaders(
        (await ingestProxyResponse(request, {
          upstream: env.WATCH_HOST,
          secret: (env as { WATCH_PROXY_SECRET?: string }).WATCH_PROXY_SECRET,
        })) ??
          carryResponse(request, { ownDomain: product.domain }) ??
          (await render(request)),
        env,
      ),
  },
);
