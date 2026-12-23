/**
 * Contract of watch/js: what the kit entries put on the wire must be what the watch server accepts
 * (`POST /v1/batch`, protocol v1: watch server/src/ingest.ts + normalize.ts, docs/LOGS-CRONS.md, docs/FEEDBACK.md).
 * A local fake ingest records the requests. In the kit repository (services/watch present; formerly WATCH_REPO or ../watch next to the
 * kit) the recorded batches also go through the server's real `fromV1` normaliser.
 */
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watch as browserWatch } from "@kit/watch/browser";
import { withMonitor as sdkWithMonitor, withWatch as sdkWithWatch } from "@kit/watch/worker";
import coreEvents from "../core-events.json";
import * as browser from "./kit/browser.ts";
import { resolveKitWatch } from "./kit/config.ts";
import { BLOCKED_PROPS, CORE_EVENT_NAMES, type CoreEvents, type Track } from "./kit/events.ts";
import * as node from "./kit/node.ts";
import {
  capture,
  captureException,
  captureHandled,
  feedback,
  identify,
  identifyUser,
  type KitContext,
  kitCron,
  track as kitTrack,
  kitWatch,
  WATCH_ID_HEADER,
  WATCH_SESSION_HEADER,
  watchIdsFrom,
  withCapture,
  withKitWatch,
} from "./kit/worker.ts";

type Item = Record<string, unknown> & { type: string };
type Batch = { v: number; sdk: { name: string; version: string }; sent_at: string; items: Item[] };
type Recorded = {
  method: string;
  path: string;
  authorization: string | null;
  contentType: string | null;
  batch: Batch;
};

const KEY = "pk_test_contract";
const recorded: Recorded[] = [];
let delayMs = 0;

const ingest = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const raw = new Uint8Array(await request.arrayBuffer());
    const bytes = request.headers.get("content-encoding") === "gzip" ? Bun.gunzipSync(raw) : raw;
    if (delayMs) await Bun.sleep(delayMs);
    recorded.push({
      method: request.method,
      path: new URL(request.url).pathname,
      authorization: request.headers.get("authorization"),
      contentType: request.headers.get("content-type"),
      batch: JSON.parse(new TextDecoder().decode(bytes)) as Batch,
    });
    return Response.json({ ok: true });
  },
});
const host = `http://127.0.0.1:${ingest.port}`;
afterAll(() => ingest.stop(true));
beforeEach(() => {
  recorded.length = 0;
  delayMs = 0;
});

type Env = { WATCH_KEY?: string };
const config = (env: Env) => ({
  productId: "kitdemo",
  key: env.WATCH_KEY,
  host,
  release: "abc1234",
  environment: "production",
});

/** A Worker execution context that lets the test wait for everything handed to `waitUntil`. */
function context() {
  const pending: Promise<unknown>[] = [];
  const ctx: KitContext = { waitUntil: (promise) => void pending.push(promise) };
  return { ctx, settled: () => Promise.all(pending) };
}

const items = (type: string, name?: string) =>
  recorded.flatMap((r) => r.batch.items).filter((it) => it.type === type && (name === undefined || it.name === name));

