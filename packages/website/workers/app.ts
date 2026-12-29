import { carryResponse } from "@khanhduy-portfolio/util/attribution";
import { hostsFor } from "@khanhduy-portfolio/util/hosts";
import { product } from "@khanhduy-portfolio/util/product";
import { ingestProxyResponse } from "@kit/watch/kit/proxy";
import { supportChatPermissions, withSupportChat } from "@kit/support-chat/csp";
import { captureException, withKitWatch } from "@kit/watch/kit/worker";
import { createRequestHandler } from "react-router";
import { loader as contactLoader, action as contact } from "../app/routes/api-contact.ts";
import { loader as go } from "../app/routes/go.ts";
import { loader as healthz } from "../app/routes/healthz.ts";
import { action as touch } from "../app/routes/touch.ts";
import { noindexTwins } from "../lib/seo.ts";
import { readStatus } from "../lib/status.ts";
import { answerWith, NONE, pageFor, type StoredPages } from "../lib/stored-pages.ts";
import { SUPPORT_DESK_URL, supportChat } from "../lib/support-chat.ts";
import list from "./pages.txt";

const render = createRequestHandler(() => import("virtual:react-router/server-build"), import.meta.env.MODE);

/** Written into the finished build by `scripts/store-pages.ts`; empty in development and while the pages are being stored. */
const STORED: StoredPages = list.startsWith("{") ? JSON.parse(list) : NONE;

/** A stored page, or a small address answered by its route's own function without the router around it; null = render. */
async function withoutRendering(request: Request, env: Env): Promise<Response | null> {
  const now = Date.now();
  const page = await pageFor(STORED, request, now, () => readStatus(env.STATUS));
  const stored = await answerWith(page, request, now, env.ASSETS);
  if (stored) return stored;
  const { pathname } = new URL(request.url);
  const isRead = request.method === "GET" || request.method === "HEAD";
  if (isRead && pathname === "/healthz") return healthz();
  if (isRead && /^\/go(?:\/[\w.~-]+){1,3}$/.test(pathname) && !pathname.endsWith(".data")) return go({ request });
  if (!isRead && pathname === "/touch") return await touch({ request });
  if (pathname === "/api/contact") return isRead ? contactLoader() : await contact({ request });
  return null;
}

/** The headers `public/_headers` gives static files, on the Worker's own responses too (pages, SEO files, 404). */
const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "strict-transport-security": "max-age=31536000",
  "x-frame-options": "DENY",
  // The live chat's frame may ask for the microphone (voice notes) and camera: this page and the desk only.
  "permissions-policy": supportChatPermissions(
    SUPPORT_DESK_URL,
    "geolocation=(), payment=(), usb=(), browsing-topics=()",
  ),
};

/**
 * Content-Security-Policy of every Worker response (all HTML is server-rendered here; static assets carry no CSP).
 * React Router's hydration is inline; the 3D desk ("Mini") runs Rapier physics as WebAssembly instantiated from an
 * inlined data: module ('wasm-unsafe-eval', connect-src data:) and three.js may decode textures in blob: workers. The page may post telemetry to the watch ingest only in production (the same rule as the root loader);
 * the `/k` first-party path is covered by `'self'`. Every page allows the live chat's desk (`withSupportChat`: its
 * script, styles, images, media, frame, fonts, and https + wss in connect-src), in every environment (kit rule).
 */
export function contentSecurityPolicy(env: { APP_ENV?: string; WATCH_HOST?: string }): string {
  let watch = "";
  if (env.APP_ENV === "production" && env.WATCH_HOST) {
    try {
      const url = new URL(env.WATCH_HOST);
      if (url.protocol === "https:") watch = ` ${url.origin}`;
    } catch {
      // a malformed host gets no CSP exception; the page still renders and its telemetry is blocked
    }
  }
  const base = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self' data: blob:${watch}`,
    "worker-src 'self' blob:",
    "media-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
  return withSupportChat(base, SUPPORT_DESK_URL);
}

/** Static-export paths that moved, answered 308 to the new path (relative, as Cloudflare Pages did). */
const OLD_PATHS: Record<string, string> = { "/index.html": "/" };

/**
 * The canonical origin is `https://www.khanhduy.com` (as on the Next.js site). The apex answers 308 to the same path
 * and query on www: this replaces the separate `khanhduy-redirect` Pages project.
 */
export function apexRedirect(request: Request): Response | null {
  const url = new URL(request.url);
  // Old static-export URLs answered 308 with a relative Location (Pages); keep them for old links.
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

export function withSecurityHeaders(response: Response, env: { APP_ENV?: string; WATCH_HOST?: string }): Response {
  // Redirects from `Response.redirect` and some platform responses have immutable headers: copy first.
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS))
    if (!out.headers.has(name)) out.headers.set(name, value);
  if (!out.headers.has("content-security-policy"))
    out.headers.set("content-security-policy", contentSecurityPolicy(env));
  if (env.APP_ENV !== "production") out.headers.set("x-robots-tag", "noindex, nofollow");
  if (!out.headers.has("cache-control") && out.headers.get("content-type")?.startsWith("text/html"))
    out.headers.set("cache-control", "public, max-age=0, must-revalidate");
  return out;
}

/**
 * Worker `khanhduy-portfolio-web`: gives out the pages stored at the release (`lib/stored-pages.ts`) and server-renders the rest. Wrapped by watch (service `website-worker`) so
 * errors that escape rendering are reported; loader and render errors are reported in `app/entry.server.tsx`.
 * `/k/*` is the first-party ingest path (tracking.md rule 13): the page's telemetry goes to this site and this Worker
 * forwards it to watch with the visitor's address and geo under `WATCH_PROXY_SECRET` (on when `WATCH_PROXY` is `1`).
 * A page visit with `?kt=` (a checkout or sign-in return carrying the visitor's touch) restores missing touch cookies
 * and redirects to the same page without it (kit/core/attribution `carryResponse`). Machine twins (llms.txt, `.md`,
 * feeds) leave last with `X-Robots-Tag: noindex` (`noindexTwins`).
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
      noindexTwins(
        request,
        withSecurityHeaders(
          (await ingestProxyResponse(request, {
            upstream: env.WATCH_HOST,
            secret: (env as { WATCH_PROXY_SECRET?: string }).WATCH_PROXY_SECRET,
          })) ??
            (await supportChat(request, env, (error, { code }) =>
              captureException(error, { tags: { where: "support_chat", code } }),
            )) ??
            carryResponse(request, { ownDomain: product.domain }) ??
            (await withoutRendering(request, env)) ??
            (await render(request)),
          env,
        ),
      ),
  },
);
