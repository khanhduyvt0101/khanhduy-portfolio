import type { Ledger } from "./ledger.ts";
import type { Settings } from "./types.ts";

/**
 * The runner is the only writer of watch issue state. Agents write `Fixes: <ISSUE-ID>` in commits; the runner
 * turns real events into transitions: claimed (work taken) -> pr_open -> fixed (merged) -> released (deployed),
 * or blocked (claimed, not fixed). Transitions are queued in the outbox, in order per issue.
 */
export const ISSUE_STATES = ["claimed", "pr_open", "fixed", "released"] as const;
export type IssueState = (typeof ISSUE_STATES)[number] | "blocked";

const FIXES = /^\s*Fixes:\s*([A-Z][A-Z0-9]*-\d+(?:\s*,\s*[A-Z][A-Z0-9]*-\d+)*)\s*$/gim;

/** Issue ids named in `Fixes:` trailers of commit messages. */
export function parseFixes(text: string): string[] {
  const ids = new Set<string>();
  for (const m of text.matchAll(FIXES)) {
    for (const id of (m[1] ?? "").split(",")) ids.add(id.trim().toUpperCase());
  }
  return [...ids];
}

export const actorOf = (s: Settings, job: string) => `${s.product}-${job}@${s.host}`;

export interface WatchClient {
  /** `issue`: the urgent issue to take first (the one an event named); else the oldest unclaimed. */
  /**
   * Claims an urgent issue: `issue` first, then the oldest unclaimed one; with `exact` only `issue` (null when it is
   * taken or no longer urgent; an older watch that still hands out another one gets that one back at once).
   */
  claimUrgent(actor: string, issue?: string | null, exact?: boolean): Promise<{ id: string; title: string } | null>;
  work(id: string, body: Record<string, unknown>): Promise<{ status: number; body: string }>;
  /** Give an unworked claim back (`POST /v1/urgent/release`). False when watch refused or is too old (404/405). */
  release(actor: string, issue: string, note: string): Promise<boolean>;
  /** Resolve without a fix (`PATCH /v1/issues/:id`, as `watch resolve ID --note`); watch reopens it on recurrence. */
  resolve(issue: string, note: string): Promise<{ status: number; body: string }>;
}

export function watchClient(s: Settings, env: Record<string, string | undefined> = process.env): WatchClient | null {
  const base = s.watch.url?.replace(/\/+$/, "");
  const token = env[s.watch.tokenEnv];
  if (!base || !token) return null;
  const call = async (path: string, body: unknown, method = "POST") => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    return { status: res.status, body: await res.text() };
  };
  return {
    async claimUrgent(actor, issue, exact) {
      const strict = !!(exact && issue);
      const r = await call("/v1/urgent/claim", {
        actor,
        project: s.watch.project,
        ...(issue ? { issue } : {}),
        ...(strict ? { exact: true } : {}),
      });
      if (r.status >= 300) throw new Error(`watch urgent claim: HTTP ${r.status}`);
      const j = JSON.parse(r.body) as { claimed?: boolean; issue?: { short_id?: string; title?: string } | null };
      const got = j.claimed && j.issue?.short_id ? { id: j.issue.short_id, title: j.issue.title ?? "" } : null;
      if (got && strict && got.id.toUpperCase() !== String(issue).toUpperCase()) {
        // an older watch handed out another issue: give it back; if that fails, work on it (a claim is never left
        // without a run)
        const back = await call("/v1/urgent/release", {
          actor,
          issue: got.id,
          note: `claimed for ${issue} only`,
          project: s.watch.project,
        }).catch(() => null);
        return back && back.status >= 200 && back.status < 300 ? null : got;
      }
      return got;
    },
    work: (issue, body) => call(`/v1/issues/${encodeURIComponent(issue)}/work`, body),
    async release(actor, issue, note) {
      const r = await call("/v1/urgent/release", { actor, issue, note, project: s.watch.project });
      return r.status >= 200 && r.status < 300;
    },
    resolve: (issue, note) => call(`/v1/issues/${encodeURIComponent(issue)}`, { status: "resolved", note }, "PATCH"),
  };
}

/**
 * Watch's fix-state machine (services/watch `TRANSITIONS`) accepts a fix only from a worked state: `blocked`
 * (a run gave up) goes back to work first, and an issue nobody works on (none, fix_failed, wont_fix) is claimed
 * first. A fix made later or elsewhere (`autopilot record`, a merge after a blocked run) still has to land,
 * so the client walks the missing steps. Returns the states to post before `target`, "done" when Watch already holds
 * a later fact (released stays released), or null when no walk applies (the rejection stands).
 */
export function bridgeOf(current: string, target: string): string[] | "done" | null {
  const fix = target === "pr_open" || target === "fixed" || target === "released";
  if (current === "released" && fix) return "done";
  if (current === "blocked" && (target === "fixed" || target === "released")) return ["investigating"];
  if ((current === "none" || current === "fix_failed" || current === "wont_fix") && fix) return ["claimed"];
  return null;
}

/** `cannot go from <current> to <target>` (Watch HTTP 409 on POST /v1/issues/:id/work) -> [current, target]. */
export function rejectedTransition(body: string): [string, string] | null {
  const m = /cannot go from ([a-z_]+) to ([a-z_]+)/.exec(body);
  return m?.[1] && m[2] ? [m[1], m[2]] : null;
}

/** Queue resolving an issue the agent closed with evidence (result.json `resolve`); after its other transitions. */
export function queueResolve(ledger: Ledger, run: { run_id: string }, issueId: string, note: string): void {
  ledger.enqueue(`${run.run_id}:issue:${issueId}:8-resolve`, "watch", {
    group: issueId,
    issue: issueId,
    resolve: { note: `${note} (run ${run.run_id})` },
  });
}

/** Queue one transition for one issue. Same run + issue + state = same outbox id, so repeats are no-ops. */
export function queueTransition(
  ledger: Ledger,
  s: Settings,
  run: { run_id: string; job: string },
  issueId: string,
  state: IssueState,
  extra: {
    pr_url?: string | null;
    commit?: string | null;
    release?: string | null;
    note?: string;
    force?: boolean;
  } = {},
): void {
  const order = state === "blocked" ? 9 : ISSUE_STATES.indexOf(state) + 1;
  const { force, ...rest } = extra;
  // `force`: a fix made outside a run (`autopilot record`) moves an issue another actor (a run) still holds
  const body = {
    state,
    actor: actorOf(s, run.job),
    ...rest,
    note: extra.note ?? `run ${run.run_id}`,
    ...(force ? { force: true } : {}),
  };
  ledger.enqueue(`${run.run_id}:issue:${issueId}:${order}-${state}`, "watch", {
    group: issueId,
    issue: issueId,
    body,
  });
}
