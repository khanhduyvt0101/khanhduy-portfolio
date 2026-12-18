/**
 * Contract of core/cashbook against the wire format the cashbook server expects (services/cashbook:
 * server/src/http.ts `verify` and server/src/guard.ts `parseInput` / `recordUsage` / `state`). The fake below applies
 * the server's own checks, so a client change that the real server would reject fails here.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { type CashbookConfig, cashbookEnv, createCashbook, GuardBlockedError } from "./src/kit.ts";

const CLIENT = "acme-worker";
const SIGNING = "sg_test_contract";
const SLUG = /^[a-z0-9][a-z0-9._:-]{0,60}$/;

/** Any JSON object on the wire; the named keys are the ones the server reads. */
type Json = {
  [K in
    | "project"
    | "env"
    | "vendor"
    | "feature"
    | "usd"
    | "subject"
    | "events"
    | "id"
    | "ts"
    | "outcome"
    | "rules"
    | "kills"
    | "uuid"
    | "op"
    | "args"]?: unknown;
};
type Seen = { method: string; path: string; headers: Headers; body: Json };

let seen: Seen[] = [];
let stateOverride: Json = {};
let vendorCalls = 0;
let revenueSupported = true;

/** server/src/http.ts verify(): HMAC-SHA256 over `client.timestamp.nonce.sha256(body)` with the client's secret. */
function signed(h: Headers, raw: string): boolean {
  const ts = h.get("x-spend-timestamp") ?? "";
  const nonce = h.get("x-spend-nonce") ?? "";
  const sig = h.get("x-spend-signature") ?? "";
  if (h.get("x-spend-client") !== CLIENT || !/^\d{1,12}$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300)
    return false;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const digest = createHash("sha256").update(raw).digest("hex");
  return sig === createHmac("sha256", SIGNING).update(`${CLIENT}.${ts}.${nonce}.${digest}`).digest("hex");
}

/** server/src/guard.ts parseInput(): the reason a check input or usage event is rejected, or null. */
function invalid(x: Json): string | null {
  if (x.project !== "acme") return "unknown project";
  if (typeof x.vendor !== "string" || !SLUG.test(x.vendor)) return "vendor invalid";
  if (x.feature !== undefined && x.feature !== "*" && !(typeof x.feature === "string" && SLUG.test(x.feature)))
    return "feature invalid";
  if (x.env !== undefined && !(typeof x.env === "string" && SLUG.test(x.env))) return "env invalid";
  if (x.usd !== undefined && !(typeof x.usd === "number" && x.usd >= 0 && x.usd <= 10_000))
    return "usd must be 0..10000";
  if (x.subject !== undefined && typeof x.subject !== "string") return "subject invalid";
  return null;
}

const allowState = () => ({
  project: "acme",
  env: "prod",
  at: new Date().toISOString(),
  ttl: 60,
  default: { decision: "allow", status: "ok", reason: "ok", rule: null, remaining: null, budget: null, ttl: 60 },
  vendors: {},
  rules: [],
  kills: [],
  subjects: {},
  nonProdDailyUsd: 5,
});

let server: ReturnType<typeof Bun.serve>;
let url = "";
let downUrl = "";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/vendor") {
        vendorCalls++;
        return Response.json({ usage: { usd: 0.004 } });
      }
      const raw = await req.text();
      if (req.method !== "POST" || !signed(req.headers, raw))
        return Response.json({ error: "unauthorized" }, { status: 401 });
      const body = JSON.parse(raw) as Json;
      seen.push({ method: req.method, path, headers: req.headers, body });
      if (path === "/v1/guard/state") return Response.json({ ...allowState(), ...stateOverride });
      if (path === "/v1/guard/check") {
        const bad = invalid(body);
        if (bad) return Response.json({ error: bad }, { status: 400 });
        return Response.json({
          decision: "allow",
          status: "ok",
          reason: "ok",
          rule: null,
          remaining: 4.5,
          budget: null,
          ttl: 60,
        });
      }
      if (path === "/v1/usage") {
        const events = Array.isArray(body.events) ? (body.events as Json[]) : null;
        if (!events) return Response.json({ error: "body.events must be an array" }, { status: 400 });
        const rejected = events.flatMap((e, i) => {
          const outcome = ["ok", "denied", "degraded", "failed"].includes(String(e.outcome ?? "ok"))
            ? null
            : "outcome invalid";
          const ts = e.ts === undefined || !Number.isNaN(new Date(String(e.ts)).getTime()) ? null : "ts invalid";
          const reason = invalid(e) ?? outcome ?? ts;
          return reason ? [{ i, reason }] : [];
        });
        return Response.json({ ok: true, accepted: events.length - rejected.length, rejected });
      }
      // server/src/http.ts: an op the server does not know answers 400 `unknown op <name>`.
      if (path === "/v1/op")
        return revenueSupported && body.op === "revenue"
          ? Response.json({ ok: true, text: "revenue" })
          : Response.json({ error: `unknown op ${String(body.op)}` }, { status: 400 });
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  url = `http://127.0.0.1:${server.port}`;
  const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  downUrl = `http://127.0.0.1:${closed.port}`;
  closed.stop(true);
});
afterAll(() => server.stop(true));

