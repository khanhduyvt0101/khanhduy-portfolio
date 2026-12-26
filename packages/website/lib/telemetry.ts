/**
 * The telemetry seam of the browser: the only client file that imports the telemetry SDK. Components import
 * `track`, `identifyUser`, `resetUser`, `captureHandled` and `setTrackingAllowed` from here; to use another
 * service, reimplement these exports. Server side of this package: `workers/app.ts` and `app/entry.server.tsx`.
 * Rules: kit/core/docs/standards/tracking.md.
 */

import {
  FIRST_TOUCH_COOKIE,
  FIRST_TOUCH_DAYS,
  LAST_TOUCH_COOKIE,
  serializeTouch,
  touchFrom,
} from "@khanhduy-portfolio/util/attribution";
import type { Events } from "@khanhduy-portfolio/util/events";
import { hostsFor } from "@khanhduy-portfolio/util/hosts";
import { product } from "@khanhduy-portfolio/util/product";
import {
  initKit,
  isTrackingAllowed,
  track as kitTrack,
  setTrackingAllowed as setKitTracking,
} from "@kit/watch/kit/browser";
import type { Track } from "@kit/watch/kit/events";
import type { PublicConfig } from "./public-config.ts";

export { captureException, captureHandled, identifyUser, isTrackingAllowed, resetUser } from "@kit/watch/kit/browser";

/** `track("sign_in_link_requested")`: typed from the catalogue. Sent in production only; printed in development. */
export const track: Track<Events> = kitTrack;

/**
 * Starts telemetry once: page views, clicks, window errors, unhandled rejections, web vitals. It sends only when the
 * environment is `production`, a key and host are present and the page is on the production origin; Do Not Track
 * and Global Privacy Control turn it off. Session replay is off; if a product turns it on (`sdk.replay`), text,
 * inputs and images are masked by default.
 */
export function initTelemetry(config: PublicConfig): void {
  initKit({
    productId: product.id,
    key: config.watch?.key,
    host: config.watch?.host,
    release: config.release,
    environment: config.environment,
    service: "web",
    productionOrigins: [hostsFor({ kind: "production" }).website],
    // Portfolio privacy choice (`.kit/customizations.md`, `docs/analytics.md`): no analytics cookie, so no consent
    // banner. The anonymous id lives in sessionStorage (one tab, gone when it closes) instead of the SDK default
    // (localStorage + a 365-day cookie); Global Privacy Control opts out like Do Not Track. Replay stays off.
    // Web vitals only where their library runs: it calls `Array.prototype.at` (Chrome 92+, Safari 15.4+) and throws
    // on every metric without it.
    sdk: {
      persistence: "sessionStorage",
      optOutByDefault: typeof navigator !== "undefined" && declined(),
      webVitals: typeof Array.prototype.at === "function",
    },
  });
  rememberFirstTouch();
}

/** Do Not Track or Global Privacy Control is on: no first-touch cookie. */
function declined(): boolean {
  return (
    navigator.doNotTrack === "1" || (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true
  );
}

/** `; domain=<product domain>` on the product's hosts, so the API host reads the cookie too; none on localhost. */
const cookieDomain = (): string =>
  location.hostname === product.domain || location.hostname.endsWith(`.${product.domain}`)
    ? `; domain=${product.domain}`
    : "";

/**
 * First and last touch (`util/lib/attribution.ts`): the landing page's UTM, `ref` or ad click id, else an outside
 * referrer, kept in first-party cookies on the product's domain (the app and API hosts read them, so sign-up and
 * checkout carry them). Only while tracking is allowed. The first one is never overwritten; the last one is replaced
 * by every new tagged or referred visit (a direct or own-site visit keeps it). This site's Worker sets them
 * (`POST /touch`, HttpOnly, so Safari keeps them 90 days); page-script cookies only when that call fails.
 */
export function rememberFirstTouch(): void {
  if (!isTrackingAllowed() || declined()) {
    // `/go/` set the touch cookies on its redirect before this page knew of the opt-out switch: delete them
    if (new URLSearchParams(location.search).get("kgo") === "1")
      fetch("/touch", { method: "DELETE", credentials: "same-origin", keepalive: true }).catch(() => {});
    return;
  }
  // Coming back from checkout, the billing portal or sign-in gives no touch (`RETURN_HOSTS`): the last touch stays.
  // Custom `returnHosts` / `ownHosts`: pass the same values here and to the `/go` and `/touch` routes.
  const touch = touchFrom(location.href, document.referrer, product.domain);
  if (!touch) return;
  fetch("/touch", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: location.href, referrer: document.referrer }),
    keepalive: true,
  })
    .then((r) => {
      if (!r.ok) scriptCookies(touch);
    })
    .catch(() => scriptCookies(touch));
}

/** Fallback of `rememberFirstTouch`: the touch in page-script cookies (Safari keeps these 7 days at most). */
function scriptCookies(touch: NonNullable<ReturnType<typeof touchFrom>>): void {
  const secure = location.protocol === "https:" ? "; secure" : "";
  const attrs = `; max-age=${FIRST_TOUCH_DAYS * 86_400}; path=/; samesite=lax${secure}${cookieDomain()}`;
  const value = serializeTouch(touch);
  if (!document.cookie.split(/;\s*/).some((c) => c.startsWith(`${FIRST_TOUCH_COOKIE}=`)))
    document.cookie = `${FIRST_TOUCH_COOKIE}=${value}${attrs}`;
  document.cookie = `${LAST_TOUCH_COOKIE}=${value}${attrs}`;
}

/**
 * The opt-out switch: stops (or resumes) analytics; turning it off also deletes both touch cookies (the HttpOnly ones
 * through `DELETE /touch`, which page script cannot delete).
 */
export function setTrackingAllowed(allowed: boolean): void {
  setKitTracking(allowed);
  if (allowed) return;
  for (const name of [FIRST_TOUCH_COOKIE, LAST_TOUCH_COOKIE])
    document.cookie = `${name}=; max-age=0; path=/${cookieDomain()}`;
  fetch("/touch", { method: "DELETE", credentials: "same-origin", keepalive: true }).catch(() => {});
}
