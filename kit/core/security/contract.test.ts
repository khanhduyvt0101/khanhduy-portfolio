// Exercise security contracts with local keys, fake clocks and offline responses.
import { expect, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import {
  API_SECURITY_HEADERS,
  audit,
  BUCKETS,
  checkUpload,
  clientKey,
  csrfRefused,
  guardedFetch,
  hashApiKey,
  limit,
  memoryLimiter,
  memoryLimiters,
  newApiKey,
  open,
  parseApiKey,
  STRIPE_ORIGINS,
  seal,
  siteCsp,
  TURNSTILE_ORIGIN,
  timingSafeEqual,
  verifyDiscord,
  verifyShopify,
  verifyStandardWebhook,
  verifyTelegram,
  verifyTurnstile,
} from "./src/index.ts";
import { retryAfterMs, TokenBucket } from "./src/pace.ts";
import { isPublicAddress, publicFetch } from "./src/public-fetch.ts";

const origin = "https://example.com";
const encode = (s: string) => new TextEncoder().encode(s);
const stub = (fn: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>) => fn as typeof fetch;

test("API and site policies", () => {
  expect(API_SECURITY_HEADERS["x-frame-options"]).toBe("DENY");
  expect(siteCsp()).not.toContain("frame-src");
  const policy = siteCsp({ nonce: "abc", scriptSrc: STRIPE_ORIGINS, frameSrc: [TURNSTILE_ORIGIN] });
  expect(policy).toContain(`script-src 'self' 'nonce-abc' ${STRIPE_ORIGINS[0]}`);
  expect(policy).toContain(`frame-src ${TURNSTILE_ORIGIN}`);
});

test("cookie writes require exact provenance across content types", () => {
  const refused = (extra: Record<string, string>, method = "POST") =>
    csrfRefused(
      new Request(origin, { method, headers: { cookie: "a=b", "content-type": "application/json", ...extra } }),
      [origin],
    );
  expect(refused({ origin })).toBeFalse();
  expect(refused({ origin: "https://other.example.com", "sec-fetch-site": "same-origin" })).toBeTrue();
  expect(refused({})).toBeFalse(); // no browser provenance at all: a native client's cookie jar, not a page
  expect(refused({ "sec-fetch-site": "cross-site" })).toBeTrue();
  expect(refused({ "sec-fetch-site": "same-origin" })).toBeFalse();
  expect(refused({ authorization: "Bearer example" })).toBeFalse();
  expect(refused({ "x-service-token": "example" })).toBeFalse();
  expect(refused({}, "GET")).toBeFalse();
  expect(csrfRefused(new Request(origin, { method: "POST" }), [origin])).toBeFalse();
});

test("fixed windows, independent buckets and FIFO eviction", async () => {
  let now = 0;
  const { costly, write } = memoryLimiters({ maxKeys: 2, now: () => now });
  for (let i = 0; i < BUCKETS.costly.limit; i++) expect(await limit(costly, "a")).toBeTrue();
  expect(await limit(costly, "a")).toBeFalse();
  expect(await limit(write, "a")).toBeTrue();
  now = 60000;
  for (let i = 0; i < 10; i++) expect(await limit(costly, "a")).toBeTrue();
  await limit(costly, "b");
  expect(await limit(costly, "a")).toBeFalse();
  await limit(costly, "c");
  expect(await limit(costly, "a")).toBeTrue();
  expect(await limit(memoryLimiter(), "a")).toBeTrue();
  expect(() => memoryLimiter({ maxKeys: 0 })).toThrow();
  expect(await limit(undefined, "a")).toBeTrue();
  expect(await limit(undefined, "a", { required: true })).toBeFalse();
  expect(
    await limit(
      {
        limit: async () => {
          throw new Error("offline");
        },
      },
      "a",
    ),
  ).toBeFalse();
  const req = new Request(origin, { headers: { "x-real-ip": "192.0.2.1" } });
  expect(clientKey(req)).toBe("unknown");
  expect(clientKey(req, "x-real-ip")).toBe("192.0.2.1");
});

test("client keys identify IPv6 networks and IPv4 hosts", () => {
  const key = (ip: string) => clientKey(new Request(origin, { headers: { "cf-connecting-ip": ip } }));
  expect(key("2001:DB8:0:AB:1234::1")).toBe("2001:db8:0:ab::/64");
  expect(key("2001:db8::1")).toBe("2001:db8:0:0::/64");
  expect(key("::ffff:192.0.2.1")).toBe("192.0.2.1");
  expect(key("192.0.2.1")).toBe("192.0.2.1");
  expect(key("2001:db8:invalid")).toBe("unknown");
});

test("challenge verification checks the hostname, action and deadline", async () => {
  const opts = {
    secret: "example",
    hostname: "example.com",
    action: "write",
    fetch: stub(async (_, init) => {
      expect(init?.method).toBe("POST");
      expect(String(init?.body)).toContain("response=abc");
      return Response.json({ success: true, hostname: "example.com", action: "write" });
    }),
  };
  expect(await verifyTurnstile("abc", opts)).toBeTrue();
  expect(await verifyTurnstile("abc", { ...opts, hostname: "other.example.com" })).toBeFalse();
  expect(await verifyTurnstile("abc", { ...opts, action: "read" })).toBeFalse();
  expect(await verifyTurnstile("abc", { ...opts, secret: undefined })).toBeFalse();
  const stalled = stub(
    (_, init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error()))),
  );
  expect(await verifyTurnstile("abc", { ...opts, timeoutMs: 5, fetch: stalled })).toBeFalse();
  // Workers throw on redirect "error" without a compatibility flag (every token failed): "manual", and a 3xx is refused
  const modes: unknown[] = [];
  const moved = stub(async (_, init) => {
    modes.push(init?.redirect);
    return new Response(null, { status: 302, headers: { location: "https://other.example.com" } });
  });
  expect(await verifyTurnstile("abc", { ...opts, fetch: moved })).toBeFalse();
  expect(modes).toEqual(["manual"]);
});

