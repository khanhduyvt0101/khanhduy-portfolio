// First-party ingest proxy (kit/proxy.ts, tracking.md rule 13): what reaches watch, what never does.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ingestProxyResponse, proxyHost } from "./kit/proxy.ts";

type Sent = { url: string; headers: Headers; body: string };
const SECRET = "proxy-secret-test";

function setup(status = 200) {
  const sent: Sent[] = [];
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: new TextDecoder().decode(init?.body as ArrayBuffer),
    });
    return Response.json({ ok: true }, { status, headers: { "set-cookie": "upstream=1" } });
  }) as typeof fetch;
  const opts = { upstream: "https://ingest.example.test/", secret: SECRET, fetch: fetchFake };
  return { sent, opts };
}

const visitor = (path: string, init: RequestInit & { cf?: Record<string, string> } = {}) => {
  const r = new Request(`https://www.demo.example${path}`, {
    method: "POST",
    body: '{"v":1,"items":[]}',
    ...init,
    headers: {
      "content-type": "application/json",
      authorization: "Bearer pk_demo",
      "user-agent": "Mozilla/5.0 (iPhone)",
      cookie: "first_touch=abc; session=secret",
      "cf-connecting-ip": "203.0.113.7",
      "x-forwarded-for": "198.51.100.1",
      ...(init.headers as Record<string, string>),
    },
  });
  if (init.cf) Object.defineProperty(r, "cf", { value: init.cf });
  return r;
};

test("forwards a batch with the visitor's IP + geo under the shared secret, never cookies", async () => {
  const { sent, opts } = setup();
  const r = await ingestProxyResponse(
    visitor("/k/v1/batch?k=pk_demo", { cf: { country: "DE", city: "Berlin", region: "Berlin", regionCode: "BE" } }),
    opts,
  );
  expect(r?.status).toBe(200);
  expect(r?.headers.get("set-cookie")).toBeNull();
  expect(sent).toHaveLength(1);
  const [s] = sent;
  expect(s?.url).toBe("https://ingest.example.test/v1/batch?k=pk_demo");
  expect(s?.body).toBe('{"v":1,"items":[]}');
  expect(Object.fromEntries(s?.headers ?? [])).toEqual({
    "content-type": "application/json",
    authorization: "Bearer pk_demo",
    "user-agent": "Mozilla/5.0 (iPhone)",
    "x-watch-proxy-auth": SECRET,
    "x-watch-client-ip": "203.0.113.7",
    "x-watch-client-country": "DE",
    "x-watch-client-city": "Berlin",
    "x-watch-client-region": "Berlin",
    "x-watch-client-region-code": "BE",
  });
});

test("only the ingest routes, POST, same origin (or listed origins), size-capped; no secret = 503", async () => {
  const { sent, opts } = setup();
  expect(await ingestProxyResponse(visitor("/about"), opts)).toBeNull();
  expect((await ingestProxyResponse(visitor("/k/v1/issues"), opts))?.status).toBe(404);
  expect((await ingestProxyResponse(visitor("/k/v1/batch", { method: "GET", body: null }), opts))?.status).toBe(405);
  expect(
    (await ingestProxyResponse(visitor("/k/v1/batch", { headers: { origin: "https://evil.example" } }), opts))?.status,
  ).toBe(403);
  const app = await ingestProxyResponse(
    visitor("/k/v1/batch", { method: "OPTIONS", body: null, headers: { origin: "https://app.demo.example" } }),
    { ...opts, allowOrigins: ["https://app.demo.example"] },
  );
  expect(app?.status).toBe(204);
  expect(app?.headers.get("access-control-allow-origin")).toBe("https://app.demo.example");
  expect(
    (await ingestProxyResponse(visitor("/k/v1/batch", { body: "x".repeat(2000) }), { ...opts, maxBytes: 1000 }))
      ?.status,
  ).toBe(413);
  expect((await ingestProxyResponse(visitor("/k/v1/batch"), { ...opts, secret: "" }))?.status).toBe(503);
  expect(sent).toHaveLength(0);
  expect(proxyHost("https://www.demo.example/")).toBe("https://www.demo.example/k");
});

test("an unreachable ingest answers 502 (the SDK keeps the batch and retries)", async () => {
  const opts = {
    upstream: "https://ingest.example.test",
    secret: SECRET,
    fetch: (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch,
  };
  expect((await ingestProxyResponse(visitor("/k/v1/batch"), opts))?.status).toBe(502);
});

// In the kit repository the watch server is next door: the header names and the secret check must be the ones it
// reads (services/watch/server/src/infra.ts has no imports; its ingest context is tested in envclass.test.ts).
const infra = join(import.meta.dir, "../../../services/watch/server/src/infra.ts");
test.skipIf(!existsSync(infra))("the watch server accepts what the proxy sends (secret, visitor address)", async () => {
  const { CLIENT_IP, infraIp, parseInfraList, trustedProxy } = await import(infra);
  const { sent, opts } = setup();
  await ingestProxyResponse(visitor("/k/v1/batch", { cf: { country: "DE", city: "Berlin" } }), opts);
  const forwarded = new Request("http://watch.test/v1/batch", { method: "POST", headers: sent[0]?.headers });
  expect(trustedProxy(forwarded, SECRET)).toBe(true);
  expect(trustedProxy(forwarded, "other-secret")).toBe(false);
  expect(infraIp(forwarded.headers.get(CLIENT_IP), parseInfraList("203.0.113.7"))).toBe(true);
});
