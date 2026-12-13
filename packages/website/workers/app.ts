import { carryResponse } from "@khanhduy-portfolio/util/attribution";
import { product } from "@khanhduy-portfolio/util/product";
import { ingestProxyResponse } from "@kit/watch/kit/proxy";
import { withKitWatch } from "@kit/watch/kit/worker";
import { createRequestHandler } from "react-router";

const render = createRequestHandler(() => import("virtual:react-router/server-build"), import.meta.env.MODE);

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
      (await ingestProxyResponse(request, {
        upstream: env.WATCH_HOST,
        secret: (env as { WATCH_PROXY_SECRET?: string }).WATCH_PROXY_SECRET,
      })) ??
      carryResponse(request, { ownDomain: product.domain }) ??
      render(request),
  },
);
