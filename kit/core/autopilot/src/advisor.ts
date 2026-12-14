import { existsSync, readFileSync } from "node:fs";
import { hostSetting } from "./keywords.ts";

/**
 * Second-opinion advisor (standard `product-decisions.md` rule 8): an optional, stronger model the host offers to
 * the feature and marketing jobs for a judgement that changes the outcome. The host names its command
 * (`KIT_ADVISOR_CMD`) and the JSONL log that command appends one row per call to (`KIT_ADVISOR_LOG`, rows
 * `{at, product?, job?, run?, cost_usd?, verdict?}`; the agent rates each row kept or discarded). Absent: no advisor.
 */
export interface Advisor {
  command: string;
  log: string | null;
}

export function advisorOf(env: Record<string, string | undefined>): Advisor | null {
  const command = hostSetting("KIT_ADVISOR_CMD", env)?.trim();
  if (!command) return null;
  return { command, log: hostSetting("KIT_ADVISOR_LOG", env)?.trim() || null };
}

export interface AdvisorCall {
  at: number;
  product: string;
  job: string;
  cost: number;
  verdict: string | null;
}

/** Every call of `product` in the log since `since` (ms), oldest first. A missing or broken log reads as none. */
export function advisorCalls(log: string | null, product: string, since: number): AdvisorCall[] {
  if (!log || !existsSync(log)) return [];
  const out: AdvisorCall[] = [];
  for (const line of readFileSync(log, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const at = Date.parse(String(r.at ?? ""));
    if (r.product !== product || !Number.isFinite(at) || at < since) continue;
    const cost = Number(r.cost_usd);
    out.push({
      at,
      product,
      job: typeof r.job === "string" ? r.job : "",
      cost: Number.isFinite(cost) ? cost : 0,
      verdict: typeof r.verdict === "string" ? r.verdict : null,
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** `3 calls, 2 of 3 rated kept (67%), $1.20`; null when there was no call. */
export function advisorSummary(calls: AdvisorCall[]): string | null {
  if (!calls.length) return null;
  const rated = calls.filter((c) => c.verdict === "kept" || c.verdict === "discarded");
  const kept = rated.filter((c) => c.verdict === "kept").length;
  const cost = calls.reduce((sum, c) => sum + c.cost, 0);
  const keptText = rated.length
    ? `${kept} of ${rated.length} rated kept (${Math.round((100 * kept) / rated.length)}%)`
    : "none rated";
  const unrated = calls.length - rated.length;
  return `${calls.length} call${calls.length === 1 ? "" : "s"}, ${keptText}${
    rated.length && unrated ? `, ${unrated} unrated` : ""
  }, $${cost.toFixed(2)}`;
}
