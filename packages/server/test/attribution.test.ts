import {
  clearTouchCookies,
  declinedByHeaders,
  goLink,
  goTarget,
  parseTouch,
  readFirstTouch,
  readTouches,
  serializeTouch,
  touchCookies,
  touchesFromMetadata,
  touchFrom,
  touchMetadata,
  touchProps,
} from "@khanhduy-portfolio/util/attribution";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { adServicesTouch, touchesOf } from "~/lib/attribution.ts";
import { cashbook } from "~/lib/cashbook.ts";
import { getDb } from "~/lib/get-db.ts";
import { attribution } from "~/lib/schema.ts";
import { outbox } from "~/lib/send-email.ts";
import worker from "~/lib/worker.ts";
import { fakeIngest } from "./support/fake-ingest.ts";
import { testEnv } from "./support/setup.ts";

const checkouts: { metadata?: Record<string, unknown> }[] = [];
vi.mock("~/lib/polar.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/polar.ts")>()),
  // The provider's checkout API (sandbox outside production) is the only call faked here.
  polar: () => ({
    checkouts: {
      create: async (input: { metadata?: Record<string, unknown> }) => {
        checkouts.push(input);
        return { id: `chk_${checkouts.length}`, url: `https://sandbox.polar.test/c/chk_${checkouts.length}` };
      },
    },
  }),
}));

const own = "demo.example";
const NOW = Date.UTC(2026, 11, 1);

// Revenue attribution (tracking.md rule 11) and an open-redirect guard on the public `/go` route.
test("a touch: UTM, ref, click id or outside referrer becomes short codes that survive the cookie", () => {
  const utm = touchFrom(
    "https://demo.example/pricing?utm_source=YouTube&utm_medium=social&utm_campaign=Launch%20Week&utm_content=post-42&kgo=1",
    "https://www.youtube.com/watch?v=secret",
    own,
    NOW,
  );
  expect(utm).toEqual({
    channel: "youtube",
    medium: "social",
    campaign: "launch-week",
    content: "post-42",
    referrer: "youtube.com/watch",
    landing: "/pricing",
    go: "1",
    at: NOW / 1000,
  });
  expect(touchFrom("https://demo.example/?ref=Partner7", "", own, NOW)).toMatchObject({
    channel: "partner7",
    ref: "partner7",
  });
  expect(touchFrom("https://demo.example/?gclid=Cj0K.abc_9", "", own, NOW)).toMatchObject({
    channel: "google-ads",
    click: "gclid",
    clickId: "Cj0K.abc_9",
  });
  expect(touchFrom("https://demo.example/", "https://www.google.com/", own, NOW)).toMatchObject({
    channel: "google.com",
    campaign: "referral",
    referrer: "google.com",
  });
  expect(touchFrom("https://demo.example/", "https://app.demo.example/x", own)).toBeNull();
  expect(touchFrom("https://demo.example/", "", own)).toBeNull();

  const first = utm ?? {};
  const last = touchFrom("https://demo.example/?fbclid=AbC", "", own, NOW + 5000) ?? {};
  const cookie = `other=1; first_touch=${serializeTouch(first)}; last_touch=${serializeTouch(last)}; theme=dark`;
  expect(readTouches(cookie)).toEqual({ first, last });
  // Events never carry the click id value; checkout metadata does, and comes back whole.
  const props = touchProps({ first, last });
  expect(props).toMatchObject({
    first_touch_channel: "youtube",
    first_touch_content: "post-42",
    last_touch_click: "fbclid",
  });
  expect(JSON.stringify(props)).not.toContain("AbC");
  expect(touchesFromMetadata(touchMetadata({ first, last }))).toEqual({ first, last });
  // The first version's cookie (`channel|campaign`) still reads; a first touch alone is also the last.
  expect(readFirstTouch("first_touch=youtube%7Claunch")).toEqual({
    first_touch_channel: "youtube",
    first_touch_campaign: "launch",
    last_touch_channel: "youtube",
    last_touch_campaign: "launch",
  });
  expect(parseTouch("%E0%A4%A")).toBeUndefined();
  expect(readTouches(null)).toEqual({});
});

