/**
 * Attribution on the server (tracking.md rule 11): stores where a user, an order and an app install came from, and
 * hands the website's touches over to a native app.
 *
 * - Sign-up (`create-auth.ts`): the touch cookies, else the app install's touches (`x-install-id` header), become
 *   `user:<id>`.
 * - Checkout (`create-app.ts`): the cookies, else the user's stored touches, ride in the order metadata.
 * - `order.paid` (`polar-webhook.ts`): the metadata, else the user's touches, become `order:<id>`; the
 *   `purchase_completed` event carries them with time to buy.
 * - Sign-in that leaves the site (`authWithTouch` around Better Auth): the touch rides in the `callbackURL` (`kt`,
 *   Better Auth keeps it inside its own OAuth state), so a mail link opened in another browser or an OAuth return
 *   with no cookies still knows the source; the return restores the missing cookies and drops `kt`.
 * - Hand-off (`POST /api/attribution/handoff`): the website stores its touches under a short id it puts on a
 *   download or store link. An app's first launch (`POST /api/attribution/claim`) claims them by that id, by the Play
 *   install referrer, by an Apple Search Ads token, or by the same network within a day (desktop downloads, where
 *   the file cannot carry the id), and stores `install:<id>`.
 *
 * No personal data: the network is kept only as a keyed hash, and only on a hand-off row that expires.
 */
import {
  declinedByHeaders,
  noTouch,
  readTouches,
  restoreTouchCookies,
  TOUCH_PARAM,
  type Touch,
  type Touches,
  touchCode,
  touchesFromMetadata,
  touchesFromUrl,
  touchFrom,
  touchProps,
  withoutTouchParam,
  withTouchParam,
} from "@khanhduy-portfolio/util/attribution";
import { env } from "cloudflare:workers";
import { and, desc, eq, gt } from "drizzle-orm";
import { getDb } from "./get-db.ts";
import { attribution, user } from "./schema.ts";

export type Origin =
  | "cookie"
  | "metadata"
  | "user"
  | "install"
  | "handoff"
  | "install_referrer"
  | "adservices"
  | "network";

const HANDOFF_DAYS = 30;
const NETWORK_MATCH_MS = 24 * 3600_000;
const ID_CHARS = "abcdefghijkmnpqrstuvwxyz23456789";
/** Install ids, hand-off ids and watch distinct ids from a client: never trusted for anything but this lookup. */
export const clientId = (value: unknown, min = 6): string | undefined =>
  typeof value === "string" && new RegExp(`^[A-Za-z0-9._:-]{${min},100}$`).test(value) ? value : undefined;

const parse = (json: string | null): Touch | undefined => {
  if (!json) return undefined;
  try {
    return JSON.parse(json) as Touch;
  } catch {
    return undefined;
  }
};

/** The stored touches of a subject (`user:<id>`, `order:<id>`, `install:<id>`, `handoff:<id>`). */
export async function touchesOf(subject: string): Promise<Touches & { origin?: Origin }> {
  const rows = await getDb().select().from(attribution).where(eq(attribution.subject, subject)).limit(1);
  const row = rows[0];
  if (!row || (row.expiresAt && row.expiresAt.getTime() < Date.now())) return {};
  const first = parse(row.first);
  const last = parse(row.last) ?? first;
  return { ...(first ? { first } : {}), ...(last ? { last } : {}), origin: row.origin as Origin };
}

/** Stores the touches of a subject once (the first write wins; a retry is a no-op). Nothing to store: no row. */
export async function saveTouches(
  subject: string,
  touches: Touches,
  origin: Origin,
  extra: { net?: string; expiresAt?: Date } = {},
): Promise<void> {
  if (noTouch(touches)) return;
  await getDb()
    .insert(attribution)
    .values({
      subject,
      first: touches.first ? JSON.stringify(touches.first) : null,
      last: touches.last ? JSON.stringify(touches.last) : null,
      origin,
      net: extra.net ?? null,
      expiresAt: extra.expiresAt ?? null,
    })
    .onConflictDoNothing();
}

/** Seconds from the first touch and from sign-up to the purchase (absent when unknown). */
export async function timeToBuy(
  touches: Touches,
  userId: string | null | undefined,
  paidAt: Date,
): Promise<{ time_to_buy_s?: number; signup_to_buy_s?: number }> {
  const out: { time_to_buy_s?: number; signup_to_buy_s?: number } = {};
  const paid = Math.floor(paidAt.getTime() / 1000);
  if (touches.first?.at && paid >= touches.first.at) out.time_to_buy_s = paid - touches.first.at;
  if (userId) {
    const rows = await getDb().select({ createdAt: user.createdAt }).from(user).where(eq(user.id, userId)).limit(1);
    const created = rows[0]?.createdAt;
    if (created) out.signup_to_buy_s = Math.max(0, paid - Math.floor(created.getTime() / 1000));
  }
  return out;
}

