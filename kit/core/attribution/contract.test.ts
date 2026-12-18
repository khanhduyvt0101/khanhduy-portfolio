// Contract of the attribution module (tracking.md rule 11): every product imports this one copy, so these names,
// cookie format and metadata keys are what the Hub, the sales ledger and the apps read.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import {
  attributionResponse,
  clearTouchCookies,
  contentCode,
  GO_CHANNELS,
  goCode,
  goLink,
  goTarget,
  isReturnReferrer,
  type LinkClick,
  parseTouch,
  RETURN_HOSTS,
  readFirstTouch,
  readTouches,
  serializeTouch,
  TOUCH_FIELDS,
  touchCookies,
  touchesFromMetadata,
  touchFrom,
  touchMetadata,
  touchProps,
  touchResponse,
} from "./src/index.ts";
import { nodeAttribution } from "./src/node.ts";

const own = "demo.example";
const NOW = Date.UTC(2026, 11, 1);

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
  });
  expect(touchFrom("https://demo.example/", "https://app.demo.example/x", own)).toBeNull();
  expect(touchFrom("https://demo.example/", "", own)).toBeNull();

  const first = utm ?? {};
  const last = touchFrom("https://demo.example/?fbclid=AbC", "", own, NOW + 5000) ?? {};
  const cookie = `other=1; first_touch=${serializeTouch(first)}; last_touch=${serializeTouch(last)}; theme=dark`;
  expect(readTouches(cookie)).toEqual({ first, last });
  const props = touchProps({ first, last });
  expect(props).toMatchObject({
    first_touch_channel: "youtube",
    first_touch_content: "post-42",
    last_touch_click: "fbclid",
  });
  expect(JSON.stringify(props)).not.toContain("AbC"); // click id values never reach events
  expect(touchesFromMetadata(touchMetadata({ first, last }))).toEqual({ first, last });
  expect(readFirstTouch("first_touch=youtube%7Claunch")).toEqual({
    first_touch_channel: "youtube",
    first_touch_campaign: "launch",
    last_touch_channel: "youtube",
    last_touch_campaign: "launch",
  });
  expect(parseTouch("%E0%A4%A")).toBeUndefined();
  expect(readTouches(null)).toEqual({});
});

// Revenue attribution: a buyer coming back from a hosted checkout or a sign-in page was counted as a new channel
// and replaced the real last touch (and became the first touch of a direct visitor).
test("coming back from checkout, billing or sign-in is never a touch; own hosts are no referral", async () => {
  const returns = [
    "https://checkout.stripe.com/c/pay/cs_test_a1",
    "https://billing.stripe.com/p/session/x",
    "https://hooks.stripe.com/3d_secure_2/hosted",
    "https://buy.paddle.com/checkout",
    "https://sandbox-pay.paddle.io/",
    "https://acme.lemonsqueezy.com/checkout/buy/1",
    "https://pay.rev.cat/abc/user-1",
    "https://www.paypal.com/checkoutnow",
    "https://accounts.google.com/",
    "https://appleid.apple.com/auth/authorize",
  ];
  for (const ref of returns) {
    expect(isReturnReferrer(ref), ref).toBe(true);
    expect(touchFrom("https://demo.example/thanks?checkout_id=1", ref, own, NOW), ref).toBeNull();
    // even when the success URL kept the landing page's tags: paying is not a new acquisition
    expect(touchFrom("https://demo.example/?utm_source=youtube", ref, own, NOW), ref).toBeNull();
  }
  // look-alikes and real outside sites still count
  for (const ref of ["https://notpaddle.com/", "https://stripe.com/blog", "https://paddle.com.evil.example/"])
    expect(touchFrom("https://demo.example/", ref, own, NOW), ref).toMatchObject({ campaign: "referral" });
  expect(isReturnReferrer("")).toBe(false);
  expect(isReturnReferrer("not a url")).toBe(false);

  // configurable: replace or extend the list, and name the product's hosts outside its domain
  const opts = { returnHosts: [...RETURN_HOSTS, "pay.acme-billing.example"], ownHosts: ["acme-docs.example"] };
  expect(touchFrom("https://demo.example/", "https://pay.acme-billing.example/x", own, NOW, opts)).toBeNull();
  expect(touchFrom("https://demo.example/", "https://www.acme-docs.example/guide", own, NOW, opts)).toBeNull();
  expect(touchFrom("https://demo.example/?utm_source=x", "https://acme-docs.example/", own, NOW, opts)).toMatchObject({
    channel: "x",
  });
  expect(touchFrom("https://demo.example/", "https://paddle.com/", own, NOW, { returnHosts: [] })).toMatchObject({
    channel: "paddle.com",
  });
  // the growth funnel's copy of the list stays the same list
  // the runner's copy of the list (thin vendoring has no runner in the product: checked in the Kit only)
  const growth = new URL("../autopilot/src/growth.ts", import.meta.url).pathname;
  if (existsSync(growth)) {
    const { RETURN_REFERRER_HOSTS } = (await import(growth)) as { RETURN_REFERRER_HOSTS: readonly string[] };
    expect([...RETURN_REFERRER_HOSTS]).toEqual([...RETURN_HOSTS]);
  }
});

