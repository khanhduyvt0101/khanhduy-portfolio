/**
 * The fix loop's daily check (`docs/standards/autopilot.md` rule 18): no watch issue of the product stays open longer
 * than 24 h unless it waits on the owner (`blocked` with a note naming the owner). Watch computes the list
 * (`GET /v1/fixes` `open_over_24h_issues`); a breach becomes ONE operator task for the follow-up job (`autopilot record
 * --ask` semantics, one per product and day), so the loop itself gets fixed, not only the issue.
 *
 *   autopilot issue-age [--file]      (also run by `report digest`, which files)
 *
 * Exit 0 = no breach, 1 = breach (listed; filed with --file), 2 = watch could not tell.
 */
import type { Ledger } from "./ledger.ts";
import { recordAdhoc } from "./outbox.ts";
import { bookedChecks } from "./signal.ts";
import type { Settings } from "./types.ts";
import { precheckToken } from "./urgent-precheck.ts";

export type AgedIssue = {
  project: string;
  short_id: string;
  title: string;
  work_state: string | null;
  owner: string | null;
  open_for_s: number;
};

export type AgeCheck = { code: 0 | 1 | 2; line: string; issues: AgedIssue[]; filed?: string | null };

/** Open > 24 h and not waiting on the owner, from watch's fix overview of the product's project. */
export async function agedOpen(
  s: Settings,
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
): Promise<AgeCheck> {
  const base = s.watch.url?.replace(/\/+$/, "");
  const token = precheckToken(s, env);
  if (!base || !token) return { code: 2, line: "issue age: watch url or token not set", issues: [] };
  try {
    const res = await fetcher(`${base}/v1/fixes?project=${encodeURIComponent(s.watch.project)}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { code: 2, line: `issue age: watch answered ${res.status}`, issues: [] };
    const body = (await res.json()) as { open_over_24h_issues?: AgedIssue[] };
    // an older watch without the list cannot tell: never read as "nothing open"
    if (!Array.isArray(body.open_over_24h_issues))
      return { code: 2, line: "issue age: watch has no open_over_24h_issues (older watch)", issues: [] };
    const aged = body.open_over_24h_issues.filter((i) => i.project === s.watch.project);
    // Keep booked issues in Watch's SLA counts, but don't file work already scheduled for a check.
    // If the extra read fails, report the breach rather than infer a booking.
    const waiting = await bookedChecks(
      { url: base, token, project: s.watch.project },
      aged.filter((i) => i.work_state === "blocked").map((i) => i.short_id),
      now,
      fetcher,
    ).catch(() => new Set<string>());
    const issues = aged.filter((i) => !waiting.has(i.short_id));
    if (!issues.length)
      return { code: 0, line: `issue age: nothing of ${s.watch.project} open > 24 h needs follow-up`, issues };
    const list = issues
      .slice(0, 12)
      .map(
        (i) =>
          `${i.short_id} ${Math.round(i.open_for_s / 3600)}h ${i.work_state ?? "none"}${i.owner ? `/${i.owner}` : ""}`,
      )
      .join("; ");
    return { code: 1, line: `issue age: ${issues.length} open > 24 h: ${list}`, issues };
  } catch (error) {
    return { code: 2, line: `issue age: ${error instanceof Error ? error.message : String(error)}`, issues: [] };
  }
}

/**
 * One operator task per product and UTC day for a breach: the follow-up job finds why the loop missed each issue
 * (precheck, pause, budget, cap, stuck PR) and makes it move. Handed to the product's bugfix job (a signal job, so
 * the follow-up gives it a session). Returns the run id, or null when nothing was filed.
 */
export function fileBreach(ledger: Ledger, s: Settings, c: AgeCheck, now = Date.now()): string | null {
  if (c.code !== 1 || !c.issues.length) return null;
  const job =
    s.jobs.find((j) => j.kind === "bugfix" && !/urgent/.test(j.id))?.id ?? s.jobs.find((j) => j.kind === "bugfix")?.id;
  const ids = c.issues.map((i) => i.short_id);
  const ask = [
    `Fix-loop breach: ${c.issues.length} watch issue(s) open > 24 h with nobody done (${c.line.replace(/^issue age: /, "")}).`,
    "For each: find why the loop missed it (precheck filter, pause, budget, attempt cap, PR held or unmerged, stale",
    "claim) and fix that cause; then make the issue move today: fix it with a repro, close it only with the fix or the",
    "proof the cause is gone, or `blocked` with a note naming what the owner must do.",
  ].join(" ");
  const r = recordAdhoc(
    ledger,
    s,
    {
      summary: `issue age check: ${ids.length} open > 24 h`,
      job: job ?? "adhoc",
      result: "ok",
      issues: [],
      key: `issue-age:${s.product}:${new Date(now).toISOString().slice(0, 10)}`,
      ask,
    },
    now,
  );
  return "error" in r ? null : r.record.run_id;
}
