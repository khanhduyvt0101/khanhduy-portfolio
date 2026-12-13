import type { SessionUser } from "@khanhduy-portfolio/util/api";
import { type Touches, touchMetadata, withTouchParam } from "@khanhduy-portfolio/util/attribution";
import type { PaidPlanId } from "@khanhduy-portfolio/util/plans";
import { env } from "cloudflare:workers";
import { polar, productIds } from "./polar.ts";

/**
 * Opens a hosted checkout for the signed-in user. The user id becomes the customer's external id, so the
 * `order.paid` webhook maps the order back to the account. Access is granted by that webhook, never by the
 * redirect to `success_url`. Both touches ride in the metadata (`first_touch_*`, `last_touch_*`) to the webhook,
 * which stores them on the order and on `purchase_completed`; `success_url` carries them too (`kt`), so the website
 * restores missing touch cookies on return (`carryResponse`). With Stripe instead: `client_reference_id` = user id and
 * the same `metadata` keys.
 */
export async function createCheckout(
  user: SessionUser,
  plan: PaidPlanId,
  touches: Touches = {},
): Promise<{ url: string }> {
  const product = productIds()[plan];
  if (!product) throw new Error(`No product configured for plan ${plan}`);
  const checkout = await polar().checkouts.create({
    products: [product],
    success_url: withTouchParam(`${env.WEBSITE_URL}/account?upgraded=1`, touches),
    return_url: `${env.WEBSITE_URL}/pricing`,
    customer_email: user.email,
    external_customer_id: user.id,
    metadata: { plan, ...touchMetadata(touches) },
  });
  return { url: checkout.url };
}