test("server: a checkout return sets no cookie, so the stored first and last touch stay", async () => {
  const stored = `first_touch=${serializeTouch({ channel: "reddit" })}; last_touch=${serializeTouch({ channel: "youtube" })}`;
  const base = { host: "www.demo.example", ownDomain: own, secure: true, now: NOW, cookieHeader: stored };
  const back = { ...base, url: "https://www.demo.example/thanks", referrer: "https://checkout.stripe.com/c/pay/x" };
  expect(touchCookies(back)).toEqual([]);
  expect(touchCookies({ ...back, returnHosts: [] }).map((c) => c.split("=")[0])).toEqual(["last_touch"]);
  const post = (referrer: string, o: Parameters<typeof touchResponse>[1] = { ownDomain: own, now: () => NOW }) =>
    touchResponse(
      new Request("https://www.demo.example/touch", {
        method: "POST",
        headers: { origin: "https://www.demo.example", cookie: stored },
        body: JSON.stringify({ url: "https://www.demo.example/thanks?utm_source=youtube", referrer }),
      }),
      o,
    );
  const r = await post("https://checkout.stripe.com/c/pay/cs_test_b2");
  expect(r?.status).toBe(204);
  expect(r?.headers.getSetCookie()).toEqual([]);
  const custom = await post("https://pay.acme-billing.example/", {
    ownDomain: own,
    returnHosts: ["acme-billing.example"],
  });
  expect(custom?.headers.getSetCookie()).toEqual([]);
  expect((await post("https://news.example/a"))?.headers.getSetCookie().map((c) => c.split("=")[0])).toEqual([
    "last_touch",
  ]);
});

test("content (post / video id) keeps its case through the cookie, metadata and links", () => {
  const t = touchFrom("https://demo.example/?utm_source=youtube&utm_content=dQw4w9WgXcQ", "", own, NOW);
  expect(t?.content).toBe("dQw4w9WgXcQ");
  expect(parseTouch(serializeTouch(t ?? {}))?.content).toBe("dQw4w9WgXcQ");
  expect(touchesFromMetadata(touchMetadata({ first: t ?? {} })).first?.content).toBe("dQw4w9WgXcQ");
  expect(goTarget("youtube", "launch", "dQw4w9WgXcQ", "")).toContain("utm_content=dQw4w9WgXcQ");
  expect(goLink("demo.example", { channel: "youtube", campaign: "launch", postId: "dQw4w9WgXcQ" })).toBe(
    "https://demo.example/go/youtube/launch/dQw4w9WgXcQ",
  );
  expect(contentCode("  a b/c?  ")).toBe("a-b-c");
});

