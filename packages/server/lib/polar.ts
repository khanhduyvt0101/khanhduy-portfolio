import type { PaidPlanId } from "@khanhduy-portfolio/util/plans";
import { env } from "cloudflare:workers";
import { createPolar, type Polar } from "@polar-sh/sdk/2026-10";
import type { LicenseRelayConfig } from "./license-keys.ts";

// API version pin: the versioned import sends this version on every request, and the webhook endpoint at the
// provider must name the same version (`polar-webhook.ts` parses with it). Unpinned calls and endpoints follow the
// provider's default, which moves every quarter; a removed version answers 404. Upgrade both together, sandbox first.
/** The same version as the SDK import above, for hand-written calls (`license-keys.ts`). Change both together. */
export const POLAR_API_VERSION = "2026-10";

/** Payment provider client (official SDK). Throws when the access token is missing: checkout cannot work without it. */
export function polar(): Polar {
  if (!env.POLAR_ACCESS_TOKEN) throw new Error("POLAR_ACCESS_TOKEN is not set");
  return createPolar({
    accessToken: env.POLAR_ACCESS_TOKEN,
    environment: env.POLAR_SERVER === "production" ? "production" : "sandbox",
    timeout: 15,
    // Local end-to-end runs only (`--var POLAR_API_URL:<fake>`): never read in production.
    ...(env.APP_ENV !== "production" && pick("POLAR_API_URL") ? { baseUrl: pick("POLAR_API_URL") } : {}),
  });
}

const pick = (name: string): string | undefined => (env as unknown as Record<string, string | undefined>)[name];

/** License-key relay for native apps (`license-keys.ts`): this environment's provider, organization and token. */
export function licenseRelayConfig(): LicenseRelayConfig {
  const production = env.POLAR_SERVER === "production";
  return {
    apiBase: production ? "https://api.polar.sh" : "https://sandbox-api.polar.sh",
    organizationId: env.POLAR_ORGANIZATION_ID ?? "",
    accessToken: env.POLAR_ACCESS_TOKEN,
    version: POLAR_API_VERSION,
  };
}

/** Polar product id per paid plan (vars in wrangler.jsonc; sandbox ids in previews). Empty = plan not for sale. */
export function productIds(): Record<PaidPlanId, string> {
  return { pro: env.POLAR_PRODUCT_PRO };
}

/** The plan a Polar product grants, or null for a product this app does not sell. */
export function planForProduct(productId: string): PaidPlanId | null {
  const match = Object.entries(productIds()).find(([, id]) => id !== "" && id === productId);
  return match ? (match[0] as PaidPlanId) : null;
}