test("interaction signatures cover the exact timestamp and raw bytes", async () => {
  const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const key = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)).toHex();
  const signed = await crypto.subtle.sign("Ed25519", keys.privateKey, encode("123{}"));
  const sig = new Uint8Array(signed).toHex();
  const at = { now: () => 123_000 };
  expect(await verifyDiscord(key, sig, "123", encode("{}"), at)).toBeTrue();
  expect(await verifyDiscord(key, sig, "124", "{}", at)).toBeFalse();
  expect(await verifyDiscord(key, "invalid", "123", "{}", at)).toBeFalse();
  // a valid but old interaction (replay) fails
  expect(await verifyDiscord(key, sig, "123", encode("{}"), { now: () => (123 + 301) * 1000 })).toBeFalse();
});

test("bot secret and comparison", async () => {
  expect(timingSafeEqual("abc", "abc")).toBeTrue();
  expect(timingSafeEqual("abc", "abc\0")).toBeFalse();
  expect(await verifyTelegram("abc", "abc")).toBeTrue();
  expect(await verifyTelegram("abc", "abd")).toBeFalse();
  expect(await verifyTelegram("", "")).toBeFalse();
});

test("raw body MAC and timestamped signatures", async () => {
  const secret = "example";
  const key = await crypto.subtle.importKey("raw", encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sign = async (data: string) => new Uint8Array(await crypto.subtle.sign("HMAC", key, encode(data))).toBase64();
  const mac = await sign("{}");
  expect(await verifyShopify(secret, mac, encode("{}"))).toBeTrue();
  expect(await verifyShopify(secret, mac, "{ }")).toBeFalse();
  const whsec = "whsec_" + btoa(secret);
  const headers = { id: "id", timestamp: "1234", signature: `v1,bad v1,${await sign("id.1234.{}")}` };
  const clock = { now: () => 1234000 };
  expect(await verifyStandardWebhook(whsec, headers, "{}", clock)).toBeTrue();
  expect(await verifyStandardWebhook(whsec, headers, "[]", clock)).toBeFalse();
  expect(await verifyStandardWebhook(whsec, headers, "{}", { now: () => 1535000 })).toBeFalse();
});

test("webhook verification does not require typed-array codecs", async () => {
  const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)).toHex();
  const discord = new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, encode("123{}"))).toHex();
  const key = await crypto.subtle.importKey("raw", encode("example"), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const shopify = new Uint8Array(await crypto.subtle.sign("HMAC", key, encode("{}"))).toBase64();
  const secret = Uint8Array.of(0x00, 0xf0, 0xbe, 0xff);
  const standardKey = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const standard = new Uint8Array(await crypto.subtle.sign("HMAC", standardKey, encode("id.123.{}"))).toBase64();
  const headers = { id: "id", timestamp: "123", signature: `v1,${standard}` };
  const whsec = `whsec_${secret.toBase64()}`;
  const clock = { now: () => 123_000 };
  const unavailable = () => {
    throw new TypeError("Typed-array codec unavailable");
  };
  const codecs = [
    spyOn(Uint8Array, "fromHex").mockImplementation(unavailable),
    spyOn(Uint8Array, "fromBase64").mockImplementation(unavailable),
    spyOn(Uint8Array.prototype, "toBase64").mockImplementation(unavailable),
  ];
  try {
    expect(await verifyStandardWebhook(whsec, headers, encode("{}"), clock)).toBeTrue();
    expect(await verifyStandardWebhook("whsec_!", headers, "{}", clock)).toBeFalse();
    expect(await verifyShopify("example", shopify, "{}")).toBeTrue();
    expect(await verifyDiscord(publicKey.toUpperCase(), discord, "123", "{}", clock)).toBeTrue();
    expect(await verifyDiscord(publicKey, `${discord}f`, "123", "{}", clock)).toBeFalse();
    expect(await verifyDiscord(publicKey, `${discord}zz`, "123", "{}", clock)).toBeFalse();
  } finally {
    for (const codec of codecs) codec.mockRestore();
  }
});