test("/go keeps the visitor on this site; links are /go/<channel>/<campaign>/<post id>", () => {
  expect(goTarget("reddit", "launch", "post-1", "?utm_medium=social")).toBe(
    "/?utm_source=reddit&utm_medium=social&utm_campaign=launch&utm_content=post-1&kgo=1",
  );
  for (const to of ["//evil.example/a", "https://evil.example", "/\\evil.example"])
    expect(goTarget("x", undefined, undefined, `?to=${encodeURIComponent(to)}`)).toBe("/?utm_source=x&kgo=1");
  expect(goLink("demo.example", { channel: "Reddit", campaign: "Launch Week", postId: "1209-3" })).toBe(
    "https://demo.example/go/reddit/launch-week/1209-3",
  );
  expect(() => goLink("demo.example", { channel: "!!" })).toThrow();
});

test("server-set touch cookies: HttpOnly 90 days on the product domain, first touch wins, opt-out deletes", () => {
  const base = { host: "www.demo.example", ownDomain: own, secure: true, now: NOW };
  const set = touchCookies({
    ...base,
    url: "https://www.demo.example/?utm_source=reddit",
    referrer: "",
    cookieHeader: null,
  });
  expect(set).toHaveLength(2);
  for (const c of set) expect(c).toContain("HttpOnly; SameSite=Lax; Secure; Domain=demo.example");
  const again = touchCookies({
    ...base,
    url: "https://www.demo.example/?utm_source=x",
    referrer: "",
    cookieHeader: `first_touch=${serializeTouch({ channel: "reddit" })}`,
  });
  expect(again.map((c) => c.split("=")[0])).toEqual(["last_touch"]);
  expect(clearTouchCookies("www.demo.example", own, true).join(" ")).toContain("Max-Age=0");
});

test("the event property names are the contract the Hub and the ledger read", () => {
  expect([...TOUCH_FIELDS]).toEqual([
    "channel",
    "medium",
    "campaign",
    "content",
    "term",
    "ref",
    "referrer",
    "landing",
    "click",
    "go",
    "at",
  ]);
});

test("any channel is kept (no allow-list, never `other`), and a /go link is never a bare untagged page", () => {
  for (const ch of ["hn", "producthunt", "linkedin", "Threads", "my_newsletter.v2"])
    expect(goTarget(ch, "launch", undefined, "")).toContain(`utm_source=${ch.toLowerCase()}&`);
  expect(goTarget("!!", "launch", "p-1", "")).toBe("/?utm_source=go&utm_campaign=launch&utm_content=p-1&kgo=1");
  expect(goLink("demo.example", { channel: "LinkedIn" })).toBe("https://demo.example/go/linkedin");
});

const opts = { ownDomain: own, now: () => NOW };
const get = (path: string, headers: Record<string, string> = {}) =>
  attributionResponse(new Request(`https://www.demo.example${path}`, { headers }), opts);

test("server /go: 302 with UTM kept, HttpOnly touch cookies on the product domain, first touch wins", async () => {
  const r = await get("/go/qa-test/qa-wf/qa-1?to=/pricing");
  expect(r?.status).toBe(302);
  expect(r?.headers.get("location")).toBe("/pricing?utm_source=qa-test&utm_campaign=qa-wf&utm_content=qa-1&kgo=1");
  const set = r?.headers.getSetCookie() ?? [];
  expect(set.map((c) => c.split("=")[0])).toEqual(["first_touch", "last_touch"]);
  for (const c of set) expect(c).toContain("HttpOnly; SameSite=Lax; Secure; Domain=demo.example");
  const first = set[0]?.split(";")[0] ?? "";
  expect(readTouches(first).first).toMatchObject({ channel: "qa-test", campaign: "qa-wf", content: "qa-1", go: "1" });

  const again = await get("/go/reddit/launch", { cookie: first });
  expect(again?.headers.getSetCookie().map((c) => c.split("=")[0])).toEqual(["last_touch"]);
  expect(await get("/pricing")).toBeNull();
});

