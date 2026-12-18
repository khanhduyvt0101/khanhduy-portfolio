import type { Decision } from "./trust/decide.ts";
import { protectedHits } from "./untrusted.ts";

// Sensitive code gets a second check. Price and plan changes always need the owner.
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

export function pricingHold(files: string[], pricing: string[], url: string): MergeDecision | null {
  const hits = protectedHits(files, pricing);
  if (!hits.length) return null;
  const reason = `price or plan change in ${hits.join(", ")}`;
  return { allow: false, attack: false, reason, action: `needs: owner(money) ${reason}: review and merge ${url}` };
}

export function reviewVerdict(hits: string[], required: boolean, code: number | null): MergeDecision {
  if (code === 0 || !hits.length) return { allow: true };
  const names = hits.slice(0, 3).join(", ");
  if (code === null && !required) return { allow: true, note: `risky diff unreviewed: ${names}` };
  const reason = code === null ? "no reviewer configured and review.required" : `second check held (${names})`;
  return { allow: false, attack: false, reason: `review.paths: ${reason}` };
}
