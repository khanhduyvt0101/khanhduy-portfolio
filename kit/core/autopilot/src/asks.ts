import { WORDS } from "./locale.ts";
import type { RunRecord } from "./types.ts";

/**
 * Who a finished run waits for (owner rule: "needs you" is only for what the owner alone can do).
 *
 * - owner: the agent tagged its ask `needs: owner(<category>)` with one of OWNER_CATEGORIES (result.json `needs` or
 *   the tag inside `action`). Only these reach the owner as `needs you`.
 * - operator: any other ask. With the follow-up job on (`Settings.followup`) the host's `ops-followup` job does it
 *   with the host's permissions and closes the run; the hub never shows it as waiting.
 */
export const OWNER_CATEGORIES = ["money", "identity", "legal", "destructive", "device"] as const;
export type OwnerCategory = (typeof OWNER_CATEGORIES)[number];

const TAG = /\bneeds:\s*owner\(\s*(money|identity|legal|destructive|device)\s*\)/i;

/** The owner category an ask is tagged with, or null (untagged = an operator task). */
export function ownerTag(action: string): OwnerCategory | null {
  const m = TAG.exec(action);
  return m ? (m[1]?.toLowerCase() as OwnerCategory) : null;
}

/** `action` with the tag in front when result.json named the category in its own `needs` field. */
export function tagAction(action: string, needs: unknown): string {
  if (typeof needs !== "string" || ownerTag(action)) return action;
  const m = /^\s*owner\s*[(:]\s*(money|identity|legal|destructive|device)\s*\)?\s*$/i.exec(needs);
  if (!m) return action;
  return `needs: owner(${m[1]?.toLowerCase()})${action ? ` ${action}` : ""}`;
}

/**
 * A no-change run whose `action` is one short line asking only for housekeeping an agent does itself (close a browser
 * tab or window, stop a session, remove a lock or temp files) is not a decision: the owner never has to do these
 * (owner rule: carry out such suggestions without asking). Real asks keep `needs_you`: ⛔ lines, links (ticket/review
 * URLs), several lines, and any line without both a housekeeping verb and object (English, plus `locales/*.json`).
 */
const HOUSEKEEPING = WORDS.housekeeping;
const HOUSEKEEPING_OBJECT = WORDS.housekeepingObject;
export function housekeepingOnly(r: Pick<RunRecord, "outcome" | "action">): boolean {
  const a = r.action.trim();
  if (r.outcome !== "no_change" || !a || a.length > 200 || a.includes("\n")) return false;
  if (a.includes("⛔") || /https?:\/\//i.test(a)) return false;
  return HOUSEKEEPING.test(a) && HOUSEKEEPING_OBJECT.test(a);
}

/**
 * The categories that still wait for the owner (owner 2026-12-15: "the owner approves ONLY things that cost extra
 * money"; outreach/posts are decided by agents with a quality gate). Other tags parse but are agent work.
 */
export const WAITS_FOR_OWNER: readonly OwnerCategory[] = ["money"];

/** Who the run's ask is for: `owner` (tagged money), `operator` (any other real ask), or null (no ask). */
export function askOf(r: Pick<RunRecord, "outcome" | "action">): "owner" | "operator" | null {
  if (!r.action.trim()) return null;
  const tag = ownerTag(r.action);
  if (tag && WAITS_FOR_OWNER.includes(tag)) return "owner";
  return housekeepingOnly(r) ? null : "operator";
}

/**
 * The one "needs you" rule (runner result, hub event, chat report, digest): a run waits for the owner only when its
 * ask is tagged with a category in `WAITS_FOR_OWNER` (only money). Any other ask (a proposal for another job, an operator
 * step) is handed off: to the follow-up job with self-handling on, else to the job's own next run (`next_run`).
 */
export function waitsForOwner(r: Pick<RunRecord, "status" | "outcome" | "action">): boolean {
  return r.status !== "skipped" && r.status !== "running" && askOf(r) === "owner";
}

/** Who carries out an untagged ask when the follow-up job is off: the job's next run gets it in its prompt. */
export const NEXT_RUN = "next_run";

/**
 * A failure of the machine around the job, not of the job's work: worth one plain re-run before anyone looks.
 * Exit 75/76 (temp fail, buildq/heavy queue busy), a held lock, the network, a time limit, a lost or killed agent
 * session, a runner that died, a base that moved under the run. A forge that refuses the merge for now (Forgejo/Gitea
 * HTTP 405 "Please try again later" = the PR cannot be merged automatically at this moment: the base moved under it
 * and conflicts, or the mergeability check still runs; Kit forge code `not-mergeable`) is one too: the retry resumes
 * the open PR (rebase, gate, merge). As a `followup` it went to the digest for a job that acts on no signal and stayed
 * a failing job on the hub with its PR open.
 */
const ENV_OUTCOMES = new Set(["timeout", "killed", "interrupted", "abandoned", "merge_conflict"]);
const ENV_DETAIL =
  /\bexit (75|76)\b|\block(ed)?\b|\bbusy\b|still going|lost the session|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|network|timed? ?out|HTTP 50[234]|temporar|\btransient\b|rate.?limit|database is locked|try again later|not-mergeable/i;

/** Words of a failure of the machine around a command (network, time limit, a busy or failing service). */
export const environmentalText = (text: string): boolean => ENV_DETAIL.test(text);

export function environmental(r: Pick<RunRecord, "status" | "outcome" | "detail">): boolean {
  if (r.status === "ok" || r.status === "skipped" || r.status === "running") return false;
  // the job's own check decides by its exit code alone: 75 = start again, whatever words it printed
  if (r.outcome === "check_failed") return /^exit 75\b/.test(r.detail);
  if (r.status === "timeout" || r.status === "abandoned" || ENV_OUTCOMES.has(r.outcome)) return true;
  return ENV_DETAIL.test(r.detail);
}

/**
 * What the follow-up job does with a finished run (`RunRecord.handoff`, decided once when the run is recorded):
 * `retry` = re-run the job once (environmental failure), `followup` = an agent session fixes the failure or does the
 * operator ask, "" = nothing (shown as is). Owner asks, skipped runs, follow-up runs themselves and a failure right
 * after another failure of the job (within 2 days: the retry or fix did not help, the hub must show it) get "".
 */
export function handoffOf(r: RunRecord, prev: RunRecord | null): "" | "retry" | "followup" {
  if (r.kind === "followup" || r.kind === "decision" || r.run_id.includes(".")) return "";
  if (r.status === "skipped" || r.status === "running") return "";
  if (askOf(r) === "owner") return "";
  if (r.status === "ok") return askOf(r) === "operator" ? "followup" : "";
  // "right after" = within 2 days: last week's failure of a weekly job does not cost this week's its one re-run
  if (prev && prev.status !== "ok" && r.started_at - prev.started_at < 2 * 86_400_000) return "";
  return environmental(r) ? "retry" : "followup";
}