test("gate reports group by gate and step, not the shared reporter stack or failure details", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "watch-gate-"));
  const reporter = join(import.meta.dir, "kit/report-gate.ts");
  const result = join(cwd, "result.json");
  try {
    await Bun.write(join(cwd, ".kit/manifest.json"), JSON.stringify({ product: { id: "acme" } }));
    const report = async (gate: string, reason: string, ids: string[]) => {
      const steps = ids.map((id) => ({ id, status: "failed", reason }));
      await Bun.write(result, JSON.stringify({ data: { gate, steps } }));
      const proc = Bun.spawn([process.execPath, reporter, result], {
        cwd,
        env: { ...process.env, WATCH_KEY: KEY, WATCH_HOST: host },
        stdout: "ignore",
        stderr: "inherit",
      });
      expect(await proc.exited).toBe(0);
    };
    await report("extended", "exit 1", ["staging:e2e", "prod:e2e"]);
    await report("extended", "exit 127", ["staging:e2e"]);
    await report("full", "exit 1", ["staging:e2e"]);
    expect(items("error").map((item) => item.fingerprint)).toEqual([
      ["kit-gate-step", "extended", "staging:e2e"],
      ["kit-gate-step", "extended", "prod:e2e"],
      ["kit-gate-step", "extended", "staging:e2e"],
      ["kit-gate-step", "full", "staging:e2e"],
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

/** The thrown error of an error item (the server reads `exception.values`, root cause first, thrown error last). */
const lastException = (item: Item | undefined) =>
  (item?.exception as { values?: unknown[] } | undefined)?.values?.at(-1);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("worker: event, feedback and error reach /v1/batch in the v1 shape", async () => {
  const worker = withKitWatch(config, {
    fetch(_request: Request, _env: Env, _ctx: KitContext) {
      expect(kitWatch()).not.toBeNull();
      capture("signup_completed", { plan: "pro" }, "user-1");
      feedback({ kind: "free_text", text: `  ${"x".repeat(600)}  `, surface: "settings", rating: undefined }, "user-1");
      expect(feedback({ kind: "not-a-kind" as "thumbs" }, "user-1")).toBeUndefined();
      captureException(new TypeError("boom"), { tags: { area: "billing" } });
      return new Response("ok");
    },
  });
  const { ctx, settled } = context();
  const response = await worker.fetch(new Request("https://api.kitdemo.test/signup"), { WATCH_KEY: KEY }, ctx);
  await settled();
  expect(response.status).toBe(200);

  for (const r of recorded) {
    expect(r.method).toBe("POST");
    expect(r.path).toBe("/v1/batch");
    expect(r.authorization).toBe(`Bearer ${KEY}`);
    expect(r.contentType).toBe("application/json");
    expect(r.batch.v).toBe(1);
    expect(r.batch.sdk.name).toBe("watch.worker");
    expect(typeof r.batch.sdk.version).toBe("string");
    expect(r.batch.sent_at).toMatch(ISO);
  }

  const [event] = items("event", "signup_completed");
  expect(event).toMatchObject({
    type: "event",
    name: "signup_completed",
    distinct_id: "user-1",
    release: "abc1234",
    environment: "production",
    service: "worker-api",
    props: { plan: "pro", $lib: "watch-worker" },
  });
  expect(event?.uuid).toMatch(UUID);
  expect(event?.ts).toMatch(ISO);

  const feedbackItems = items("event", "$feedback");
  expect(feedbackItems).toHaveLength(1);
  const props = feedbackItems[0]?.props as Record<string, unknown>;
  expect(props.kind).toBe("free_text");
  expect(props.surface).toBe("settings");
  expect(props.text).toBe("x".repeat(500));
  expect("rating" in props).toBe(false);
  expect(feedbackItems[0]?.distinct_id).toBe("user-1");

  const [error] = items("error");
  expect(error).toMatchObject({ type: "error", level: "error", platform: "javascript", service: "worker-api" });
  expect(error?.tags).toMatchObject({ product: "kitdemo", area: "billing" });
  expect(lastException(error)).toMatchObject({ type: "TypeError", value: "boom" });
});

test("worker: an escaping error is captured, rethrown and flushed", async () => {
  const worker = withKitWatch(config, {
    fetch(_request: Request, _env: Env, _ctx: KitContext): Response {
      throw new Error("unhandled in handler");
    },
  });
  const { ctx } = context();
  await expect(
    Promise.resolve().then(() => worker.fetch(new Request("https://api.kitdemo.test/"), { WATCH_KEY: KEY }, ctx)),
  ).rejects.toThrow("unhandled in handler");
  const [error] = items("error");
  expect(lastException(error)).toMatchObject({ value: "unhandled in handler", mechanism: { handled: false } });
});

test("worker cron: both check-ins are on the wire before the invocation ends, even when ingest is slow", async () => {
  // Slower than the SDK's default 2 s flush budget: without the background flush timeout the final `ok` is dropped
  // and watch reports a finished run as timed out.
  delayMs = 2200;
  const worker = withKitWatch(config, {
    scheduled: (_controller: unknown, _env: Env, ctx: KitContext) =>
      kitCron(
        ctx,
        { slug: "kitdemo-api-cron", schedule: "0 * * * *", marginMinutes: 5, maxRuntimeMinutes: 10 },
        async () => "done",
      ),
  });
  const { ctx } = context();
  const result = await worker.scheduled({ cron: "0 * * * *", scheduledTime: Date.now() }, { WATCH_KEY: KEY }, ctx);
  expect(result).toBe("done");

  const checkIns = items("check_in");
  expect(checkIns.map((c) => c.status)).toEqual(["in_progress", "ok"]);
  const [open, final] = checkIns;
  expect(open).toMatchObject({
    monitor_slug: "kitdemo-api-cron",
    schedule: { crontab: "0 * * * *" },
    checkin_margin: 5,
    max_runtime: 10,
    timezone: "UTC",
    service: "worker-api",
    environment: "production",
  });
  expect(open?.check_in_id).toMatch(UUID);
  expect(final?.check_in_id).toBe(open?.check_in_id);
  expect(typeof final?.duration).toBe("number");
}, 15_000);

test("worker SDK cron: withMonitor keeps the final check-in through slow ingest without the kit wrapper", async () => {
  // Products that wrap with the SDK's own withWatch + withMonitor (no withKitWatch) kept the 2 s request flush
  // budget: when ingest answered slower, the Worker ended with the check-ins unsent and watch reported the daily
  // job as missed although the cron ran.
  delayMs = 2200;
  const scheduled = (_controller: unknown, _env: Env, ctx: KitContext) => {
    ctx.waitUntil(sdkWithMonitor("kitdemo-sdk-cron", async () => "swept", "17 3 * * *"));
  };
  const worker = sdkWithWatch(
    (env: Env) => ({ key: env.WATCH_KEY ?? "", host, release: "abc1234", environment: "production" }),
    { scheduled },
  );
  const { ctx, settled } = context();
  await worker.scheduled({ cron: "17 3 * * *", scheduledTime: Date.now() }, { WATCH_KEY: KEY }, ctx as never);
  await settled();
  const checkIns = items("check_in").filter((c) => c.monitor_slug === "kitdemo-sdk-cron");
  expect(checkIns.map((c) => c.status)).toEqual(["in_progress", "ok"]);
  expect(checkIns[1]?.check_in_id).toBe(checkIns[0]?.check_in_id);
}, 20_000);

test("worker: without a key nothing is sent and the handler still runs", async () => {
  const worker = withKitWatch(config, {
    fetch(_request: Request, _env: Env, ctx: KitContext) {
      capture("ignored");
      return new Response(kitWatch() === null && ctx.watch !== undefined ? "off" : "on");
    },
    scheduled: (_controller: unknown, _env: Env, ctx: KitContext) =>
      kitCron(ctx, { slug: "x", schedule: "0 * * * *" }, () => 7),
  });
  const { ctx, settled } = context();
  expect(await (await worker.fetch(new Request("https://api.kitdemo.test/"), {}, ctx)).text()).toBe("off");
  expect(await worker.scheduled({}, {}, ctx)).toBe(7);
  await settled();
  expect(recorded).toHaveLength(0);
  // A key without a host is off too: the kit entries never fall back to a host baked into the vendored SDK.
  expect(
    resolveKitWatch({ productId: "contract-app", key: "wk_test", environment: "production" }, "worker").enabled,
  ).toBe(false);
});

test("worker: a direct fetch without an execution context still runs the handler", async () => {
  const worker = withKitWatch(config, {
    fetch(_request: Request, _env: Env) {
      return new Response("handled");
    },
  });
  const response = await worker.fetch(new Request("https://api.kitdemo.test/"), {});
  expect(await response.text()).toBe("handled");
});

test("node: initKit, feedback and a monitored job", async () => {
  expect(node.initKit({ ...config({ WATCH_KEY: KEY }), service: "bot", sdk: { captureUnhandled: false } })).toBe(true);
  node.capture("user-2", "job_started", { queue: "mail" });
  // a money fact keeps its provider-derived uuid (a redelivered payment is stored once)
  const money = await node.moneyUuid("kitdemo", "stripe", "purchase_completed", "in_123");
  node.track("purchase_completed", { plan: "pro", amount_cents: 900, currency: "usd" }, "user-2", money);
  node.feedback({ kind: "thumbs", rating: 1, surface: "reply" }, "user-2");
  node.identify("user-2", { plan: "pro", email: "ada@example.com" }, { name: "Ada Lovelace" });
  node.identify({ distinctId: "user-3", anonDistinctId: "anon-3", properties: { plan: "team", first_name: "Ada" } });
  await node.kitMonitor({ slug: "kitdemo-bot-sweep", schedule: "30 3 * * *" }, async () => undefined);
  await node.shutdown(5000);

  expect(recorded.every((r) => r.path === "/v1/batch" && r.authorization === `Bearer ${KEY}`)).toBe(true);
  expect(items("event", "job_started")[0]).toMatchObject({
    distinct_id: "user-2",
    service: "bot",
    props: { product: "kitdemo" },
  });
  expect(items("event", "$feedback")[0]?.props).toMatchObject({ kind: "thumbs", rating: 1, surface: "reply" });
  expect(items("event", "purchase_completed")[0]?.uuid).toBe(money);
  expect(money).toBe(await node.moneyUuid("kitdemo", "stripe", "purchase_completed", "in_123"));
  expect(items("check_in").map((c) => c.status)).toEqual(["in_progress", "ok"]);
  // rule 5: the raw identify re-export scrubs person properties too
  expect(items("identify").find((it) => it.distinct_id === "user-3")?.$set).toEqual({ plan: "team" });
  expect(JSON.stringify(recorded)).not.toMatch(/ada@example\.com|Ada/);
});

test("production only: every other environment, a missing one and a non-production page origin send nothing", async () => {
  for (const environment of ["development", "test", "preview", "staging", "", undefined]) {
    const worker = withKitWatch(() => ({ productId: "kitdemo", key: KEY, host, environment }), {
      fetch(_request: Request, _env: Env, _ctx: KitContext) {
        kitTrack("signed_in", { method: "magic_link" }, "user-1");
        captureHandled(new Error("handled"), { where: "test" });
        capture("raw");
        throw new Error("unhandled");
      },
    });
    const { ctx, settled } = context();
    await expect(Promise.resolve().then(() => worker.fetch(new Request("https://x.test/"), {}, ctx))).rejects.toThrow();
    await settled();
    expect(node.initKit({ productId: "kitdemo", key: KEY, host, environment, sdk: { captureUnhandled: false } })).toBe(
      false,
    );
    node.track("signed_in", { method: "magic_link" }, "user-1");
    node.captureHandled(new Error("handled"), { where: "test" });
    await node.shutdown(1000);
  }
  expect(recorded).toHaveLength(0);

  const prod = { productId: "kitdemo", key: KEY, host: "https://watch-in.example.com", environment: "production" };
  const site = { productionOrigins: ["https://kitdemo.example"], testRunner: false };
  expect(resolveKitWatch(prod, "web", { ...site, origin: "https://kitdemo.example" }).enabled).toBe(true);
  for (const origin of ["http://localhost:5173", "https://pr-12.kitdemo.example", "https://staging.kitdemo.example"])
    expect(resolveKitWatch(prod, "web", { ...site, origin }).reason).toBe("page origin is not production");
  // Browser extension: its own pages (popup, options, side panel) run on the extension origin and record; a content
  // script runs on the visited site's origin, so the same config is off there (tracking.md rule 17).
  const ext = { productionOrigins: ["chrome-extension://abcdefghijklmnopabcdefghijklmnop"], testRunner: false };
  expect(
    resolveKitWatch(prod, "web", { ...ext, origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" }).enabled,
  ).toBe(true);
  expect(resolveKitWatch(prod, "web", { ...ext, origin: "https://news.example.com" }).reason).toBe(
    "page origin is not production",
  );
  // A test runner never reaches a real ingest, whatever the config says.
  expect(resolveKitWatch(prod, "worker").reason).toBe("test runner");
  expect(resolveKitWatch({ ...prod, environment: "development" }, "web", site).devLog).toBe(true);

  // Escape hatch: another project and its own key, never in production, never with the production key.
  const dev = { ...prod, environment: "preview", force: "kitdemo-pipeline", forceKey: "pk_pipeline" };
  expect(resolveKitWatch(dev, "worker", site)).toMatchObject({
    enabled: true,
    forced: true,
    key: "pk_pipeline",
    productId: "kitdemo-pipeline",
    environment: "preview",
  });
  expect(resolveKitWatch({ ...dev, forceKey: KEY }, "worker", site).enabled).toBe(false);
  expect(resolveKitWatch({ ...dev, force: "kitdemo" }, "worker", site).enabled).toBe(false);
  expect(resolveKitWatch({ ...dev, environment: "production" }, "worker", site).enabled).toBe(false);
});

test("typed core events, identity link and handled errors carry release, environment, product and user", async () => {
  expect(CORE_EVENT_NAMES).toEqual(coreEvents.events);
  expect([...BLOCKED_PROPS]).toEqual(coreEvents.blockedProps);
  interface Events extends CoreEvents {
    export_finished: { format: "pdf" | "csv"; pages: number };
  }
  const track: Track<Events> = kitTrack;
  // @ts-expect-error unknown event name
  const wrongName = () => track("export_finishd", { format: "pdf", pages: 1 });
  // @ts-expect-error wrong property type
  const wrongProp = () => track("export_finished", { format: "docx", pages: 1 });
  expect([wrongName, wrongProp]).toHaveLength(2);

  const worker = withKitWatch(config, {
    async fetch(_request: Request, _env: Env, _ctx: KitContext) {
      identifyUser("user-9", "anon-1", { plan: "pro", email: "ada@example.com" });
      identify("user-9", { plan: "pro", name: "Ada Lovelace", email: "ada@example.com" });
      track("signed_up", { method: "magic_link" });
      track("signed_in", { method: "magic_link" });
      track("checkout_started", { plan: "pro" });
      track("purchase_completed", { plan: "pro", amount_cents: 900, currency: "usd" });
      track("subscription_cancelled", { plan: "pro", reason: "too_expensive" });
      track("page_viewed", { path: "/pricing" });
      track("export_finished", { format: "pdf", pages: 3, ...({ email: "ada@example.com", note: "hi" } as object) });
      captureHandled(new RangeError("handled boom"), { where: "export", format: "pdf" });
      await withCapture({ where: "job" }, () => {
        throw new Error("job boom");
      }).catch(() => undefined);
      return new Response("ok");
    },
  });
  const { ctx, settled } = context();
  await worker.fetch(new Request("https://api.kitdemo.test/"), { WATCH_KEY: KEY }, ctx);
  await settled();

  expect(items("identify")[0]).toMatchObject({ distinct_id: "user-9", props: { $anon_distinct_id: "anon-1" } });
  expect(items("identify")[0]?.$set).toEqual({ plan: "pro" }); // person properties pass through, scrubbed
  const names = items("event").map((it) => it.name);
  for (const name of ["signed_up", "signed_in", "checkout_started", "purchase_completed", "subscription_cancelled"])
    expect(names).toContain(name);
  expect(items("event", "$pageview")[0]).toMatchObject({ distinct_id: "user-9", props: { path: "/pricing" } });
  expect(items("event", "purchase_completed")[0]?.props).toMatchObject({ plan: "pro", amount_cents: 900 });
  const exported = items("event", "export_finished")[0]?.props as Record<string, unknown>;
  expect(exported).toMatchObject({ format: "pdf", pages: 3 });
  expect("email" in exported || "note" in exported).toBe(false);
  expect(JSON.stringify(recorded)).not.toMatch(/ada@example\.com|Ada Lovelace/);

  const [handled, job] = items("error");
  expect(handled).toMatchObject({ release: "abc1234", environment: "production", distinct_id: "user-9" });
  expect(handled?.tags).toMatchObject({ product: "kitdemo", where: "export", format: "pdf", handled: "true" });
  expect(lastException(handled)).toMatchObject({ type: "RangeError", value: "handled boom" });
  expect(
    (lastException(handled) as { stacktrace?: { frames?: unknown[] } }).stacktrace?.frames?.length,
  ).toBeGreaterThan(0);
  expect(job?.tags).toMatchObject({ where: "job" });
});

// In the kit repository the server is services/watch; a product carries only the client, so this test is skipped there.
const normalizer = join(import.meta.dir, "../../../services/watch/server/src/normalize.ts");

test.skipIf(!existsSync(normalizer))("the real watch server normaliser accepts the recorded batches", async () => {
  const worker = withKitWatch(config, {
    fetch(_request: Request, _env: Env, _ctx: KitContext) {
      capture("signup_completed", { plan: "pro" }, "user-1");
      feedback({ kind: "thumbs", rating: -1 }, "user-1");
      captureException(new Error("boom"));
      return new Response("ok");
    },
    scheduled: (_controller: unknown, _env: Env, ctx: KitContext) =>
      kitCron(ctx, { slug: "kitdemo-api-cron", schedule: "0 * * * *" }, () => undefined),
  });
  const first = context();
  await worker.fetch(new Request("https://api.kitdemo.test/"), { WATCH_KEY: KEY }, first.ctx);
  await first.settled();
  await worker.scheduled({ cron: "0 * * * *" }, { WATCH_KEY: KEY }, context().ctx);

  const { fromV1 } = (await import(normalizer)) as { fromV1(body: unknown, receivedAt: number): { kind: string }[] };
  const kinds = recorded.flatMap((r) => fromV1(r.batch, Date.now())).map((it) => it.kind);
  expect(kinds.filter((k) => k === "skip")).toHaveLength(0);
  expect(kinds.sort()).toEqual(["check_in", "check_in", "error", "event", "event"]);
});

test("browser: identify, setPersonProperties and capture's $set drop email, name and free text (rule 5)", () => {
  const calls: unknown[][] = [];
  const w = browserWatch as unknown as Record<string, (...a: unknown[]) => unknown>;
  const saved = { identify: w.identify, setPersonProperties: w.setPersonProperties, capture: w.capture };
  for (const k of Object.keys(saved)) w[k] = (...a: unknown[]) => void calls.push([k, ...a]);
  try {
    browser.identify("user-1", { plan: "pro", email: "ada@example.com", name: "Ada" }, { first_name: "Ada", src: "x" });
    browser.setPersonProperties({ phone: "+1 555", tier: 2 });
    browser.capture("plan_changed", { plan: "pro" }, { $set: { username: "ada", plan: "pro" } });
  } finally {
    Object.assign(w, saved);
  }
  expect(calls).toEqual([
    ["identify", "user-1", { plan: "pro" }, { src: "x" }],
    ["setPersonProperties", { tier: 2 }, undefined],
    ["capture", "plan_changed", { plan: "pro" }, { $set: { plan: "pro" }, $set_once: undefined }],
  ]);
});

test("browser: every support chat open (window event of kit/core/support-chat) is sent as support_chat_opened", () => {
  const calls: unknown[][] = [];
  const w = browserWatch as unknown as Record<string, (...a: unknown[]) => unknown>;
  const saved = { init: w.init, register: w.register, setTag: w.setTag, capture: w.capture };
  for (const k of Object.keys(saved)) w[k] = (...a: unknown[]) => void calls.push([k, ...a]);
  const g = globalThis as { window?: unknown };
  const page = Object.assign(new EventTarget(), { location: { origin: "https://kitdemo.test" } });
  g.window = page;
  try {
    browser.resetKitForTests();
    browser.initKit({
      productId: "kitdemo",
      key: KEY,
      host,
      environment: "production",
      productionOrigins: ["https://kitdemo.test"],
    });
    page.dispatchEvent(new CustomEvent("kit-support-chat:opened", { detail: { returning: true } }));
    page.dispatchEvent(new CustomEvent("kit-support-chat:opened", { detail: null }));
    browser.resetKitForTests();
    page.dispatchEvent(new CustomEvent("kit-support-chat:opened"));
  } finally {
    Object.assign(w, saved);
    delete g.window;
  }
  expect(calls.filter((c) => c[0] === "capture")).toEqual([
    ["capture", "support_chat_opened", { returning: true }],
    ["capture", "support_chat_opened", { returning: false }],
  ]);
  expect(browser.SUPPORT_CHAT_OPENED).toBe("kit-support-chat:opened");
});

test("browser: initKit starts on a window without DOM events (product test stubs) and skips chat-open counting", () => {
  const calls: unknown[][] = [];
  const w = browserWatch as unknown as Record<string, (...a: unknown[]) => unknown>;
  const saved = { init: w.init, register: w.register, setTag: w.setTag, capture: w.capture };
  for (const k of Object.keys(saved)) w[k] = (...a: unknown[]) => void calls.push([k, ...a]);
  const g = globalThis as { window?: unknown };
  g.window = { location: { origin: "https://kitdemo.test" } };
  try {
    browser.resetKitForTests();
    const started = browser.initKit({
      productId: "kitdemo",
      key: KEY,
      host,
      environment: "production",
      productionOrigins: ["https://kitdemo.test"],
    });
    expect(started).not.toBeNull();
    browser.resetKitForTests();
  } finally {
    Object.assign(w, saved);
    delete g.window;
  }
  expect(calls.map((c) => c[0])).toEqual(["init", "register", "setTag"]);
});

test("worker: a request's x-watch-id labels its events and errors until a user is identified", async () => {
  const worker = withKitWatch(config, {
    fetch(request: Request, _env: Env, _ctx: KitContext) {
      capture("note_created", {});
      captureException(new Error("anon boom"));
      if (new URL(request.url).pathname === "/signed-in") {
        identifyUser("user-9");
        capture("note_shared", {});
      }
      return new Response("ok");
    },
  });
  const headers = { [WATCH_ID_HEADER]: "anon-0193abcd", [WATCH_SESSION_HEADER]: "0193-session" };
  for (const path of ["/anon", "/signed-in"]) {
    const { ctx, settled } = context();
    await worker.fetch?.(new Request(`https://api.kitdemo.test${path}`, { headers }), { WATCH_KEY: KEY }, ctx);
    await settled();
  }
  expect(items("event", "note_created").map((it) => it.distinct_id)).toEqual(["anon-0193abcd", "anon-0193abcd"]);
  expect(items("event", "note_shared").map((it) => it.distinct_id)).toEqual(["user-9"]);
  const errors = items("error");
  expect(errors.map((it) => it.distinct_id)).toEqual(["anon-0193abcd", "anon-0193abcd"]);
  expect(errors.map((it) => (it.tags as Record<string, unknown>)?.session_id)).toEqual([
    "0193-session",
    "0193-session",
  ]);
});

test("worker: malformed or missing watch headers are ignored", () => {
  const read = (h: Record<string, string>) => watchIdsFrom(new Headers(h));
  expect(read({})).toEqual({});
  expect(read({ [WATCH_ID_HEADER]: "a b<script>", [WATCH_SESSION_HEADER]: "x".repeat(200) })).toEqual({});
  expect(read({ [WATCH_ID_HEADER]: " 0193-ab_c.d:e ", [WATCH_SESSION_HEADER]: "s1" })).toEqual({
    distinctId: "0193-ab_c.d:e",
    sessionId: "s1",
  });
});

test("browser: watchHeaders carries the anonymous id and session, nothing when off or opted out", () => {
  const w = browserWatch as unknown as Record<string, (...a: unknown[]) => unknown>;
  const saved = {
    init: w.init,
    register: w.register,
    setTag: w.setTag,
    get_distinct_id: w.get_distinct_id,
    getSessionId: w.getSessionId,
    hasOptedOut: w.hasOptedOut,
  };
  let optedOut = false;
  Object.assign(w, {
    init: () => {},
    register: () => {},
    setTag: () => {},
    get_distinct_id: () => "anon-1",
    getSessionId: () => "sess-1",
    hasOptedOut: () => optedOut,
  });
  const g = globalThis as { window?: unknown };
  g.window = { location: { origin: "https://kitdemo.test" } };
  try {
    browser.resetKitForTests();
    expect(browser.watchHeaders()).toEqual({});
    browser.initKit({
      productId: "kitdemo",
      key: KEY,
      host,
      environment: "production",
      productionOrigins: ["https://kitdemo.test"],
    });
    expect(browser.watchHeaders()).toEqual({ "x-watch-id": "anon-1", "x-watch-session": "sess-1" });
    optedOut = true;
    expect(browser.watchHeaders()).toEqual({});
  } finally {
    browser.resetKitForTests();
    Object.assign(w, saved);
    delete g.window;
  }
});