test("/go keeps the visitor on this site and tags the landing page with the post id", () => {
  expect(goTarget("reddit", "launch", "post-1", "?utm_medium=social")).toBe(
    "/?utm_source=reddit&utm_medium=social&utm_campaign=launch&utm_content=post-1&kgo=1",
  );
  expect(goTarget("x", "bio", undefined, "?to=/pricing")).toBe("/pricing?utm_source=x&utm_campaign=bio&kgo=1");
  for (const to of ["//evil.example/a", "https://evil.example", "/\\evil.example"])
    expect(goTarget("x", undefined, undefined, `?to=${encodeURIComponent(to)}`)).toBe("/?utm_source=x&kgo=1");
});

test("posting tools tag a post's link: /go/<channel>/<campaign>/<post id>, safe codes, own-site target only", () => {
  expect(goLink("demo.example", { channel: "Reddit", campaign: "Launch Week", postId: "1209-3" })).toBe(
    "https://demo.example/go/reddit/launch-week/1209-3",
  );
  expect(goLink("https://www.demo.example/", { channel: "x", postId: "abc", to: "/pricing", medium: "social" })).toBe(
    "https://www.demo.example/go/x/post/abc?to=%2Fpricing&utm_medium=social",
  );
  expect(goLink("demo.example", { channel: "youtube", campaign: "bio", to: "//evil.example" })).toBe(
    "https://demo.example/go/youtube/bio",
  );
  expect(() => goLink("demo.example", { channel: "!!" })).toThrow();
  // the link lands where goTarget sends it, with the post id as utm_content
  expect(goTarget("reddit", "launch-week", "1209-3", "")).toContain("utm_content=1209-3");
});

test("touch cookies set by the site's own server (Safari keeps them 90 days): HttpOnly, first touch wins", () => {
  const base = { host: "www.demo.example", ownDomain: own, secure: true, now: NOW };
  const first = touchCookies({
    ...base,
    url: "https://www.demo.example/?utm_source=reddit&utm_campaign=launch",
    referrer: "",
    cookieHeader: null,
  });
  expect(first).toHaveLength(2);
  for (const c of first) {
    expect(c).toContain("HttpOnly");
    expect(c).toContain("Max-Age=7776000");
    expect(c).toContain("Domain=demo.example");
    expect(c).toContain("Secure");
  }
  expect(first[0]).toMatch(/^first_touch=/);
  // a later tagged visit with a first touch already set: only the last touch changes
  const cookie = first.map((c) => c.split(";")[0]).join("; ");
  const later = touchCookies({
    ...base,
    url: "https://www.demo.example/?utm_source=x",
    referrer: "",
    cookieHeader: cookie,
  });
  expect(later).toHaveLength(1);
  expect(later[0]).toMatch(/^last_touch=/);
  const both = readTouches(`${first[0]!.split(";")[0]}; ${later[0]!.split(";")[0]}`);
  expect(both.first?.channel).toBe("reddit");
  expect(both.last?.channel).toBe("x");
  // a direct visit, a URL of another host, a preview host (no Domain attribute)
  expect(touchCookies({ ...base, url: "https://www.demo.example/", referrer: "", cookieHeader: null })).toEqual([]);
  expect(
    touchCookies({ ...base, url: "https://evil.example/?utm_source=x", referrer: "", cookieHeader: null }),
  ).toEqual([]);
  const preview = touchCookies({
    ...base,
    host: "demo.workers.dev",
    url: "https://demo.workers.dev/?utm_source=x",
    referrer: "",
    cookieHeader: null,
  });
  expect(preview[0]).not.toContain("Domain=");
  // opt-out deletes both; DNT / GPC headers decline
  expect(
    clearTouchCookies("www.demo.example", own, true).every((c) => c.includes("Max-Age=0") && c.includes("HttpOnly")),
  ).toBe(true);
  expect(declinedByHeaders(new Headers({ "sec-gpc": "1" }))).toBe(true);
  expect(declinedByHeaders(new Headers({ dnt: "1" }))).toBe(true);
  expect(declinedByHeaders(new Headers())).toBe(false);
});

