// Contract of carrying the touch through redirects that leave the site (OAuth state, magic link, checkout, deep link):
// the wire format (base64url, `~kt.` separator, `kt` parameter) is shared with the Python services, so it is fixed here.
import { expect, test } from "bun:test";
import {
  attributionResponse,
  carryResponse,
  decodeTouches,
  encodeTouches,
  MAX_CARRY_LENGTH,
  mergeTouches,
  readTouches,
  restoreTouchCookies,
  serializeTouch,
  splitTouchState,
  TOUCH_PARAM,
  type Touch,
  type Touches,
  touchesFromUrl,
  withoutTouchParam,
  withTouchParam,
  withTouchState,
} from "./src/index.ts";

const first: Touch = {
  channel: "youtube",
  medium: "social",
  campaign: "launch",
  content: "dQw4w9WgXcQ",
  referrer: "youtube.com/watch",
  landing: "/pricing",
  click: "gclid",
  clickId: "Cj0K.abc_9",
  go: "1",
  at: 1_764_547_200,
};
const last: Touch = {
  channel: "google.com",
  campaign: "referral",
  referrer: "google.com",
  landing: "/",
  at: 1_764_600_000,
};
const both: Touches = { first, last };
const opts = { host: "api.demo.example", ownDomain: "demo.example", secure: true, allowed: true };

test("round trip: encode/decode, state and URL keep every field; the wire format is fixed", () => {
  const value = encodeTouches(both);
  expect(value).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(value.length).toBeLessThanOrEqual(MAX_CARRY_LENGTH);
  expect(decodeTouches(value)).toEqual(both);
  // base64url of f=<encodeURIComponent(serializeTouch(first))>&l=<...last>
  const raw = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  expect(raw).toBe(`f=${encodeURIComponent(serializeTouch(first))}&l=${encodeURIComponent(serializeTouch(last))}`);
  expect(encodeTouches({})).toBe("");
  expect(decodeTouches(encodeTouches({ first }))).toEqual({ first });

  expect(TOUCH_PARAM).toBe("kt");
  const url = withTouchParam("https://demo.example/account?upgraded=1#top", both);
  expect(url).toStartWith("https://demo.example/account?upgraded=1&kt=");
  expect(url).toEndWith("#top");
  expect(touchesFromUrl(url)).toEqual(both);
  expect(touchesFromUrl(new URL(url))).toEqual(both);
  expect(withoutTouchParam(url)).toBe("https://demo.example/account?upgraded=1#top");
  // relative callback URLs stay relative
  const rel = withTouchParam("/account", both);
  expect(rel).toStartWith("/account?kt=");
  expect(touchesFromUrl(rel)).toEqual(both);
  expect(withTouchParam("/account", {})).toBe("/account");
});

test("state: the original state comes back byte-exact, with or without touches", () => {
  for (const state of ["abc123", "n0nce.With-Odd~chars", "", "a~kt", "csrf:1:2"]) {
    const carried = withTouchState(state, both);
    expect(carried).toBe(`${state}~kt.${encodeTouches(both)}`);
    expect(splitTouchState(carried)).toEqual({ state, touches: both });
    expect(withTouchState(state, {})).toBe(state);
    expect(splitTouchState(state)).toEqual({ state, touches: {} });
  }
});

test("junk, tampered and oversized input gives {} and never throws", () => {
  const value = encodeTouches(both);
  const junk = [
    "",
    null,
    undefined,
    "!!!",
    "a b",
    "%%%",
    "x".repeat(MAX_CARRY_LENGTH + 1),
    btoa("other=1&f=ch%3Dx"),
    btoa("f=nochannel%253D1"),
    `${value.slice(0, 10)}*${value.slice(11)}`,
    "AAAA",
    "____",
  ];
  for (const s of junk) expect(decodeTouches(s)).toEqual({});
  // a tampered value either decodes to a valid touch of short codes or to nothing: never raw input
  const tampered = decodeTouches(`${value.slice(0, -4)}QQQQ`);
  for (const t of [tampered.first, tampered.last]) if (t) expect(t.channel).toMatch(/^[a-z0-9._-]+$/);
  // injected characters in fields are cut down to codes
  const evil = btoa(`f=${encodeURIComponent("ch=<script>&cp=a%0d%0aSet-Cookie")}`).replace(/=+$/, "");
  expect(decodeTouches(evil).first?.channel).toBe("script");
  expect(JSON.stringify(decodeTouches(evil))).not.toMatch(/[<>\r\n]/);
  expect(touchesFromUrl("not a url ::: ?kt=***")).toEqual({});
  expect(splitTouchState("s~kt.not/base64")).toEqual({ state: "s~kt.not/base64", touches: {} });
});

