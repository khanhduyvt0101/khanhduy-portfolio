import type { SessionUser } from "@khanhduy-portfolio/util/api";
import { and, eq } from "drizzle-orm";
import { getAuth } from "./create-auth.ts";
import { getDb } from "./get-db.ts";
import { billingOrder } from "./schema.ts";
import { identifyUser } from "./telemetry.ts";

/** The signed-in user of a request (session cookie), with the plan their paid orders grant; null when signed out. */
export async function sessionUser(headers: Headers): Promise<SessionUser | null> {
  const result = await getAuth().api.getSession({ headers });
  if (!result) return null;
  const paid = await getDb()
    .select({ plan: billingOrder.plan })
    .from(billingOrder)
    .where(and(eq(billingOrder.userId, result.user.id), eq(billingOrder.status, "paid")))
    .limit(1);
  // Identity rule: this invocation's errors and events carry the same user id the apps identify with.
  identifyUser(result.user.id);
  return {
    id: result.user.id,
    email: result.user.email,
    name: result.user.name,
    plan: paid.length > 0 ? "pro" : "free",
  };
}
