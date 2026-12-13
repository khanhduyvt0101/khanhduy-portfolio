import { touchProps } from "@khanhduy-portfolio/util/attribution";
import { env } from "cloudflare:workers";
import { webhooks } from "@polar-sh/sdk/2026-10";
import { orderTouches, saveTouches, timeToBuy } from "./attribution.ts";
import { cashbook } from "./cashbook.ts";
import { activateInstall, endInstall, installIdOf } from "./mcp-install.ts";
import { planForProduct } from "./polar.ts";
import { recordPaidOrder, recordRefund } from "./record-order.ts";
import { captureHandled, track } from "./telemetry.ts";

/**
 * Books a sale or refund in cashbook, only for the live provider: a sandbox order is test money and is never
 * revenue, whatever environment receives it (entries carry `APP_ENV`, so a production Worker pointed at the sandbox
 * would book it as production revenue).
 */
async function bookRevenue(entry: Parameters<ReturnType<typeof cashbook>["recordRevenue"]>[0]): Promise<void> {
  if (env.POLAR_SERVER === "production") await cashbook().recordRevenue(entry);
}

/**
 * `POST /api/webhooks/polar` (Standard Webhooks signature, verified by the SDK against the raw body). Handles
 * `order.paid` and `order.refunded` (an order whose metadata names an MCP install also activates or ends that
 * install, lib/mcp-install.ts) and `subscription.revoked` (ends the install); every other verified event is
 * acknowledged and ignored. Both also write one
 * revenue entry to the cashbook (gross, idempotent on the order id; a no-op while the server does not take revenue). An invalid signature
 * is a `webhook_rejected` event, not an exception (probes and misconfigured retries are expected). A handler failure
 * answers 500 so the provider retries.
 */
export async function polarWebhook(request: Request): Promise<Response> {
  if (!env.POLAR_WEBHOOK_SECRET) {
    captureHandled(new Error("POLAR_WEBHOOK_SECRET is not set"), { where: "polar_webhook" });
    return new Response("Webhook not configured", { status: 500 });
  }
  const raw = await request.text();
  let event: Awaited<ReturnType<typeof webhooks.validateEvent>>;
  try {
    event = await webhooks.validateEvent(
      raw,
      {
        "webhook-id": request.headers.get("webhook-id") ?? "",
        "webhook-timestamp": request.headers.get("webhook-timestamp") ?? "",
        "webhook-signature": request.headers.get("webhook-signature") ?? "",
      },
      env.POLAR_WEBHOOK_SECRET,
    );
  } catch (error) {
    if (error instanceof webhooks.PolarWebhookVerificationError) {
      track("webhook_rejected", { provider: "polar", reason: "bad_signature" });
      return new Response("Invalid signature", { status: 403 });
    }
    if (error instanceof webhooks.PolarWebhookUnknownTypeError) return Response.json({ ok: true, ignored: true });
    track("webhook_rejected", { provider: "polar", reason: "invalid_payload" });
    return new Response("Invalid payload", { status: 400 });
  }

  track("webhook_received", { provider: "polar", event_type: event.type });
  try {
    if (event.type === "order.paid") {
      const order = event.data;
      const result = await recordPaidOrder({
        id: order.id,
        userId: order.customer.external_id ?? null,
        productId: order.product_id ?? null,
        amountCents: order.total_amount,
        currency: order.currency,
      });
      const installId = installIdOf(order.metadata);
      const plan = order.product_id ? planForProduct(order.product_id) : null;
      const activated = installId && plan ? await activateInstall(installId, order.id, plan) : false;
      if (result.stored || activated) {
        // Where the buyer came from (lib/attribution.ts): the checkout metadata, else the user's sign-up touches.
        const userId = order.customer.external_id ?? null;
        const { touches, origin } = await orderTouches(order.metadata, userId);
        await saveTouches(`order:${order.id}`, touches, origin);
        const timing = await timeToBuy(touches, userId, new Date(order.created_at));
        track(
          "purchase_completed",
          {
            plan: plan ?? "",
            amount_cents: order.total_amount,
            currency: order.currency,
            order_id: order.id,
            ...touchProps(touches),
            ...timing,
          },
          order.customer.external_id ?? undefined,
        );
        await bookRevenue({
          id: order.id,
          amountMinor: order.total_amount,
          currency: order.currency,
          vendor: "polar",
          occurredAt: order.created_at,
        });
      }
      return Response.json({ ok: true, result: result.stored || activated ? "stored" : result.reason });
    }
    if (event.type === "order.refunded") {
      const refunded = await recordRefund(event.data.id);
      const installId = installIdOf(event.data.metadata);
      const ended = installId ? await endInstall(installId, "refunded", event.data.id) : undefined;
      track("order_refunded", { order_id: event.data.id }, refunded?.userId);
      if (refunded || ended) {
        const plan = refunded?.plan ?? ended?.plan ?? "";
        track("subscription_cancelled", { plan, reason: "refunded" }, refunded?.userId);
        // One refund entry per order (the id is the order's): a second partial refund of it is not booked again.
        await bookRevenue({
          id: event.data.id,
          amountMinor: event.data.refunded_amount,
          currency: event.data.currency,
          vendor: "polar",
          occurredAt: event.data.modified_at ?? new Date(),
          refund: true,
        });
      }
      return Response.json({ ok: true, result: "refunded" });
    }
    if (event.type === "subscription.revoked") {
      const installId = installIdOf(event.data.metadata);
      const ended = installId ? await endInstall(installId, "canceled") : undefined;
      return Response.json({ ok: true, result: ended ? "canceled" : "ignored" });
    }
    return Response.json({ ok: true, ignored: true });
  } catch (error) {
    captureHandled(error, { where: "polar_webhook", event_type: event.type });
    return new Response("Webhook processing failed", { status: 500 });
  }
}
