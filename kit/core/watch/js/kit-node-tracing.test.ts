/**
 * Request tracing of the Bun / Node kit entry (`@kit/watch/kit/node`): `traceRequest` sends one SERVER span per
 * request to `/v1/traces` (OTLP JSON) from the same production-only config as errors, `setRequestUser` names the
 * request's user on its span and its errors, and nothing is traced when telemetry or `traces` is off.
 */
import { afterAll, beforeEach, expect, test } from "bun:test";
import * as node from "./kit/node.ts";

type Attr = { key: string; value: Record<string, unknown> };
type OtlpSpan = {
  traceId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  attributes: Attr[];
  status: { code: number };
};
type Item = Record<string, unknown> & { type: string };
const recorded: { path: string; body: Record<string, unknown> }[] = [];

const ingest = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const raw = new Uint8Array(await request.arrayBuffer());
    const bytes = request.headers.get("content-encoding") === "gzip" ? Bun.gunzipSync(raw) : raw;
    recorded.push({ path: new URL(request.url).pathname, body: JSON.parse(new TextDecoder().decode(bytes)) });
    return Response.json({ ok: true });
  },
});
const host = `http://127.0.0.1:${ingest.port}`;
afterAll(() => ingest.stop(true));
beforeEach(() => {
  recorded.length = 0;
});

const config = (environment: string, traces = true) => ({
  productId: "kitdemo",
  key: "pk_test_tracing",
  host,
  release: "abc1234",
  environment,
  service: "api",
  traces,
  sdk: { captureUnhandled: false },
});
const spans = (): OtlpSpan[] =>
  recorded
    .filter((r) => r.path === "/v1/traces")
    .flatMap((r) => (r.body.resourceSpans as { scopeSpans: { spans: OtlpSpan[] }[] }[]) ?? [])
    .flatMap((rs) => rs.scopeSpans.flatMap((s) => s.spans));
const attr = (span: OtlpSpan | undefined, key: string) => {
  const v = span?.attributes.find((a) => a.key === key)?.value;
  return v ? Object.values(v)[0] : undefined;
};
const errors = (): Item[] =>
  recorded
    .filter((r) => r.path === "/v1/batch")
    .flatMap((r) => r.body.items as Item[])
    .filter((it) => it.type === "error");

const PARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

test("node: traceRequest sends a SERVER span on the caller's trace, setRequestUser names span and error", async () => {
  expect(node.initKit(config("production"))).toBe(true);
  expect(node.kitTracer()).not.toBeNull();
  const handler = node.wrapHandler((req: Request) =>
    node.traceRequest(
      { method: req.method, traceparent: req.headers.get("traceparent"), user: "anon-1" },
      "/rooms/:code",
      async () => {
        node.setRequestUser("user-7");
        node.captureException(new Error("handled in request"));
        return new Response("fail", { status: 503 });
      },
    ),
  );
  const res = await handler(new Request("https://api.kitdemo.test/rooms/ABC", { headers: { traceparent: PARENT } }));
  expect(res?.status).toBe(503);
  await node.traceRequest({ method: "GET" }, "/ok", async (span) => {
    span.setAttribute("room.count", 2);
    return { status: 200 };
  });
  await expect(
    node.traceRequest({ method: "POST" }, "/boom", async () => {
      throw new Error("thrown");
    }),
  ).rejects.toThrow("thrown");
  // Interval schedules (process timers) keep the SDK monitor: the kit re-exports it.
  await node.withMonitor("kitdemo-api-purge", async () => undefined, { interval: 6, unit: "hour" });
  await node.shutdown(5000);

  const [failed, ok, thrown] = spans();
  expect(failed).toMatchObject({ name: "GET /rooms/:code", kind: 2, traceId: "0af7651916cd43dd8448eb211c80319c" });
  expect(failed?.parentSpanId).toBe("b7ad6b7169203331");
  expect(failed?.status.code).toBe(2);
  expect(attr(failed, "http.route")).toBe("/rooms/:code");
  expect(attr(failed, "http.response.status_code")).toBe(503);
  expect(attr(failed, "user.id")).toBe("user-7");
  expect(ok?.status.code).toBe(1);
  expect(ok?.parentSpanId).toBeUndefined();
  expect(attr(ok, "room.count")).toBe(2);
  expect(thrown?.status.code).toBe(2);
  // The request's error belongs to the signed-in user, as its span does.
  expect(errors()[0]).toMatchObject({ distinct_id: "user-7" });
  const checkIns = recorded.flatMap((r) => (r.path === "/v1/batch" ? (r.body.items as Item[]) : []));
  expect(checkIns.filter((it) => it.type === "check_in").map((c) => c.status)).toEqual(["in_progress", "ok"]);
});

test("node: no tracer and no spans when telemetry is off or traces are not asked for", async () => {
  for (const [environment, traces] of [
    ["preview", true],
    ["development", true],
    ["production", false],
  ] as const) {
    node.initKit(config(environment, traces));
    expect(node.kitTracer()).toBeNull();
    const res = await node.traceRequest({ method: "GET", traceparent: PARENT }, "/x", async (span) => {
      span.setUser("user-1");
      node.setRequestUser("user-1");
      return { status: 500 };
    });
    expect(res.status).toBe(500);
    await node.shutdown(1000);
  }
  expect(spans()).toHaveLength(0);
});