function setup(config: Partial<CashbookConfig> = {}, state: Json = {}) {
  seen = [];
  stateOverride = state;
  vendorCalls = 0;
  const errors: unknown[] = [];
  const cashbook = createCashbook({
    productId: "acme",
    url,
    key: SIGNING,
    client: CLIENT,
    environment: "production",
    onError: (e) => errors.push(e),
    ...config,
  });
  return { cashbook, errors };
}
const eventsSeen = () => seen.filter((s) => s.path === "/v1/usage").flatMap((s) => s.body.events as Json[]);
const CALL = { vendor: "google-ai", feature: "summary", usd: 0.01, subject: "user:42" } as const;

test("allow: signed state pull, fn runs, usage event carries the server's fields", async () => {
  const { cashbook, errors } = setup();
  expect(await cashbook.client?.ready()).toBe(true);
  const value = await cashbook.guard(CALL, (run) => {
    expect(run.decision.decision).toBe("allow");
    expect(run.degraded).toBe(false);
    run.setCost(0.0123);
    return "done";
  });
  expect(value).toBe("done");
  await cashbook.flush();

  const state = seen.find((s) => s.path === "/v1/guard/state");
  expect(state?.method).toBe("POST");
  expect(state?.body).toEqual({ project: "acme", env: "prod" });
  expect(state?.headers.get("content-type")).toBe("application/json");
  expect(state?.headers.get("x-spend-client")).toBe(CLIENT);
  expect(state?.headers.get("authorization")).toBeNull(); // the secret only signs; it is never sent

  const events = eventsSeen();
  expect(events).toHaveLength(1);
  const event = events[0] ?? {};
  expect(Object.keys(event).sort()).toEqual([
    "env",
    "feature",
    "id",
    "outcome",
    "project",
    "subject",
    "ts",
    "usd",
    "vendor",
  ]);
  expect(event).toMatchObject({
    project: "acme",
    env: "prod",
    vendor: "google-ai",
    feature: "summary",
    subject: "user:42",
    usd: 0.0123,
    outcome: "ok",
  });
  expect(String(event.id)).toMatch(/^[0-9a-f-]{36}$/);
  expect(new Date(String(event.ts)).toISOString()).toBe(String(event.ts));
  expect(errors).toEqual([]); // the fake rejected nothing
});

test("deny: fn does not run, GuardBlockedError carries the decision, a denied event is reported with usd 0", async () => {
  const kill = { id: 7, vendor: "google-ai", feature: "*", env: "*", reason: "owner kill", until: null };
  const { cashbook } = setup({}, { kills: [kill] });
  await cashbook.client?.ready();
  let ran = false;
  const error = await cashbook.guard(CALL, () => (ran = true)).catch((e: unknown) => e);
  expect(ran).toBe(false);
  expect(error).toBeInstanceOf(GuardBlockedError);
  if (!(error instanceof GuardBlockedError)) throw error;
  expect(error.result).toMatchObject({ decision: "deny", status: "killed", reason: "owner kill" });
  expect(error.call).toEqual(CALL);
  await cashbook.flush();
  expect(eventsSeen()).toMatchObject([{ vendor: "google-ai", feature: "summary", usd: 0, outcome: "denied" }]);
});

test("degrade: fn runs with degraded=true; a throwing fn is reported as failed with the estimate", async () => {
  const rule = {
    id: 3,
    vendor: "google-ai",
    feature: "summary",
    env: "*",
    per: "total",
    period: "day",
    limit: 1,
    spent: 1,
    action: "degrade",
  };
  const { cashbook } = setup({}, { rules: [rule] });
  await cashbook.client?.ready();
  expect(await cashbook.guard(CALL, (run) => run.degraded)).toBe(true);
  await expect(cashbook.guard(CALL, () => Promise.reject(new Error("vendor timeout")))).rejects.toThrow(
    "vendor timeout",
  );
  await cashbook.flush();
  expect(eventsSeen().map((e) => [e.outcome, e.usd])).toEqual([
    ["degraded", 0.01],
    ["failed", 0.01],
  ]);
});

