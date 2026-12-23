import { provablyNoPriceChange } from "./pricing-change.ts";
import type { Decision } from "./trust/decide.ts";
import type { Exec } from "./types.ts";
import { isTestFile, protectedHits } from "./untrusted.ts";

// Sensitive code gets a second check. Price and plan changes always need the owner; an edit that provably is none does
// not (`pricing-change.ts`).
export const DEFAULT_REVIEW = {
  paths: [
    "**/billing/**",
    "**/pricing*",
    "**/pricing/**",
    "**/plans*",
    "**/plans/**",
    "**/entitlement*",
    "**/stripe*",
    "**/auth/**",
    "**/*auth*.ts",
    "**/session*",
    "**/secrets*",
    "**/*.env*",
    "**/migrations/**",
    "**/drizzle/*.sql",
    "**/backup*",
    "**/restore*",
    "kit/core/autopilot/**",
    "kit/core/gates/**",
    "kit/core/rollout/**",
    "host/autopilot/**",
    "host/gates/**",
    "host/rollout/**",
  ],
  // a glob's `*` stops at `/`: a pricing/ or plans/ folder needs its own `/**` (src/pricing/index.ts)
  pricing: [
    "**/pricing*",
    "**/pricing/**",
    "**/plans*",
    "**/plans/**",
    "**/price*",
    "**/prices/**",
    "**/catalog*",
    "**/catalog/**",
    "infra/stripe/**",
  ],
};

export type MergeDecision = Decision & { retry?: boolean; note?: string; action?: string };

/** The changed files that match a `pricing` glob. */
const pricingHits = (files: string[], pricing: string[]): string[] =>
  protectedHits(
    files.filter((f) => !isTestFile(f)),
    pricing,
  );

/**
 * The owner-money hold: a changed file matching a `pricing` glob. A test file (by its name, `isTestFile`) never holds:
 * it ships nothing, so it cannot change a live price, and the defaults' broad words (`catalog*`, `price*`) are a
 * product's own domain in a card or shop catalogue (`catalog-pages.test.ts` asserting a sitemap field is no price).
 */
export function pricingHold(files: string[], pricing: string[], url: string): MergeDecision | null {
  const hits = pricingHits(files, pricing);
  if (!hits.length) return null;
  const reason = `price or plan change in ${hits.join(", ")}`;
  return { allow: false, attack: false, reason, action: `needs: owner(money) ${reason}: review and merge ${url}` };
}

/**
 * The hold for a change the runner can read: none when the change provably touches no price (`pricing-change.ts`), so an
 * empty loader or a heading level in `pricing.tsx` goes on to the usual checks. `range` must end in the decided sha.
 */
export async function pricingHoldOf(
  exec: Exec,
  dir: string,
  range: string,
  files: string[],
  pricing: string[],
  url: string,
): Promise<MergeDecision | null> {
  const hold = pricingHold(files, pricing, url);
  if (!hold) return null;
  return (await provablyNoPriceChange(exec, dir, range, files, pricingHits(files, pricing))) ? null : hold;
}

export function reviewVerdict(hits: string[], required: boolean, code: number | null): MergeDecision {
  if (code === 0 || !hits.length) return { allow: true };
  const names = hits.slice(0, 3).join(", ");
  if (code === null && !required) return { allow: true, note: `risky diff unreviewed: ${names}` };
  const reason = code === null ? "no reviewer configured and review.required" : `second check held (${names})`;
  return { allow: false, attack: false, reason: `review.paths: ${reason}` };
}