test("guard rechecks redirects and rejects IP literals even when listed", async () => {
  const opts = { allowOrigins: [origin, "https://1.1.1.1", "https://[::1]"] };
  const f = stub(async (url, init) => {
    expect(init?.redirect).toBe("manual");
    return String(url) === origin + "/" ? Response.redirect(origin + "/ok") : new Response("ok");
  });
  expect(await (await guardedFetch(origin, opts, f)).text()).toBe("ok");
  for (const url of ["http://example.com", "https://other.example.com", "https://1.1.1.1", "https://[::1]"])
    await expect(guardedFetch(url, opts, f)).rejects.toThrow("fetch refused:");
  const redirect = stub(async () => Response.redirect("https://other.example.com"));
  await expect(guardedFetch(origin, opts, redirect)).rejects.toThrow("unknown origin");
  await expect(guardedFetch(origin, { ...opts, maxRedirects: 0 }, f)).rejects.toThrow("redirect limit");
});

test("only public addresses", () => {
  for (const ip of [
    "10.0.0.1",
    "127.0.0.1",
    "169.254.1.1",
    "100.64.0.9",
    "172.31.0.1",
    "192.168.0.1",
    "224.0.0.1",
    "0.0.0.0",
    "::",
    "::1",
    "fc00::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:c0a8:101",
    "2::1",
    "invalid",
  ])
    expect(isPublicAddress(ip)).toBeFalse();
  for (const ip of ["1.1.1.1", "2606:4700::1111", "::ffff:1.1.1.1"]) expect(isPublicAddress(ip)).toBeTrue();
});

test("host fetch bounds the stream and deadline and drops caller headers across origins", async () => {
  const original = globalThis.fetch;
  try {
    const url = "https://1.1.1.1/";
    const other = "https://1.0.0.1/";
    globalThis.fetch = stub(async (target, init) => {
      const headers = new Headers(init?.headers);
      if (String(target) === url) {
        expect(headers.get("x-widget")).toBe("example");
        return Response.redirect(other);
      }
      expect([...headers.keys()]).toEqual(["host"]);
      return new Response("abc");
    });
    const opts = {
      headers: { "x-widget": "example", authorization: "example", cookie: "a=b", "proxy-authorization": "example" },
    };
    const result = await publicFetch(url, { ...opts, maxBytes: 3 });
    expect(result.url).toBe(other);
    expect(result.body).toEqual(encode("abc"));
    await expect(publicFetch(url, { ...opts, maxBytes: 2 })).rejects.toThrow("too large");
    globalThis.fetch = stub(async () => Response.redirect("http://127.0.0.1"));
    await expect(publicFetch(url)).rejects.toThrow("non-public");
    globalThis.fetch = stub(() => new Promise(() => {}));
    await expect(publicFetch(url, { timeoutMs: 5 })).rejects.toThrow();
  } finally {
    globalThis.fetch = original;
  }
});