test("guardedFetch on a Worker: setWaitUntil keeps the report alive, cost comes from the response", async () => {
  const { cashbook } = setup({ environment: "production" });
  const pending: Promise<unknown>[] = [];
  cashbook.setWaitUntil((p) => void pending.push(p));
  await cashbook.client?.ready();
  const cost = async (r: Response) => ((await r.json()) as { usage: { usd: number } }).usage.usd;
  const res = await cashbook.guardedFetch({ vendor: "resend", feature: "email", usd: 0.001, cost }, `${url}/vendor`, {
    method: "POST",
  });
  expect(await res.json()).toEqual({ usage: { usd: 0.004 } }); // the caller still reads the body
  expect(pending.length).toBeGreaterThan(0);
  await Promise.all(pending);
  expect(eventsSeen()).toMatchObject([{ env: "prod", vendor: "resend", feature: "email", usd: 0.004, outcome: "ok" }]);
  expect(eventsSeen()[0]).not.toHaveProperty("cost");
});

test("live check: POST /v1/guard/check with project, env, vendor, feature, usd, subject", async () => {
  const { cashbook } = setup({ environment: "preview" });
  const result = await cashbook.client?.checkRemote(CALL, 2000);
  expect(result).toMatchObject({ decision: "allow", remaining: 4.5, source: "remote" });
  const check = seen.find((s) => s.path === "/v1/guard/check");
  expect(check?.method).toBe("POST");
  expect(check?.body).toEqual({
    project: "acme",
    env: "staging",
    vendor: "google-ai",
    feature: "summary",
    usd: 0.01,
    subject: "user:42",
  });
});

test("server down: production and failMode open allow, non-production and failMode closed block", async () => {
  const run = (config: Partial<CashbookConfig>) =>
    setup({ url: downUrl, ...config })
      .cashbook.guard(CALL, (r) => r.decision.source)
      .catch((e: unknown) => (e instanceof GuardBlockedError ? "blocked" : "crashed"));
  expect(await run({})).toBe("offline"); // prod: fail open
  expect(await run({ environment: "preview" })).toBe("blocked"); // default outside prod: fail closed
  expect(await run({ environment: undefined })).toBe("blocked"); // missing is not prod
  expect(await run({ environment: "preview", failMode: "open" })).toBe("offline");
  expect(await run({ failMode: "closed" })).toBe("blocked");
});

test("every environment is recorded under its own tag; a missing or unknown one is never production; a test run sends nothing to a real url", async () => {
  for (const [environment, env] of [
    [undefined, "unknown"],
    ["  ", "unknown"],
    ["Production ", "prod"],
    ["preview", "staging"],
    ["development", "dev"],
    ["prod", "unknown"], // an old alias is not a kit name: never guessed into production
  ] as const) {
    const { cashbook } = setup({ environment });
    await cashbook.guard(CALL, () => "done");
    await cashbook.flush();
    // Production fails open: the guard decides without waiting and pulls the state in the background. Await that
    // pull, or under load it lands after the assertion (missing) or in the next round's `seen` (wrong tag).
    expect(await cashbook.client?.ready()).toBe(true);
    expect(seen.find((s) => s.path === "/v1/guard/state")?.body.env).toBe(env);
    expect(eventsSeen().map((e) => e.env)).toEqual([env]);
  }

  // Under the test runner only a loopback url (the fake above) is used: a real url gets no request at all.
  let requests = 0;
  const fake = Object.assign(async () => (requests++, Response.json({})), { preconnect: () => undefined });
  const { cashbook } = setup({ url: "https://spend.example.com", fetch: fake });
  expect(cashbook.enabled).toBe(false);
  expect(await cashbook.guard(CALL, (run) => run.decision.decision)).toBe("allow");
  await cashbook.close();
  expect(requests).toBe(0);
  expect(seen).toEqual([]);
});

test("fail closed with a reachable server waits for the first state instead of blocking a cold start", async () => {
  const { cashbook } = setup({ environment: "preview" });
  expect(await cashbook.guard(CALL, (run) => run.decision.source)).toBe("state");
});

test("no url or key: transparent no-op that still runs fn and fetch, without any request to the guard", async () => {
  for (const config of [{ key: undefined }, { url: undefined }]) {
    const { cashbook } = setup(config);
    expect(cashbook.enabled).toBe(false);
    expect(cashbook.client).toBeNull();
    expect(await cashbook.guard(CALL, (run) => run.decision.decision)).toBe("allow");
    expect((await cashbook.guardedFetch(CALL, `${url}/vendor`)).ok).toBe(true);
    cashbook.setWaitUntil(() => {});
    await cashbook.flush();
    await cashbook.close();
  }
  expect(seen).toEqual([]);
  expect(vendorCalls).toBe(1);
});