/** Touches of a paid order: its checkout metadata, else what the user's sign-up stored. */
export async function orderTouches(
  metadata: Record<string, unknown> | null | undefined,
  userId: string | null | undefined,
): Promise<{ touches: Touches; origin: Origin }> {
  const fromMeta = touchesFromMetadata(metadata);
  if (!noTouch(fromMeta)) return { touches: fromMeta, origin: "metadata" };
  if (userId) {
    const { origin: _origin, ...stored } = await touchesOf(`user:${userId}`);
    if (!noTouch(stored)) return { touches: stored, origin: "user" };
  }
  return { touches: {}, origin: "metadata" };
}

/** Keyed hash of the caller's network (`cf-connecting-ip`), so a raw address is never stored. */
async function networkOf(request: Request): Promise<string | undefined> {
  const ip = request.headers.get("cf-connecting-ip");
  const secret = env.BETTER_AUTH_SECRET;
  if (!ip || !secret) return undefined;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`attribution-net:${ip}`));
  return btoa(String.fromCharCode(...new Uint8Array(mac).slice(0, 16)));
}

const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => ID_CHARS[b % ID_CHARS.length]).join("");

/**
 * `POST /api/attribution/handoff` from the website (credentials included): stores the visitor's touches under a
 * short id for 30 days. The website appends it to download links (`?h=<id>`) and Play links (`referrer=...h%3D<id>`).
 * No touch: `{ id: null }`.
 */
export async function createHandoff(request: Request, touches: Touches): Promise<{ id: string | null }> {
  if (noTouch(touches)) return { id: null };
  const id = newId();
  const net = await networkOf(request);
  await saveTouches(`handoff:${id}`, touches, "cookie", {
    net,
    expiresAt: new Date(Date.now() + HANDOFF_DAYS * 86_400_000),
  });
  return { id };
}

/** Resolves an Apple Search Ads token (AdServices) to a touch; any failure is no touch. */
export async function adServicesTouch(token: string, fetcher: typeof fetch = fetch): Promise<Touch | undefined> {
  try {
    const response = await fetcher("https://api-adservices.apple.com/api/v1/", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: token,
    });
    if (!response.ok) return undefined;
    const data = (await response.json()) as Record<string, unknown>;
    if (data.attribution !== true) return undefined;
    const code = (v: unknown) => (v === undefined || v === null ? undefined : touchCode(String(v)) || undefined);
    const touch: Touch = { channel: "apple-search-ads", medium: "paid", at: Math.floor(Date.now() / 1000) };
    const set = (key: "campaign" | "content" | "term", v: unknown) => {
      const c = code(v);
      if (c) touch[key] = c;
    };
    set("campaign", data.campaignId);
    set("content", data.adGroupId);
    set("term", data.keywordId);
    return touch;
  } catch {
    return undefined;
  }
}

export type ClaimInput = {
  install_id?: unknown;
  platform?: unknown;
  handoff?: unknown;
  install_referrer?: unknown;
  adservices_token?: unknown;
};

/**
 * `POST /api/attribution/claim` from an app's first launch: finds where the install came from and stores it as
 * `install:<id>` (a second claim returns the stored one). Order: hand-off id (given, or `h` inside the Play install
 * referrer), the install referrer's own UTM tags, the Apple Search Ads token, then a hand-off made from the same
 * network within a day.
 */
export async function claimInstall(
  request: Request,
  input: ClaimInput,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: true; origin: Origin | null; touches: Touches } | { ok: false }> {
  const installId = clientId(input.install_id, 8);
  if (!installId) return { ok: false };
  const subject = `install:${installId}`;
  const known = await touchesOf(subject);
  if (known.origin) {
    const { origin, ...touches } = known;
    return { ok: true, origin, touches };
  }
  const referrer = typeof input.install_referrer === "string" ? input.install_referrer.slice(0, 1024) : "";
  const refParams = new URLSearchParams(referrer);
  const handoff = clientId(input.handoff) ?? clientId(refParams.get("h") ?? undefined);
  let found: { touches: Touches; origin: Origin } | undefined;
  if (handoff) {
    const { origin: _o, ...t } = await touchesOf(`handoff:${handoff}`);
    if (!noTouch(t)) found = { touches: t, origin: "handoff" };
  }
  if (!found && referrer) {
    const touch = touchFrom(`https://store.invalid/?${refParams.toString()}`, "", "store.invalid");
    if (touch && touch.channel !== "google-play" && !refParams.get("utm_medium")?.includes("organic"))
      found = {
        touches: { first: { ...touch, landing: undefined }, last: { ...touch, landing: undefined } },
        origin: "install_referrer",
      };
  }
  if (!found && typeof input.adservices_token === "string" && input.adservices_token.length < 4096) {
    const touch = await adServicesTouch(input.adservices_token, fetcher);
    if (touch) found = { touches: { first: touch, last: touch }, origin: "adservices" };
  }
  if (!found) {
    const net = await networkOf(request);
    if (net) {
      const rows = await getDb()
        .select()
        .from(attribution)
        .where(and(eq(attribution.net, net), gt(attribution.createdAt, new Date(Date.now() - NETWORK_MATCH_MS))))
        .orderBy(desc(attribution.createdAt))
        .limit(1);
      const row = rows[0];
      const first = parse(row?.first ?? null);
      const last = parse(row?.last ?? null) ?? first;
      if (first || last)
        found = { touches: { ...(first ? { first } : {}), ...(last ? { last } : {}) }, origin: "network" };
    }
  }
  if (!found) return { ok: true, origin: null, touches: {} };
  await saveTouches(subject, found.touches, found.origin);
  return { ok: true, ...found };
}

