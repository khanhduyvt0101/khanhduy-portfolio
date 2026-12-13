import { env } from "cloudflare:workers";
import { expect, test } from "vitest";
import worker from "~/lib/worker.ts";
import { fakeIngest } from "./support/fake-ingest.ts";
import { testEnv } from "./support/setup.ts";

const call = async (url: string, init?: RequestInit) => {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} };
  const response = await worker.fetch(new Request(url, init), env as unknown as Env, ctx);
  await Promise.all(pending);
  return response;
};

// First-party ingest path (tracking.md rule 13): the app posts its telemetry to the API's own `/k/*`, which forwards
// it to watch with the visitor's address under the shared secret; cookies never leave, other origins are refused.
test("/k/v1/batch forwards the app's batch to watch with the visitor's address, without cookies", async () => {
  const ingest = await fakeIngest();
  try {
    Object.assign(env, { WATCH_HOST: ingest.host, WATCH_PROXY_SECRET: "proxy-fixture-value" });
    const batch = JSON.stringify({ v: 1, items: [{ type: "event", event: "$pageview", uuid: "u-1" }] });
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer pk_fixture",
      origin: testEnv.APP_URL,
      cookie: "first_touch=abc; session=private",
      "cf-connecting-ip": "203.0.113.7",
    };
    const ok = await call(`${testEnv.API_URL}/k/v1/batch`, { method: "POST", headers, body: batch });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe(testEnv.APP_URL);
    expect(ingest.items).toMatchObject([{ type: "event", event: "$pageview" }]);
    const sent = ingest.requests[0]?.headers ?? {};
    expect(ingest.requests[0]?.path).toBe("/v1/batch");
    expect(sent["x-watch-proxy-auth"]).toBe("proxy-fixture-value");
    expect(sent["x-watch-client-ip"]).toBe("203.0.113.7");
    expect(sent.cookie).toBeUndefined();

    const evil = await call(`${testEnv.API_URL}/k/v1/batch`, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body: batch,
    });
    expect(evil.status).toBe(403);
    Reflect.deleteProperty(env, "WATCH_PROXY_SECRET");
    expect((await call(`${testEnv.API_URL}/k/v1/batch`, { method: "POST", headers, body: batch })).status).toBe(503);
    expect(ingest.requests).toHaveLength(1);
  } finally {
    await ingest.close();
  }
});
