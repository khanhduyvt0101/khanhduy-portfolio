import type { McpLicense } from "@khanhduy-portfolio/util/api";
import { formatPrice, type PaidPlanId, plans } from "@khanhduy-portfolio/util/plans";
import { env } from "cloudflare:workers";
import { and, eq, ne, sql } from "drizzle-orm";
import { getDb } from "./get-db.ts";
import { polar, productIds } from "./polar.ts";
import { mcpInstall } from "./schema.ts";

/**
 * Install-bound licence for the product's MCP server (`kit/core/mcp`, routes `/api/mcp/*`). An install sends
 * `X-Install-Id` (UUID) and `Authorization: Bearer <secret>`; the first call registers it with a SHA-256 hash of
 * the secret, later calls must match. Checkout puts the install id in the order metadata and the payment webhook
 * activates the install (no key to paste, no account needed).
 */
export type McpInstall = typeof mcpInstall.$inferSelect;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The calling install (registered on first contact), or null when the headers are missing or the secret differs. */
export async function authInstall(headers: Headers): Promise<McpInstall | null> {
  const installId = headers.get("x-install-id") ?? "";
  const secret = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1] ?? "";
  if (!UUID.test(installId) || secret.length < 32) return null;
  const secretHash = await sha256(secret);
  const db = getDb();
  await db.insert(mcpInstall).values({ installId, secretHash }).onConflictDoNothing();
  const [row] = await db.select().from(mcpInstall).where(eq(mcpInstall.installId, installId)).limit(1);
  return row && row.secretHash === secretHash ? row : null;
}

/** Paid plans for sale now: in the catalogue and with a payment product configured for this environment. */
function plansForSale(): McpLicense["plans"] {
  const ids = productIds();
  return plans
    .filter((plan) => plan.priceCents > 0 && ids[plan.id as PaidPlanId])
    .map((plan) => ({
      id: plan.id,
      title: plan.name,
      price:
        plan.interval === "once" ? formatPrice(plan.priceCents) : `${formatPrice(plan.priceCents)} / ${plan.interval}`,
    }));
}

/** The licence answer of the contract: canceled and refunded installs read `expired`. */
export function licenseOf(install: McpInstall): McpLicense {
  const { status } = install;
  return {
    status: status === "canceled" || status === "refunded" ? "expired" : status,
    plan: install.plan,
    expires_at: null,
    plans: plansForSale(),
  };
}

/** Opens a hosted checkout bound to the install (payment sandbox outside production) and marks it pending. */
export async function createInstallCheckout(install: McpInstall, plan: PaidPlanId): Promise<{ url: string }> {
  const product = productIds()[plan];
  if (!product) throw new Error(`No product configured for plan ${plan}`);
  const checkout = await polar().checkouts.create({
    products: [product],
    success_url: `${env.WEBSITE_URL}/?checkout=done`,
    metadata: { plan, install_id: install.installId },
  });
  // An active install stays active (a second purchase must not hide the current licence).
  await getDb()
    .update(mcpInstall)
    .set({
      status: sql`case when ${mcpInstall.status} = 'active' then 'active' else 'pending' end`,
      checkoutId: checkout.id,
      updatedAt: new Date(),
    })
    .where(eq(mcpInstall.installId, install.installId));
  return { url: checkout.url };
}

/** The install id a checkout put in the order or subscription metadata, if any. */
export function installIdOf(metadata: Record<string, unknown> | null | undefined): string | null {
  const id = metadata?.install_id;
  return typeof id === "string" && UUID.test(id) ? id : null;
}

/**
 * Paid order for an install: active with its plan. Idempotent; a replayed `order.paid` does not revive an order
 * that was refunded since. Returns false when the install is unknown or the replay was refused.
 */
export async function activateInstall(installId: string, orderId: string, plan: PaidPlanId): Promise<boolean> {
  const rows = await getDb()
    .update(mcpInstall)
    .set({ status: "active", plan, orderId, updatedAt: new Date() })
    .where(
      and(
        eq(mcpInstall.installId, installId),
        sql`not (${mcpInstall.orderId} is ${orderId} and ${mcpInstall.status} in ('refunded', 'canceled'))`,
      ),
    )
    .returning({ installId: mcpInstall.installId });
  return rows.length > 0;
}

/** Refund (of the order that activated it) or revoked subscription: the licence ends. Idempotent. */
export async function endInstall(
  installId: string,
  status: "refunded" | "canceled",
  orderId?: string,
): Promise<{ plan: string | null } | undefined> {
  const rows = await getDb()
    .update(mcpInstall)
    .set({ status, updatedAt: new Date() })
    .where(
      and(
        eq(mcpInstall.installId, installId),
        orderId ? eq(mcpInstall.orderId, orderId) : ne(mcpInstall.status, "free"),
      ),
    )
    .returning({ plan: mcpInstall.plan });
  return rows[0];
}