test("server /go: consent, DNT/GPC and crawlers get the redirect without cookies; landing hook; own names", async () => {
  for (const headers of [{ dnt: "1" }, { "sec-gpc": "1" }, { "user-agent": "Twitterbot/1.0" }]) {
    const r = await get("/go/x/launch", headers);
    expect(r?.status).toBe(302);
    expect(r?.headers.get("location")).toContain("utm_source=x");
    expect(r?.headers.getSetCookie()).toEqual([]);
  }
  const custom = await attributionResponse(new Request("https://demo.example/go/yt/clip/AbC"), {
    ownDomain: own,
    names: { first: "xx_ft", last: "xx_lt" },
    allowed: () => true,
    landing: ({ channel }) => (channel === "yt" ? "/video" : undefined),
  });
  expect(custom?.headers.get("location")).toBe("/video?utm_source=yt&utm_campaign=clip&utm_content=AbC&kgo=1");
  expect(custom?.headers.getSetCookie().map((c) => c.split("=")[0])).toEqual(["xx_ft", "xx_lt"]);
  const blocked = await attributionResponse(new Request("https://demo.example/go/yt"), {
    ownDomain: own,
    allowed: () => false,
  });
  expect(blocked?.headers.getSetCookie()).toEqual([]);
});

test("server /touch: POST sets HttpOnly cookies same-origin only, DELETE clears, other methods 405", async () => {
  const post = (headers: Record<string, string>, body: unknown) =>
    touchResponse(
      new Request("https://www.demo.example/touch", { method: "POST", headers, body: JSON.stringify(body) }),
      opts,
    );
  const ok = await post(
    { origin: "https://www.demo.example" },
    { url: "https://www.demo.example/?utm_source=qa-test", referrer: "" },
  );
  expect(ok?.status).toBe(204);
  expect(ok?.headers.getSetCookie()).toHaveLength(2);
  expect(
    (await post({ origin: "https://evil.example" }, { url: "https://www.demo.example/?utm_source=x" }))?.status,
  ).toBe(403);
  expect(
    (await post({ "sec-gpc": "1" }, { url: "https://www.demo.example/?utm_source=x" }))?.headers.getSetCookie(),
  ).toEqual([]);
  // a touch for another host is refused (cookies are only set for the page that asked)
  expect((await post({}, { url: "https://other.example/?utm_source=x" }))?.headers.getSetCookie()).toEqual([]);
  const del = await touchResponse(new Request("https://www.demo.example/touch", { method: "DELETE" }), opts);
  expect(del?.headers.getSetCookie().join(" ")).toContain("Max-Age=0");
  expect((await touchResponse(new Request("https://www.demo.example/touch"), opts))?.status).toBe(405);
  expect(await touchResponse(new Request("https://www.demo.example/other", { method: "POST" }), opts)).toBeNull();
});

