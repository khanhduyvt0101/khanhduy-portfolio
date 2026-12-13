import { mergeTouches, noTouch, readTouches, touchProps } from "@khanhduy-portfolio/util/attribution";
import { product } from "@khanhduy-portfolio/util/product";
import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { getOAuthState } from "better-auth/api";
import { magicLink } from "better-auth/plugins";
import { authMethod, carriedTouches, clientId, saveTouches, touchesOf } from "./attribution.ts";
import { MagicLinkEmail } from "./emails/magic-link-email.tsx";
import { getDb } from "./get-db.ts";
import { account, session, user, verification } from "./schema.ts";
import { sendEmail } from "./send-email.ts";
import { track } from "./telemetry.ts";

/** Origins allowed to call the API with credentials: the website, the signed-in app and the API (auth callbacks). */
export function trustedOrigins(): string[] {
  return [...new Set([env.WEBSITE_URL, env.APP_URL, env.API_URL].filter((origin): origin is string => !!origin))];
}

/**
 * Better Auth on the API: `baseURL = API_URL`, mounted at `/api/auth`, session cookie on `COOKIE_DOMAIN` (shared
 * with the website) with `AUTH_COOKIE_PREFIX` (differs per preview slot). Magic link always; Google when its
 * client id and secret are set. Redirect URI for Google: `${API_URL}/api/auth/callback/google`.
 */
export function createAuth() {
  const domain = env.COOKIE_DOMAIN || undefined;
  return betterAuth({
    appName: product.name,
    baseURL: env.API_URL,
    basePath: "/api/auth",
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: trustedOrigins(),
    database: drizzleAdapter(getDb(), { provider: "sqlite", schema: { user, session, account, verification } }),
    session: { expiresIn: 60 * 60 * 24 * 60, updateAge: 60 * 60 * 24 },
    // The auth seam of tracking: one sign-up per new user (with the first and last touch the website set, rule 11 of
    // tracking.md, stored as the user's attribution), one sign-in per new session for every login method (magic link,
    // OAuth), both with the user id. Touches: the cookies, else what the sign-in carried through its redirect
    // (`authWithTouch` in lib/attribution.ts: a mail link opened in another browser, an OAuth return without cookies).
    databaseHooks: {
      user: {
        create: {
          after: async (created, ctx) => {
            const headers = (ctx as { headers?: Headers } | null | undefined)?.headers;
            // Touches: the website's cookies, then the carried ones, else those an app install claimed
            // (`x-install-id`, lib/attribution.ts).
            let touches = mergeTouches(readTouches(headers?.get("cookie")), await carriedTouches(ctx, getOAuthState));
            let origin: "cookie" | "install" = "cookie";
            const installId = clientId(headers?.get("x-install-id") ?? undefined, 8);
            if (noTouch(touches) && installId) {
              const { origin: _o, ...claimed } = await touchesOf(`install:${installId}`);
              touches = claimed;
              origin = "install";
            }
            await saveTouches(`user:${created.id}`, touches, origin);
            track("signed_up", { method: authMethod(ctx), ...touchProps(touches) }, created.id);
          },
        },
      },
      session: {
        create: {
          after: async (created, ctx) => {
            const headers = (ctx as { headers?: Headers } | null | undefined)?.headers;
            const touches = mergeTouches(readTouches(headers?.get("cookie")), await carriedTouches(ctx, getOAuthState));
            track("signed_in", { method: authMethod(ctx), ...touchProps(touches) }, created.userId);
          },
        },
      },
    },
    advanced: {
      cookiePrefix: env.AUTH_COOKIE_PREFIX || product.id,
      crossSubDomainCookies: domain ? { enabled: true, domain } : { enabled: false },
    },
    socialProviders:
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
              prompt: "select_account",
            },
          }
        : undefined,
    plugins: [
      magicLink({
        expiresIn: 60 * 15,
        sendMagicLink: async ({ email, url }) => {
          await sendEmail({
            to: email,
            subject: `Your ${product.name} sign-in link`,
            kind: "magic_link",
            body: MagicLinkEmail({ url, productName: product.name }),
          });
        },
      }),
    ],
  });
}

let auth: ReturnType<typeof createAuth> | null = null;

/** The Better Auth instance of this isolate (created on first use, when `env` is available). */
export function getAuth(): ReturnType<typeof createAuth> {
  auth ??= createAuth();
  return auth;
}

/** Tests only: forget the instance so the next call reads `env` and the database again. */
export function resetAuth(): void {
  auth = null;
}
