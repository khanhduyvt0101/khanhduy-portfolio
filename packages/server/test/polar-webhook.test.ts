import { env } from "cloudflare:workers";
import { beforeEach, expect, test, vi } from "vitest";
import { cashbook } from "~/lib/cashbook.ts";
import { createApp } from "~/lib/create-app.ts";

/** Standard Webhooks signing (what the provider sends): base64 HMAC-SHA256 of `${id}.${timestamp}.${body}`. */
async function sign(signingValue: string, id: string, timestamp: string, body: string) {
  const keyBytes = Uint8Array.from(atob(signingValue.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(signature)))}`;
}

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

const signingValue = `whsec_${btoa("fixture-webhook-value")}`;
const body = JSON.stringify({ type: "something.new", timestamp: new Date().toISOString(), data: {} });
const id = "msg_1";
const timestamp = String(Math.floor(Date.now() / 1000));
const post = (headers: Record<string, string>, payload = body) =>
  createApp().request("/api/webhooks/polar", { method: "POST", headers, body: payload });

beforeEach(() => {
  Object.assign(env, { POLAR_WEBHOOK_SECRET: signingValue });
});

test("a correctly signed event is accepted (an event type this app does not handle is acknowledged)", async () => {
  const response = await post({
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": await sign(signingValue, id, timestamp, body),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, ignored: true });
});

test("a tampered body, a wrong signing value and an unsigned request are refused with 403", async () => {
  const headers = { "webhook-id": id, "webhook-timestamp": timestamp };
  const valid = await sign(signingValue, id, timestamp, body);
  expect((await post({ ...headers, "webhook-signature": valid }, `${body} `)).status).toBe(403);
  const other = await sign(`whsec_${btoa("another-value")}`, id, timestamp, body);
  expect((await post({ ...headers, "webhook-signature": other })).status).toBe(403);
  expect((await post({})).status).toBe(403);
});

test("without a configured signing value the route fails closed", async () => {
  Reflect.deleteProperty(env, "POLAR_WEBHOOK_SECRET");
  expect((await post({})).status).toBe(500);
});

test("MCP install: checkout -> pending -> signed order.paid -> active; replay is idempotent; refund -> expired", async () => {
  // Sandbox (the test environment's provider): the order is test money, never booked as revenue.
  const revenue = vi.spyOn(cashbook(), "recordRevenue").mockResolvedValue(undefined as never);
  const install = { "x-install-id": crypto.randomUUID(), authorization: `Bearer ${"s".repeat(43)}` };
  const app = createApp();
  const licence = async () => (await app.request("/api/mcp/license", { headers: install })).json();
  const signed = async (payload: object, msg: string) => {
    const raw = JSON.stringify(payload);
    const headers = { "webhook-id": msg, "webhook-timestamp": timestamp };
    return post({ ...headers, "webhook-signature": await sign(signingValue, msg, timestamp, raw) }, raw);
  };

  expect(await licence()).toEqual({
    status: "free",
    plan: null,
    expires_at: null,
    plans: [{ id: "pro", title: "Pro", price: "$9 / month" }],
  });
  const wrongSecret = { ...install, authorization: `Bearer ${"x".repeat(43)}` };
  expect((await app.request("/api/mcp/license", { headers: wrongSecret })).status).toBe(401);
  expect((await app.request("/api/mcp/license")).status).toBe(401);

  const checkout = await app.request("/api/mcp/checkout", {
    method: "POST",
    headers: { ...install, "content-type": "application/json" },
    body: JSON.stringify({ plan: "pro" }),
  });
  expect(await checkout.json()).toEqual({ url: "https://sandbox.polar.test/c/chk_1" });
  expect(checkouts[0]?.metadata).toEqual({ plan: "pro", install_id: install["x-install-id"] });
  expect(await licence()).toMatchObject({ status: "pending", plan: null });

  const order = {
    id: "ord_1",
    total_amount: 900,
    currency: "usd",
    created_at: new Date().toISOString(),
    product_id: "prod_pro_fixture",
    checkout_id: "chk_1",
    customer: { external_id: null },
    metadata: { plan: "pro", install_id: install["x-install-id"] },
  };
  const paid = { type: "order.paid", timestamp: new Date().toISOString(), data: order };
  expect(await (await signed(paid, "msg_paid")).json()).toEqual({ ok: true, result: "stored" });
  expect(await licence()).toMatchObject({ status: "active", plan: "pro" });
  expect((await signed(paid, "msg_paid")).status).toBe(200);
  expect(await licence()).toMatchObject({ status: "active", plan: "pro" });

  const refundedOrder = { ...order, refunded_amount: 900, modified_at: new Date().toISOString() };
  const refund = { type: "order.refunded", timestamp: new Date().toISOString(), data: refundedOrder };
  expect(await (await signed(refund, "msg_refund")).json()).toEqual({ ok: true, result: "refunded" });
  expect(await licence()).toMatchObject({ status: "expired", plan: "pro" });
  // A late replay of the paid event does not revive a refunded order.
  await signed(paid, "msg_paid");
  expect(await licence()).toMatchObject({ status: "expired" });
  expect(revenue).not.toHaveBeenCalled();
});

test("money: with the live provider the sale and the refund are booked in cashbook once each", async () => {
  Object.assign(env, { POLAR_SERVER: "production" });
  const revenue = vi.spyOn(cashbook(), "recordRevenue").mockResolvedValue(undefined as never);
  const install = { "x-install-id": crypto.randomUUID(), authorization: `Bearer ${"s".repeat(43)}` };
  const app = createApp();
  await app.request("/api/mcp/checkout", {
    method: "POST",
    headers: { ...install, "content-type": "application/json" },
    body: JSON.stringify({ plan: "pro" }),
  });
  const signed = async (payload: object, msg: string) => {
    const raw = JSON.stringify(payload);
    const headers = { "webhook-id": msg, "webhook-timestamp": timestamp };
    return post({ ...headers, "webhook-signature": await sign(signingValue, msg, timestamp, raw) }, raw);
  };
  const order = {
    id: "ord_live",
    total_amount: 900,
    currency: "usd",
    created_at: new Date().toISOString(),
    product_id: "prod_pro_fixture",
    checkout_id: "chk_live",
    customer: { external_id: null },
    metadata: { plan: "pro", install_id: install["x-install-id"] },
  };
  await signed({ type: "order.paid", timestamp: new Date().toISOString(), data: order }, "msg_live_paid");
  const refunded = { ...order, refunded_amount: 900, modified_at: new Date().toISOString() };
  await signed({ type: "order.refunded", timestamp: new Date().toISOString(), data: refunded }, "msg_live_refund");
  expect(revenue.mock.calls.map(([entry]) => [entry.id, entry.amountMinor, entry.refund ?? false])).toEqual([
    ["ord_live", 900, false],
    ["ord_live", 900, true],
  ]);
});