test("node adapter: answers /go and /touch, passes everything else on", async () => {
  const mw = nodeAttribution({ ownDomain: own, trustProto: true, now: () => NOW });
  const server = createServer((req, res) => {
    void mw(req, res, () => {
      res.statusCode = 200;
      res.end("site");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  try {
    const base = `http://127.0.0.1:${port}`;
    const headers = { host: "www.demo.example", "x-forwarded-proto": "https" };
    const go = await fetch(`${base}/go/qa-test/qa-wf/qa-1`, { redirect: "manual", headers });
    expect(go.status).toBe(302);
    expect(go.headers.get("location")).toContain("utm_content=qa-1");
    expect(go.headers.getSetCookie()).toHaveLength(2);
    expect(go.headers.getSetCookie()[0]).toContain("; Secure; Domain=demo.example");
    const touch = await fetch(`${base}/touch`, {
      method: "POST",
      headers: { ...headers, origin: "https://www.demo.example" },
      body: JSON.stringify({ url: "https://www.demo.example/?utm_source=qa-test", referrer: "" }),
    });
    expect(touch.status).toBe(204);
    expect(touch.headers.getSetCookie()).toHaveLength(2);
    expect(await (await fetch(`${base}/about`, { headers })).text()).toBe("site");
  } finally {
    server.close();
  }
});

test("short codes: /go/<code> lands home tagged with the code, channel links keep working", async () => {
  const r = await get("/go/spark");
  expect(r?.status).toBe(302);
  expect(r?.headers.get("location")).toBe(
    "/?utm_source=video&utm_medium=social&utm_campaign=code&utm_content=spark&ref=spark&kgo=1",
  );
  expect(readTouches(r?.headers.getSetCookie()[0]?.split(";")[0]).first).toMatchObject({
    channel: "video",
    content: "spark",
    ref: "spark",
    go: "1",
  });
  // known channels and aliases stay channels; so do values that are not a code (digits, dashes, too short/long)
  for (const ch of ["yt", "fb", "ig", "tt", "x", "youtube", "linkedin", "qa-test", "ab", "a1b2c", "abcdefghijklmnopq"])
    expect((await get(`/go/${ch}`))?.headers.get("location")).toBe(`/?utm_source=${ch}&kgo=1`);
  expect((await get("/go/spark/launch/p-1"))?.headers.get("location")).toBe(
    "/?utm_source=spark&utm_campaign=launch&utm_content=p-1&kgo=1",
  );
  // a trailing slash reads the segment as a channel; goLink adds it to a lone channel that looks like a code
  expect((await get("/go/spark/"))?.headers.get("location")).toBe("/?utm_source=spark&kgo=1");
  expect(goLink("demo.example", { channel: "Mychannel" })).toBe("https://demo.example/go/mychannel/");
  expect(goLink("demo.example", { channel: "yt" })).toBe("https://demo.example/go/yt");
  expect(goCode("SPARK")).toBe("spark");
  expect(goCode("yt")).toBeUndefined();
  expect(GO_CHANNELS).toContain("tt");
});

test("short codes: campaign/source/medium, pattern and extra channels are options; codes: false turns them off", async () => {
  const go = (path: string, extra: object) =>
    attributionResponse(new Request(`https://www.demo.example${path}`), { ...opts, ...extra });
  expect((await go("/go/spark?to=/pricing", { codes: { campaign: "Factory" } }))?.headers.get("location")).toBe(
    "/pricing?utm_source=video&utm_medium=social&utm_campaign=factory&utm_content=spark&ref=spark&kgo=1",
  );
  expect(
    (await go("/go/k7", { codes: { pattern: /^[a-z0-9]{2,8}$/, source: "shorts", medium: "video" } }))?.headers.get(
      "location",
    ),
  ).toBe("/?utm_source=shorts&utm_medium=video&utm_campaign=code&utm_content=k7&ref=k7&kgo=1");
  expect((await go("/go/podcastx", { codes: { channels: ["podcastx"] } }))?.headers.get("location")).toBe(
    "/?utm_source=podcastx&kgo=1",
  );
  expect((await go("/go/spark", { codes: false }))?.headers.get("location")).toBe("/?utm_source=spark&kgo=1");
  const landed = await go("/go/spark", { landing: ({ code }: { code?: string }) => (code ? `/c/${code}` : undefined) });
  expect(landed?.headers.get("location")).toStartWith("/c/spark?utm_source=video&");
});

test("link_clicked: onClick gets code, utm tags and path; never for crawlers or declined; errors never break /go", async () => {
  const clicks: LinkClick[] = [];
  const go = (path: string, headers: Record<string, string> = {}, onClick = (c: LinkClick) => void clicks.push(c)) =>
    attributionResponse(new Request(`https://www.demo.example${path}`, { headers }), { ...opts, onClick });
  await go("/go/spark");
  await go("/go/reddit/launch/p-1?utm_medium=social");
  await go("/go/spark", { "user-agent": "facebookexternalhit/1.1" });
  await go("/go/spark", { dnt: "1" });
  expect(clicks).toEqual([
    {
      code: "spark",
      utm_source: "video",
      utm_medium: "social",
      utm_campaign: "code",
      utm_content: "spark",
      path: "/go/spark",
    },
    {
      utm_source: "reddit",
      utm_medium: "social",
      utm_campaign: "launch",
      utm_content: "p-1",
      path: "/go/reddit/launch/p-1",
    },
  ]);
  const thrown = await go("/go/spark", {}, () => {
    throw new Error("telemetry down");
  });
  expect(thrown?.status).toBe(302);
  const rejected = await go("/go/spark", {}, () => Promise.reject(new Error("telemetry down")));
  expect(rejected?.status).toBe(302);
});