test("production without a credential throws at startup; warn mode and other environments stay a no-op", () => {
  const live = { testRunner: false };
  const base = { productId: "acme", url: undefined, key: undefined };
  expect(() => createCashbook({ ...base, environment: "production" }, live)).toThrow(/production without CASHBOOK_URL/);
  expect(() => createCashbook({ ...base, url, environment: "production" }, live)).toThrow(/CASHBOOK_SECRET/);
  // An older name must not book production money as `unknown`.
  expect(() => createCashbook({ ...base, environment: "prod" }, live)).toThrow(/becomes "production"/);
  expect(createCashbook({ ...base, environment: "production", missingCredential: "warn" }, live).enabled).toBe(false);
  for (const environment of ["preview", "development", "test", undefined])
    expect(createCashbook({ ...base, environment }, live).enabled).toBe(false);
  // A company without a cashbook says so (`CASHBOOK_URL=none`): a quiet no-op, in production too.
  expect(cashbookEnv({ CASHBOOK_URL: " None ", CASHBOOK_SECRET: "s" })).toMatchObject({ url: undefined, absent: true });
  const absent = createCashbook({ ...base, ...cashbookEnv({ CASHBOOK_URL: "none" }), environment: "production" }, live);
  expect(absent.enabled).toBe(false);
  // New names win; the old ones are still read while hosts are renamed.
  expect(cashbookEnv({ CASHBOOK_URL: "https://new", SPEND_URL: "https://old", SPEND_SECRET: "s" })).toEqual({
    url: "https://new",
    key: "s",
    client: undefined,
    accessClientId: undefined,
    accessClientSecret: undefined,
  });
});

test("an access-proxy service token from the environment rides on every request to the server", async () => {
  const { accessClientId, accessClientSecret } = cashbookEnv({
    CF_ACCESS_CLIENT_ID: "token-id.access",
    CF_ACCESS_CLIENT_SECRET: "token-secret",
  });
  // Half a token is no token: nothing is sent that the proxy would only refuse.
  expect(cashbookEnv({ CF_ACCESS_CLIENT_ID: "token-id.access" }).accessClientId).toBeUndefined();
  const { cashbook } = setup({ accessClientId, accessClientSecret });
  expect(await cashbook.client?.ready()).toBe(true);
  await cashbook.guard(CALL, () => 1);
  await cashbook.client?.flush?.();
  expect(seen.length).toBeGreaterThan(0);
  for (const s of seen) {
    expect(s.headers.get("cf-access-client-id")).toBe("token-id.access");
    expect(s.headers.get("cf-access-client-secret")).toBe("token-secret");
  }
});

test("recordRevenue: one signed entry with product, environment and gross amount; an unsupported server is a no-op", async () => {
  const sale = {
    id: "ord_1",
    amountMinor: 1900,
    currency: "usd",
    vendor: "stripe",
    occurredAt: "2026-12-01T10:00:00Z",
  };
  const { cashbook, errors } = setup({ environment: "preview" });
  revenueSupported = true;
  expect(await cashbook.recordRevenue(sale)).toEqual({ recorded: true });
  expect(await cashbook.recordRevenue(sale)).toEqual({ recorded: true }); // a redelivered webhook
  expect(await cashbook.recordRevenue({ ...sale, refund: true })).toEqual({ recorded: true });
  const ops = seen.filter((s) => s.path === "/v1/op").map((s) => s.body);
  expect(ops[0]).toMatchObject({
    op: "revenue",
    args: {
      id: "ord_1",
      project: "acme",
      env: "staging",
      vendor: "stripe",
      amount_minor: 1900,
      currency: "USD",
      occurred_at: "2026-12-01T10:00:00.000Z",
      refund: false,
    },
  });
  expect(String(ops[0]?.uuid)).toMatch(/^[A-Za-z0-9-]{8,64}$/); // the server's rule for a write uuid
  expect(ops[1]?.uuid).toBe(ops[0]?.uuid); // same order = same idempotency key
  expect(ops[2]?.uuid).not.toBe(ops[0]?.uuid); // its refund is another entry
  expect(ops[0]?.args).not.toHaveProperty("amount_micros");
  // a sub-cent pay-per-event charge travels exact
  expect(await cashbook.recordRevenue({ ...sale, id: "run_1", amountMinor: 0, amountMicros: 3000 })).toEqual({
    recorded: true,
  });
  expect(seen.filter((s) => s.path === "/v1/op").at(-1)?.body).toMatchObject({
    args: { id: "run_1", amount_minor: 0, amount_micros: 3000 },
  });
  expect(await cashbook.recordRevenue({ ...sale, amountMinor: -5 })).toEqual({ recorded: false, reason: "failed" });
  expect(errors).toHaveLength(1);

  revenueSupported = false; // the live server today
  expect(await cashbook.recordRevenue(sale)).toEqual({ recorded: false, reason: "unsupported" });
  expect(errors).toHaveLength(1); // not an error: a clear log line, nothing queued
  expect(await setup({ url: undefined }).cashbook.recordRevenue(sale)).toEqual({ recorded: false, reason: "off" });
});
