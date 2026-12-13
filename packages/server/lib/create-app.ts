import { apiPaths, checkoutInputSchema, type Session } from "@khanhduy-portfolio/util/api";
import { noTouch, readTouches, touchProps } from "@khanhduy-portfolio/util/attribution";
import { env } from "cloudflare:workers";
import { ingestProxyResponse } from "@kit/watch/kit/proxy";
import { ORPCError, onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import {
  authWithTouch,
  type ClaimInput,
  claimInstall,
  claimProps,
  clientId,
  createHandoff,
  touchesOf,
} from "./attribution.ts";
import { getAuth, trustedOrigins } from "./create-auth.ts";
import { createCheckout } from "./create-checkout.ts";
import { feedbackReports } from "./feedback.ts";
import { getDb } from "./get-db.ts";
import { healthz } from "./healthz.ts";
import { relayLicenseKey } from "./license-keys.ts";
import { authInstall, createInstallCheckout, licenseOf } from "./mcp-install.ts";
import { licenseRelayConfig } from "./polar.ts";
import { polarWebhook } from "./polar-webhook.ts";
import { router } from "./router.ts";
import { isServiceCall } from "./service-auth.ts";
import { sessionUser } from "./session-user.ts";
import { supportChat } from "./support-chat.ts";
import { captureException, captureHandled, track } from "./telemetry.ts";

/**
 * The API: better-auth at `/api/auth/*`, the oRPC router at `/rpc/*` (`lib/router.ts`), the routes of
 * `@khanhduy-portfolio/util/api`, the payment webhook, feedback, live chat and health. CORS with credentials for the website only. The API host is not a website: every response says
 * `X-Robots-Tag: noindex`.
 */
export function createApp() {
  const app = new Hono();

  // Errors no handler caught: HTTP exceptions below 500 answer for themselves; anything else is reported once.
  app.onError((error, c) => {
    if (error instanceof HTTPException && error.status < 500) return error.getResponse();
    captureException(error, { tags: { where: "worker_fetch", path: c.req.path } });
    return c.json({ error: "internal" }, 500);
  });

  app.use(async (c, next) => {
    await next();
    c.res = new Response(c.res.body, c.res);
    c.res.headers.set("x-robots-tag", "noindex");
  });

  // Unexpected procedure errors are reported once; expected ones (401, 400 bad input) are answers, not bugs.
  const rpc = new RPCHandler(router, {
    clientInterceptors: [
      onError((error, { path }) => {
        if (!(error instanceof ORPCError) || error.code === "INTERNAL_SERVER_ERROR")
          captureException(error instanceof ORPCError ? (error.cause ?? error) : error, {
            tags: { where: "orpc", path: path.join(".") },
          });
      }),
    ],
  });

  const corsPolicy = cors({
    origin: (origin) => (trustedOrigins().includes(origin) ? origin : null),
    credentials: true,
    allowHeaders: ["content-type"],
    allowMethods: ["GET", "POST", "OPTIONS"],
    maxAge: 600,
  });
  app.use("/api/*", corsPolicy);
  app.use(`${apiPaths.rpc}/*`, corsPolicy);

  app.get(apiPaths.health, () => healthz());
  // first-party ingest path of the app (tracking.md rule 13): its telemetry goes here, forwarded to watch with the
  // visitor's address and geo under WATCH_PROXY_SECRET; CORS for the app's own origins only, no cookies forwarded
  app.on(
    ["POST", "OPTIONS"],
    "/k/*",
    async (c) =>
      (await ingestProxyResponse(c.req.raw, {
        upstream: env.WATCH_HOST,
        secret: env.WATCH_PROXY_SECRET,
        allowOrigins: trustedOrigins(),
      })) ?? c.notFound(),
  );
  // Better Auth; the visitor's touch rides through sign-in redirects (mail link, OAuth) and comes back (lib/attribution.ts)
  app.on(["GET", "POST"], `${apiPaths.auth}/*`, (c) => authWithTouch(c.req.raw, (r) => getAuth().handler(r)));

  // oRPC: the context carries the session user, the database and whether a service (the bot) calls.
  app.use(`${apiPaths.rpc}/*`, async (c, next) => {
    const headers = c.req.raw.headers;
    const context = { user: await sessionUser(headers), db: getDb(), track, service: await isServiceCall(headers) };
    const { matched, response } = await rpc.handle(c.req.raw, { prefix: apiPaths.rpc, context });
    if (matched) return response;
    await next();
  });

  app.get(apiPaths.session, async (c) => {
    const body: Session = { user: await sessionUser(c.req.raw.headers) };
    return c.json(body, 200, { "cache-control": "no-store" });
  });

  app.post(apiPaths.checkout, async (c) => {
    const user = await sessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const input = checkoutInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_input" }, 400);
    // Touches (tracking.md rule 11): the cookies, else the user's stored ones (a sign-up from the app or another
    // browser); on the event and in the order metadata, so the purchase carries them too.
    let touches = readTouches(c.req.header("cookie"));
    if (noTouch(touches)) {
      const { origin: _origin, ...stored } = await touchesOf(`user:${user.id}`);
      touches = stored;
    }
    track("checkout_started", { plan: input.data.plan, ...touchProps(touches) });
    return c.json(await createCheckout(user, input.data.plan, touches));
  });

  // Attribution (lib/attribution.ts): the website hands its touches to an app download; an app install claims them.
  app.post(apiPaths.attributionHandoff, async (c) =>
    c.json(await createHandoff(c.req.raw, readTouches(c.req.header("cookie"))), 200, { "cache-control": "no-store" }),
  );
  app.post(apiPaths.attributionClaim, async (c) => {
    const input = ((await c.req.json().catch(() => null)) ?? {}) as ClaimInput;
    const claimed = await claimInstall(c.req.raw, input);
    if (!claimed.ok) return c.json({ error: "invalid_input" }, 400);
    const distinct = clientId((input as { distinct_id?: unknown }).distinct_id);
    track("install_attributed", claimProps(input.platform, claimed.origin, claimed.touches), distinct);
    return c.json({ match: claimed.origin, ...touchProps(claimed.touches) }, 200, { "cache-control": "no-store" });
  });

  // MCP server installs (lib/mcp-install.ts): licence and a checkout bound to the install, no session.
  app.get(apiPaths.mcpLicense, async (c) => {
    const install = await authInstall(c.req.raw.headers);
    if (!install) return c.json({ error: "unauthorized" }, 401);
    return c.json(licenseOf(install), 200, { "cache-control": "no-store" });
  });
  app.post(apiPaths.mcpCheckout, async (c) => {
    const install = await authInstall(c.req.raw.headers);
    if (!install) return c.json({ error: "unauthorized" }, 401);
    const input = checkoutInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_input" }, 400);
    track("checkout_started", { plan: input.data.plan });
    return c.json(await createInstallCheckout(install, input.data.plan));
  });

  // Native apps' license keys (lib/license-keys.ts): pinned provider version here, the app falls back on its own.
  app.post(`${apiPaths.licenseKeys}/:action`, async (c) =>
    relayLicenseKey(
      c.req.param("action"),
      await c.req.json().catch(() => null),
      licenseRelayConfig(),
      (problem, tags) => captureHandled(new Error(problem), { where: "license_relay", ...tags }),
    ),
  );

  app.post(apiPaths.polarWebhook, (c) => polarWebhook(c.req.raw));

  // Reports go to the feedback service (lib/feedback.ts): POST submits, GET lists the user's reports with status.
  app.on(["GET", "POST"], apiPaths.feedback, feedbackReports);

  // Live chat config + the signed-in user's chat identity (lib/support-chat.ts); the sites' <SupportChat /> reads it.
  app.get(apiPaths.supportChat, async (c) => (await supportChat(c.req.raw)) ?? c.json({ error: "not_found" }, 404));

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  return app;
}

/** True outside production: used to keep test-only behaviour out of the live API. */
export const isProduction = (): boolean => env.APP_ENV === "production";