/** Event properties of an install claim (`install_attributed`), with how it was matched. */
export const claimProps = (platform: unknown, origin: Origin | null, touches: Touches) => ({
  platform: typeof platform === "string" ? touchCode(platform) || "unknown" : "unknown",
  match: origin ?? "none",
  ...touchProps(touches),
});

/** Better Auth requests that send the visitor off the site (mail link, OAuth provider) with a `callbackURL`. */
const AUTH_OUT = /\/sign-in\/(magic-link|social|oauth2)$/;
/** Better Auth requests where the visitor comes back and is redirected on to the `callbackURL`. */
const AUTH_BACK = /\/(magic-link\/verify|callback\/[^/]+|oauth2\/callback\/[^/]+)$/;

/**
 * Better Auth with the touch carried through the redirect (tracking.md rule 11). Going out, the touch cookies are
 * added to the JSON body's `callbackURL` as `kt` (`withTouchParam`); Better Auth keeps that URL in the magic link and
 * inside its own OAuth state, so its CSRF and state checks are untouched. Coming back, the sign-up hook reads the
 * carried touch (`carriedTouches`), the missing touch cookies are restored on the product domain and `kt` is dropped
 * from the redirect. Attribution only: nothing here decides who is signed in.
 */
export async function authWithTouch(request: Request, handler: (r: Request) => Promise<Response>): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "POST" && AUTH_OUT.test(url.pathname)) return handler(await carryOut(request));
  const response = await handler(request);
  const location = response.headers.get("location");
  if (!AUTH_BACK.test(url.pathname) || !location?.includes(`${TOUCH_PARAM}=`)) return response;
  const out = new Response(response.body, response);
  out.headers.set("location", withoutTouchParam(location));
  const cookies = restoreTouchCookies(request.headers.get("cookie"), touchesFromUrl(location), {
    host: url.host,
    ownDomain: env.COOKIE_DOMAIN || url.hostname,
    secure: url.protocol === "https:",
    allowed: !declinedByHeaders(request.headers),
  });
  for (const c of cookies) out.headers.append("set-cookie", c);
  return out;
}

/** The sign-in request with the cookies' touches in its `callbackURL`; unchanged when there is nothing to carry. */
async function carryOut(request: Request): Promise<Request> {
  const touches = readTouches(request.headers.get("cookie"));
  if (noTouch(touches) || !(request.headers.get("content-type") ?? "").includes("application/json")) return request;
  const body = (await request
    .clone()
    .json()
    .catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.callbackURL !== "string") return request;
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, {
    method: request.method,
    headers,
    body: JSON.stringify({ ...body, callbackURL: withTouchParam(body.callbackURL, touches) }),
  });
}

/**
 * The touches a sign-in carried back (`authWithTouch`): the magic link's `callbackURL` query, else the OAuth state's
 * `callbackURL` (Better Auth's `getOAuthState`). `{}` outside a sign-in return.
 */
export async function carriedTouches(
  ctx: { query?: unknown } | null | undefined,
  oauthState: () => Promise<{ callbackURL?: unknown } | null | undefined>,
): Promise<Touches> {
  const query = ctx?.query as { callbackURL?: unknown } | undefined;
  if (typeof query?.callbackURL === "string") return touchesFromUrl(query.callbackURL);
  const state = await oauthState().catch(() => null);
  return typeof state?.callbackURL === "string" ? touchesFromUrl(state.callbackURL) : {};
}

/** `method` of `signed_up` / `signed_in`: the OAuth provider id on an OAuth return, else `email` (magic link). */
export function authMethod(ctx: { path?: unknown; params?: unknown } | null | undefined): string {
  const path = typeof ctx?.path === "string" ? ctx.path : "";
  if (!path.includes("/callback")) return "email";
  const params = (ctx?.params ?? {}) as { id?: unknown; providerId?: unknown };
  const id = params.id ?? params.providerId;
  return (typeof id === "string" && touchCode(id)) || "oauth";
}
