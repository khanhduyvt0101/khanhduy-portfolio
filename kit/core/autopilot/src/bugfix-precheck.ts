/**
 * Zero-token default precheck of a scheduled `bugfix` job (`docs/standards/autopilot.md` rule 18): open a fix session
 * only on a real-user signal (`signal.ts`), never to sweep logs or chase our own noise.
 *
 * - an unresolved watch issue with at least one errored real user in the last 7 days, no fix in progress, and fewer
 *   than `ATTEMPT_CAP` agent runs on it this week (an issue at the cap goes to the owner's digest instead); or
 * - a claimed/investigating issue that still hurts real users and nobody really works on: errors after the claim, or
 *   a claim older than 6 h (same cap); or
 * - an open `bug` report from a real user in the Feedback service (new, or triaged without a bug id);
 * - an issue the fix loop owes an answer for, real user or not (`agedIssues`): a failed fix, open > 2 h with nobody
 *   on it, or a claim/PR with no update for 24 h (owner target: no issue open > 24 h unless it waits on him).
 *
 *   bun kit/core/autopilot/src/bugfix-precheck.ts
 *
 * Exit 0 = work waiting, 1 = nothing to do (the runner ends silently, no session), 2 = cannot tell (watch or the
 * Feedback service did not answer: the runner treats a machine failure as `precheck_infra`, never as "nothing").
 * A product with neither watch nor a Feedback connection keeps running on its schedule (exit 0, said so).
 * An issue whose pull request from an earlier run is still open gets no second run (that PR is the work).
 * The job's own `precheck` in kit.config replaces this one; `precheck: null` turns it off.
 */
import { loadSettings } from "./config.ts";
import { prIsOpen } from "./followup.ts";
import {
  agedIssues,
  applyCap,
  bookedChecks,
  fromRealUser,
  openPrFor,
  openReports,
  realIssues,
  recurringClaimed,
  runningOn,
  SIGNAL_WINDOW_MS,
  teamInstalls,
} from "./signal.ts";
import type { Settings } from "./types.ts";
import { precheckToken } from "./urgent-precheck.ts";
import { realExec } from "./util.ts";

export type PrecheckResult = { code: 0 | 1 | 2; line: string };

export async function bugfixPrecheck(
  s: Settings,
  env: Record<string, string | undefined>,
  deps: {
    fetcher?: typeof fetch;
    now?: number;
    reports?: typeof openReports;
    isOpen?: (url: string) => Promise<boolean>;
  } = {},
): Promise<PrecheckResult> {
  const now = deps.now ?? Date.now();
  const app = env.FEEDBACK_APP_ID?.trim() || s.product;
  const watch = { ...s.watch, token: precheckToken(s, env) };
  const hasWatch = !!(watch.url && watch.token);
  const notes: string[] = [];
  if (hasWatch) {
    let issues: Awaited<ReturnType<typeof realIssues>>;
    try {
      issues = await realIssues(watch, now - SIGNAL_WINDOW_MS, { fetcher: deps.fetcher });
    } catch (error) {
      return { code: 2, line: `bugfix precheck: ${error instanceof Error ? error.message : String(error)}` };
    }
    // Historical real-user errors are still in the signal window while a booked check is pending.
    const waiting = await bookedChecks(
      watch,
      issues.filter((i) => i.state === "blocked").map((i) => i.id),
      now,
      deps.fetcher,
    ).catch(() => new Set<string>());
    issues = issues.filter((i) => !waiting.has(i.id));
    // a claimed issue whose real-user errors came back after the claim counts again (best effort: an older watch
    // that cannot answer this read leaves the plain signal alone)
    const again = (
      await recurringClaimed(watch, now - SIGNAL_WINDOW_MS, { fetcher: deps.fetcher, now }).catch(() => [])
    ).filter((i) => !runningOn(s.stateDir, s.product, i.id, now));
    for (const i of again) if (!issues.some((x) => x.id === i.id)) issues.push(i);
    if (again.length) notes.push(`claimed but recurring/stale: ${again.map((i) => i.id).join(", ")}`);
    // owed regardless of users: failed fixes, open > 2 h with nobody on it, stale claims/PRs (best effort: an older
    // watch without the work columns leaves the real-user signal alone)
    const owed = (await agedIssues(watch, { fetcher: deps.fetcher, now }).catch(() => [])).filter(
      (i) => !issues.some((x) => x.id === i.id) && !runningOn(s.stateDir, s.product, i.id, now),
    );
    issues.push(...owed);
    if (owed.length)
      notes.push(
        `open with nobody on it: ${owed
          .slice(0, 5)
          .map((i) => i.id)
          .join(", ")}`,
      );
    const { open: free, capped } = applyCap(s.stateDir, s.product, issues, now);
    const isOpen = deps.isOpen ?? prIsOpen(s, realExec);
    const open: typeof free = [];
    for (const i of free) {
      const pr = await openPrFor(s.stateDir, s.product, i.id, isOpen, now);
      if (pr) notes.push(`${i.id} waits on its open PR ${pr}`);
      else open.push(i);
    }
    if (capped.length)
      notes.push(`capped (owner digest): ${capped.map((c) => `${c.id} after ${c.attempts} runs`).join(", ")}`);
    if (open.length)
      return {
        code: 0,
        line: `bugfix precheck: ${open.length} issue(s): ${open
          .slice(0, 5)
          .map((i) => `${i.id} (${i.users} user${i.users === 1 ? "" : "s"})`)
          .join(", ")}${notes.length ? `; ${notes.join("; ")}` : ""}\nKIT_INPUT_ISSUES: ${open
          .slice(0, 50)
          .map((i) => i.id)
          .join(" ")}`,
      };
  }
  let feedback: Awaited<ReturnType<typeof openReports>>;
  try {
    feedback = await (deps.reports ?? openReports)(env, app);
  } catch (error) {
    return { code: 2, line: `bugfix precheck: feedback: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!hasWatch && !feedback)
    return { code: 0, line: "bugfix precheck: no watch and no Feedback connection: runs on its schedule" };
  if (feedback) {
    const team = teamInstalls(env);
    const bugs = feedback.reports.filter(
      (r) => r.kind === "bug" && !r.bug_id && fromRealUser(r, team, feedback.classify),
    );
    if (bugs.length)
      return {
        code: 0,
        line: `bugfix precheck: ${bugs.length} real-user bug report(s): ${bugs
          .slice(0, 5)
          .map((r) => r.id.slice(0, 8))
          .join(", ")}${notes.length ? `; ${notes.join("; ")}` : ""}`,
      };
  }
  return {
    code: 1,
    line: `bugfix precheck: no real-user signal for ${s.product}${notes.length ? `; ${notes.join("; ")}` : ""}`,
  };
}

if (import.meta.main) {
  const r = await loadSettings(process.cwd())
    .then((s) => bugfixPrecheck(s, process.env))
    .catch((e: unknown): PrecheckResult => ({ code: 2, line: `bugfix precheck: ${String(e)}` }));
  (r.code === 2 ? console.error : console.log)(r.line);
  process.exit(r.code);
}