/** Calls the whole Worker (telemetry wrapper included), waiting for its background sends. */
function workerCall() {
  return async (url: string, init?: RequestInit) => {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} };
    const response = await worker.fetch(new Request(url, init), env as unknown as Env, ctx);
    await Promise.all(pending);
    return response;
  };
}

/** Standard Webhooks signing (what the provider sends). */
async function sign(signingValue: string, id: string, timestamp: string, body: string) {
  const keyBytes = Uint8Array.from(atob(signingValue.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(signature)))}`;
}

test("flow: tagged visit -> sign-up -> checkout -> signed order.paid: the user, the order and every event carry both touches", async () => {
  const ingest = await fakeIngest();
  const signingValue = `whsec_${btoa("fixture-webhook-value")}`;
  Object.assign(env, {
    APP_ENV: "production",
    WATCH_KEY: "pk_fixture",
    WATCH_HOST: ingest.host,
    POLAR_WEBHOOK_SECRET: signingValue,
  });
  vi.spyOn(cashbook(), "recordRevenue").mockResolvedValue(undefined as never);
  const call = workerCall();
  const api = testEnv.API_URL;
  const origin = testEnv.WEBSITE_URL;
  const visit = Math.floor(Date.now() / 1000) - 3600;
  const first = {
    channel: "reddit",
    medium: "social",
    campaign: "launch",
    content: "post-9",
    landing: "/",
    go: "1",
    at: visit,
  };
  const last = { channel: "google-ads", click: "gclid", clickId: "gcl-1", landing: "/pricing", at: visit + 60 };
  const touchCookie = `first_touch=${serializeTouch(first)}; last_touch=${serializeTouch(last)}`;

  await call(`${api}/api/auth/sign-in/magic-link`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, cookie: touchCookie },
    body: JSON.stringify({ email: "lin@example.com", callbackURL: `${origin}/account` }),
  });
  const link = outbox.at(-1)?.text.match(/https:\/\/\S+\/api\/auth\/magic-link\/verify\S+/)?.[0];
  const verified = await call(String(link), { redirect: "manual", headers: { cookie: touchCookie } });
  const session = verified.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const cookie = `${session}; ${touchCookie}`;
  const me = (await (await call(`${api}/api/session`, { headers: { cookie } })).json()) as { user: { id: string } };
  const userId = me.user.id;
  expect(await touchesOf(`user:${userId}`)).toEqual({ first, last, origin: "cookie" });

  // Checkout from the app host without the cookies (another browser): the stored sign-up touches ride along.
  const checkout = await call(`${api}/api/billing/checkout`, {
    method: "POST",
    headers: { cookie: session, "content-type": "application/json" },
    body: JSON.stringify({ plan: "pro" }),
  });
  expect(checkout.status).toBe(200);
  const metadata = checkouts.at(-1)?.metadata ?? {};
  expect(metadata).toMatchObject({
    plan: "pro",
    first_touch_channel: "reddit",
    first_touch_content: "post-9",
    last_touch_channel: "google-ads",
    last_touch_click_id: "gcl-1",
  });

  const order = {
    id: "ord_attr",
    total_amount: 900,
    currency: "usd",
    created_at: new Date().toISOString(),
    product_id: "prod_pro_fixture",
    checkout_id: "chk_1",
    customer: { external_id: userId },
    metadata,
  };
  const raw = JSON.stringify({ type: "order.paid", timestamp: new Date().toISOString(), data: order });
  const ts = String(Math.floor(Date.now() / 1000));
  const paid = await call(`${api}/api/webhooks/polar`, {
    method: "POST",
    headers: {
      "webhook-id": "msg_a",
      "webhook-timestamp": ts,
      "webhook-signature": await sign(signingValue, "msg_a", ts, raw),
    },
    body: raw,
  });
  expect(await paid.json()).toEqual({ ok: true, result: "stored" });
  expect(await touchesOf("order:ord_attr")).toEqual({ first, last, origin: "metadata" });

  await ingest.close();
  const event = (name: string) => ingest.items.find((it) => it.type === "event" && it.name === name);
  expect(event("signed_up")?.props).toMatchObject({ first_touch_channel: "reddit", last_touch_channel: "google-ads" });
  expect(event("checkout_started")?.props).toMatchObject({ first_touch_campaign: "launch", last_touch_click: "gclid" });
  const purchase = event("purchase_completed");
  expect(purchase).toMatchObject({ distinct_id: userId });
  expect(purchase?.props).toMatchObject({
    order_id: "ord_attr",
    first_touch_channel: "reddit",
    first_touch_content: "post-9",
    first_touch_go: "1",
    last_touch_channel: "google-ads",
  });
  const props = purchase?.props as Record<string, number>;
  expect(props.time_to_buy_s).toBeGreaterThanOrEqual(3600);
  expect(props.signup_to_buy_s).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(ingest.items)).not.toContain("gcl-1");
});

test("app installs claim the website's touches: hand-off id, Play referrer, same network, Search Ads token", async () => {
  const call = workerCall();
  const api = testEnv.API_URL;
  const touch = { channel: "youtube", campaign: "demo", content: "vid-3", at: 1_700_000_000 };
  const net = { "cf-connecting-ip": "203.0.113.7" };
  const handoff = async () =>
    (await (
      await call(`${api}/api/attribution/handoff`, {
        method: "POST",
        headers: { ...net, cookie: `first_touch=${serializeTouch(touch)}` },
      })
    ).json()) as { id: string | null };
  const claim = async (body: object, headers: Record<string, string> = {}) =>
    (await call(`${api}/api/attribution/claim`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    })) as Response;

  expect(await (await call(`${api}/api/attribution/handoff`, { method: "POST" })).json()).toEqual({ id: null });
  const { id } = await handoff();
  expect(id).toMatch(/^[a-z2-9]{10}$/);

  const byId = await (await claim({ install_id: "inst-0001", platform: "macos", handoff: id })).json();
  expect(byId).toMatchObject({ match: "handoff", first_touch_channel: "youtube", first_touch_content: "vid-3" });
  // A second claim returns the stored answer.
  expect(await (await claim({ install_id: "inst-0001", platform: "macos" })).json()).toMatchObject({
    match: "handoff",
  });

  const play = await (
    await claim({ install_id: "inst-0002", platform: "android", install_referrer: `utm_source=reddit&h=${id}` })
  ).json();
  expect(play).toMatchObject({ match: "handoff", first_touch_channel: "youtube" });
  const tagged = await (
    await claim({
      install_id: "inst-0003",
      platform: "android",
      install_referrer: "utm_source=x&utm_campaign=bio&utm_medium=social",
    })
  ).json();
  expect(tagged).toMatchObject({ match: "install_referrer", first_touch_channel: "x", first_touch_campaign: "bio" });
  const organic = await (
    await claim({
      install_id: "inst-0004",
      platform: "android",
      install_referrer: "utm_source=google-play&utm_medium=organic",
    })
  ).json();
  expect(organic).toEqual({ match: null });

  // Desktop download: the file carries no id; the first launch from the same network within a day matches.
  expect(await (await claim({ install_id: "inst-0005", platform: "macos" }, net)).json()).toMatchObject({
    match: "network",
  });
  expect(
    await (await claim({ install_id: "inst-0006", platform: "macos" }, { "cf-connecting-ip": "198.51.100.1" })).json(),
  ).toEqual({
    match: null,
  });
  const rows = await getDb()
    .select()
    .from(attribution)
    .where(eq(attribution.subject, `handoff:${id}`));
  expect(rows[0]?.net).not.toContain("203.0.113.7");

  expect((await claim({ install_id: "bad id!" })).status).toBe(400);

  const apple = vi.fn(async () => Response.json({ attribution: true, campaignId: 1234, adGroupId: 55, keywordId: 7 }));
  expect(await adServicesTouch("token", apple as unknown as typeof fetch)).toMatchObject({
    channel: "apple-search-ads",
    medium: "paid",
    campaign: "1234",
    content: "55",
    term: "7",
  });
  const none = vi.fn(async () => Response.json({ attribution: false }));
  expect(await adServicesTouch("token", none as unknown as typeof fetch)).toBeUndefined();
  const down = vi.fn(async () => new Response("", { status: 500 }));
  expect(await adServicesTouch("token", down as unknown as typeof fetch)).toBeUndefined();
});