test("oversized touches drop last first, then click ids; never longer than the limit", () => {
  const long = (n: number) => "a".repeat(n);
  const big: Touch = {
    channel: long(40),
    medium: long(40),
    campaign: long(40),
    content: long(80),
    term: long(40),
    ref: long(40),
    referrer: `${long(39)}/${long(40)}`,
    landing: `/${long(79)}`,
    click: "gclid",
    clickId: long(100),
    go: "1",
    at: 1_764_547_200,
  };
  // a typical pair fits whole
  expect(decodeTouches(encodeTouches(both))).toEqual(both);
  // step 1: last dropped
  const mid: Touch = { ...first, content: long(80), clickId: long(100) };
  const v1 = encodeTouches({ first: mid, last: { ...mid, channel: "other" } });
  expect(v1.length).toBeLessThanOrEqual(MAX_CARRY_LENGTH);
  expect(decodeTouches(v1)).toEqual({ first: mid });
  // every field at its maximum: last, click id, then referrer/landing/click go; the source codes stay
  const value = encodeTouches({ first: big, last: { ...big, channel: "other" } });
  expect(value.length).toBeLessThanOrEqual(MAX_CARRY_LENGTH);
  const back = decodeTouches(value);
  expect(back.last).toBeUndefined();
  expect(back.first).toMatchObject({ channel: big.channel, campaign: big.campaign, content: big.content, at: big.at });
  expect(back.first?.clickId).toBeUndefined();
  for (const length of [1, 50, 200, 2000])
    expect(encodeTouches({ first: { ...big, landing: `/${long(length)}` } }).length).toBeLessThanOrEqual(
      MAX_CARRY_LENGTH,
    );
});

test("merge: cookies win field-wise, the carried touch fills the gaps", () => {
  expect(mergeTouches({ first }, { first: last, last })).toEqual({ first, last });
  expect(mergeTouches({}, both)).toEqual(both);
  expect(mergeTouches(both, {})).toEqual(both);
  expect(mergeTouches({}, {})).toEqual({});
});

test("restore: only missing cookies, first touch never overwritten, nothing when tracking is declined", () => {
  const none = restoreTouchCookies("", both, opts);
  expect(none).toHaveLength(2);
  expect(none[0]).toStartWith(`first_touch=${serializeTouch(first)}; Max-Age=7776000; Path=/; HttpOnly; SameSite=Lax`);
  expect(none[0]).toEndWith("; Secure; Domain=demo.example");
  expect(none[1]).toStartWith(`last_touch=${serializeTouch(last)};`);
  expect(readTouches(none.map((c) => c.split(";")[0]).join("; "))).toEqual(both);

  const existing = `first_touch=${serializeTouch(last)}`;
  const kept = restoreTouchCookies(existing, both, opts);
  expect(kept).toHaveLength(1);
  expect(kept[0]).toStartWith("last_touch=");
  expect(restoreTouchCookies(`${existing}; last_touch=${serializeTouch(last)}`, both, opts)).toEqual([]);
  expect(restoreTouchCookies("", both, { ...opts, allowed: false })).toEqual([]);
  expect(restoreTouchCookies("", {}, opts)).toEqual([]);
  // a first touch alone restores both cookies from it
  expect(restoreTouchCookies("", { first }, opts).map((c) => c.split("=")[0])).toEqual(["first_touch", "last_touch"]);
  // own cookie names
  expect(restoreTouchCookies("", { first }, { ...opts, names: { first: "xx_ft", last: "xx_lt" } })[0]).toStartWith(
    "xx_ft=",
  );
});

test("server: a page visit with ?kt= restores missing cookies and redirects to the page without kt", async () => {
  const url = withTouchParam("https://demo.example/account?upgraded=1", both);
  const r = carryResponse(new Request(url, { headers: { host: "demo.example" } }), { ownDomain: "demo.example" });
  expect(r?.status).toBe(302);
  expect(r?.headers.get("location")).toBe("/account?upgraded=1");
  expect(r?.headers.get("cache-control")).toBe("no-store");
  expect(r?.headers.getSetCookie().map((c) => c.split("=")[0])).toEqual(["first_touch", "last_touch"]);

  const has = new Request(url, { headers: { cookie: `first_touch=${serializeTouch(last)}` } });
  const cookies = carryResponse(has, { ownDomain: "demo.example" })?.headers.getSetCookie() ?? [];
  expect(cookies.map((c) => c.split("=")[0])).toEqual(["last_touch"]);

  const dnt = carryResponse(new Request(url, { headers: { dnt: "1" } }), { ownDomain: "demo.example" });
  expect(dnt?.status).toBe(302);
  expect(dnt?.headers.getSetCookie()).toEqual([]);
  const bot = carryResponse(new Request(url, { headers: { "user-agent": "Googlebot" } }), {
    ownDomain: "demo.example",
  });
  expect(bot?.headers.getSetCookie()).toEqual([]);
  // junk kt: still stripped, no cookie
  const junk = carryResponse(new Request("https://demo.example/a?kt=%3Cx%3E&b=1"), { ownDomain: "demo.example" });
  expect(junk?.headers.get("location")).toBe("/a?b=1");
  expect(junk?.headers.getSetCookie()).toEqual([]);
  const root = new Request("https://demo.example///?kt=&lang=en");
  expect(carryResponse(root, { ownDomain: "demo.example" })?.headers.get("location")).toBe("/?lang=en");
  // no kt, or a POST: not this route
  expect(carryResponse(new Request("https://demo.example/account"), { ownDomain: "demo.example" })).toBeNull();
  expect(carryResponse(new Request(url, { method: "POST" }), { ownDomain: "demo.example" })).toBeNull();
  // mounted by attributionResponse
  expect((await attributionResponse(new Request(url), { ownDomain: "demo.example" }))?.status).toBe(302);
  expect(await attributionResponse(new Request("https://demo.example/x"), { ownDomain: "demo.example" })).toBeNull();
});