test("API credentials round trip and reject invalid labels", async () => {
  const { key, hash, lookup } = await newApiKey("widget", "test");
  expect(parseApiKey(key)).toEqual({ prefix: "widget", env: "test", lookup });
  expect(lookup).toBe(key.slice(0, 20));
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  expect(await hashApiKey(key)).toBe(hash);
  expect(await hashApiKey(key + "a")).not.toBe(hash);
  expect(parseApiKey(key.slice(1) + "!")).toBeNull();
  await expect(newApiKey("bad_label", "test")).rejects.toThrow();
});

test("sealing binds purpose and record across rotation", async () => {
  const secret = "a".repeat(32);
  const opts = { binding: "id" };
  const box = await seal(secret, "widget", "hello", opts);
  expect(await open(secret, "widget", box, opts)).toBe("hello");
  expect(await open({ 1: secret, 2: "b".repeat(32) }, "widget", box, opts)).toBe("hello");
  await expect(open(secret, "widget", box, { binding: "other" })).rejects.toThrow();
  await expect(open(secret, "other", box, opts)).rejects.toThrow();
  await expect(seal("short", "widget", "hello", opts)).rejects.toThrow();
});

test("audit projects only opaque identifiers and event fields", () => {
  const event = { actor: "a", action: "sign_in", target: "b", outcome: "ok" } as const;
  const calls: unknown[] = [];
  const track = (...args: unknown[]) => {
    calls.push(args);
  };
  const extra = { ...event, extra: "omit" };
  audit(track, extra);
  expect(() => audit(track, { ...event, target: "a@example.com" })).toThrow();
  expect(() => audit(track, { ...event, actor: "a@example.com" })).toThrow();
  expect(calls).toEqual([["audit", event]]);
});

test("upload size and magic bytes", () => {
  const png = Uint8Array.fromHex("89504e470d0a1a0a");
  expect(checkUpload(png, { maxBytes: 8, allow: ["png"] })).toEqual({
    ok: true,
    type: "png",
    contentType: "image/png",
  });
  expect(checkUpload(encode("<svg>"), { maxBytes: 8, allow: ["png"] })).toEqual({
    ok: false,
    reason: "type_not_allowed",
  });
  expect(checkUpload(png, { maxBytes: 7, allow: ["png"] })).toEqual({ ok: false, reason: "too_large" });
});

test("DNS pinning preserves the original authority and refuses mixed answers", async () => {
  const original = globalThis.fetch;
  const answers = [{ address: "1.1.1.1", family: 4 }];
  const lookup = spyOn(dns, "lookup").mockImplementation((async () => answers) as unknown as typeof dns.lookup);
  try {
    let calls = 0;
    globalThis.fetch = stub(async (url, init) => {
      calls++;
      expect(String(url)).toBe("https://1.1.1.1/");
      expect(new Headers(init?.headers).get("host")).toBe("example.com");
      expect(init).toMatchObject({ tls: { serverName: "example.com" }, redirect: "manual" });
      return new Response("ok");
    });
    expect((await publicFetch(origin)).status).toBe(200);
    answers.push({ address: "10.0.0.1", family: 4 });
    await expect(publicFetch(origin)).rejects.toThrow("non-public");
    expect(calls).toBe(1);
  } finally {
    globalThis.fetch = original;
    lookup.mockRestore();
  }
});

test("outbound pacing waits for a token and reads Retry-After", async () => {
  let now = 0;
  const waits: number[] = [];
  const clock = {
    now: () => now,
    sleep: async (ms: number) => {
      waits.push(ms);
      now += ms;
    },
  };
  const bucket = new TokenBucket(2, 2, clock);
  await Promise.all([bucket.take(), bucket.take(), bucket.take()]);
  expect(waits).toEqual([500]);
  expect(() => new TokenBucket(0, 1)).toThrow();
  expect(retryAfterMs("3", 0)).toBe(3000);
  expect(retryAfterMs(new Date(5000).toUTCString(), 1000)).toBe(4000);
  expect(retryAfterMs("soon", 0)).toBeUndefined();
  expect(retryAfterMs(null, 0)).toBeUndefined();
});
