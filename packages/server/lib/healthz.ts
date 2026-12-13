import type { Health } from "@khanhduy-portfolio/util/api";
import { product } from "@khanhduy-portfolio/util/product";
import { env } from "cloudflare:workers";
import { sql } from "drizzle-orm";
import { getDb } from "./get-db.ts";

/**
 * `GET /healthz`: is D1 reachable? 200 or 503, never cached. `version` is the Worker version id answering, which
 * the deploy script polls for instead of sleeping, and pins with a version override during a gradual rollout.
 */
export async function healthz(): Promise<Response> {
  let d1 = true;
  try {
    await getDb().run(sql`select 1`);
  } catch {
    d1 = false;
  }
  const body: Health = {
    ok: d1,
    product: product.id,
    env: env.APP_ENV,
    version: env.CF_VERSION_METADATA?.id ?? "",
    release: env.APP_RELEASE,
    checks: { d1 },
  };
  return Response.json(body, { status: d1 ? 200 : 503, headers: { "cache-control": "no-store" } });
}
