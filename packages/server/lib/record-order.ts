import type { PaidPlanId } from "@khanhduy-portfolio/util/plans";
import { eq } from "drizzle-orm";
import { getDb } from "./get-db.ts";
import { planForProduct } from "./polar.ts";
import { billingOrder, user } from "./schema.ts";

export interface PaidOrder {
  id: string;
  /** Our user id (the customer's external id set at checkout). */
  userId: string | null;
  productId: string | null;
  amountCents: number;
  currency: string;
}

/**
 * Records a paid order. Idempotent on the order id (webhooks are retried). Returns why nothing was stored when the
 * order is not ours to store: no user id, an unknown user, or a product this app does not sell.
 */
export async function recordPaidOrder(
  order: PaidOrder,
): Promise<{ stored: true; plan: PaidPlanId } | { stored: false; reason: "no_user" | "unknown_product" }> {
  const plan = order.productId ? planForProduct(order.productId) : null;
  if (!plan || !order.productId) return { stored: false, reason: "unknown_product" };
  if (!order.userId) return { stored: false, reason: "no_user" };
  const db = getDb();
  const owner = await db.select({ id: user.id }).from(user).where(eq(user.id, order.userId)).limit(1);
  if (owner.length === 0) return { stored: false, reason: "no_user" };
  await db
    .insert(billingOrder)
    .values({
      id: order.id,
      userId: order.userId,
      plan,
      productId: order.productId,
      amountCents: order.amountCents,
      currency: order.currency,
      status: "paid",
    })
    .onConflictDoNothing();
  return { stored: true, plan };
}

/** Marks an order refunded: the plan it granted ends. */
export async function recordRefund(orderId: string): Promise<{ userId: string; plan: string } | undefined> {
  const rows = await getDb()
    .update(billingOrder)
    .set({ status: "refunded" })
    .where(eq(billingOrder.id, orderId))
    .returning({ userId: billingOrder.userId, plan: billingOrder.plan });
  return rows[0];
}
