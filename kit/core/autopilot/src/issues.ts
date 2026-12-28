import type { Ledger } from "./ledger.ts";
import type { Settings } from "./types.ts";
import { scrub } from "./util.ts";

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
  /** The issue's agent view as markdown (`GET /v1/issues/:id/agent?format=md`, as `watch issue ID --agent`). */
  agent?(issue: string): Promise<{ status: number; body: string }>;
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
    async agent(issue) {
      const res = await fetch(`${base}/v1/issues/${encodeURIComponent(issue)}/agent?format=md`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
      });
      return { status: res.status, body: await res.text() };
    },
  };
}

/** Issues whose agent view a bug run gets in its prompt, and the size of each (the stack is near the top). */
export const ISSUE_DETAIL_MAX = 3;
export const ISSUE_DETAIL_CHARS = 6_000;
/**
 * Correlated issues (a view's `## Correlated errors` table: the API's database error behind a page 500) whose own
 * view the runner adds after the asked ones, and the size of each: the box cannot read them itself.
 */
export const CORRELATED_DETAIL_MAX = 2;
export const CORRELATED_DETAIL_CHARS = 3_000;
const ISSUE_ID = /^[A-Z][A-Z0-9]*-\d+$/;

/** Issue ids of a view's `## Correlated errors` table (Watch agent markdown), strongest first. */
export function correlatedIds(view: string): string[] {
  const at = view.search(/^## Correlated errors/m);
  if (at < 0) return [];
  const rest = view.slice(at);
  const end = rest.slice(3).search(/^## /m);
  const table = end < 0 ? rest : rest.slice(0, end + 3);
  return [...table.matchAll(/^\| ([A-Z][A-Z0-9]*-\d+) \|/gm)].map((m) => m[1] as string);
}

/** The issues of `ids` whose detail a run gets: the first `ISSUE_DETAIL_MAX` well-formed ids. */
export const detailIds = (ids: string[]): string[] =>
  [...new Set(ids.map((id) => id.toUpperCase()))].filter((id) => ISSUE_ID.test(id)).slice(0, ISSUE_DETAIL_MAX);

/**
 * The `## Watch issue <ID>` sections of a bug run's prompt: each issue's agent view (failing request, correlated
 * errors, stack, latest event, suspect commits) read by the runner before the session, then the views of the issues
 * Watch correlated with them (same trace or same moment, e.g. the server error behind a page error). A boxed session
 * has no network, so it cannot read Watch itself; its `watch issue <ID>` prints the matching section from the prompt
 * file (box.ts `watchShim`). The text is public-ingest data: a run of operator/internal trust gets none (security.md
 * rule 14), like the claimed title.
 */
export async function issueDetails(
  watch: Pick<WatchClient, "agent"> | null,
  ids: string[],
  trusted: boolean,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const pick = detailIds(ids);
  if (!pick.length || trusted) return "";
  const read = async (id: string) => {
    try {
      if (!watch?.agent) return "(issue detail unavailable: no watch client on this runner)";
      const r = await watch.agent(id);
      return r.status >= 200 && r.status < 300
        ? r.body.trim()
        : `(issue detail unavailable: watch answered HTTP ${r.status})`;
    } catch {
      return "(issue detail unavailable: watch did not answer)";
    }
  };
  // at once (each read has its own 15 s timeout): optional data never eats the session's time
  const views = await Promise.all(pick.map(read));
  const extra: { id: string; of: string }[] = [];
  // same project only (Watch correlates within one project; a foreign id in the text is not followed)
  const project = (id: string) => id.slice(0, id.lastIndexOf("-"));
  for (const [n, view] of views.entries())
    for (const id of correlatedIds(view))
      if (
        extra.length < CORRELATED_DETAIL_MAX &&
        project(id) === project(pick[n] as string) &&
        !pick.includes(id) &&
        !extra.some((x) => x.id === id)
      )
        extra.push({ id, of: pick[n] as string });
  const extraViews = await Promise.all(extra.map((x) => read(x.id)));
  const section = (id: string, view: string, max: number, note = "") => {
    // crash messages may hold a logged credential: the runner's redaction first
    let text = scrub(view, env).replace(/\r\n?|[\u2028\u2029]/g, "\n");
    const cut = text.length > max;
    if (cut) text = text.slice(0, max);
    // every line of the view is quoted: no heading, setext line or code fence of it starts at column 0, so it can
    // neither end this section (`watch issue` stops at the next `## `) nor pose as a runner section; an unclosed
    // fence ends with the quote. The cut line and the note are the runner's, outside the quote.
    text = text.replace(/^/gm, "> ");
    return `## Watch issue ${id}\n\n${note ? `${note}\n\n` : ""}${text}${cut ? `\n\n(cut at ${max} chars)` : ""}`;
  };
  return [
    ...pick.map((id, n) => section(id, views[n] ?? "", ISSUE_DETAIL_CHARS)),
    ...extra.map((x, n) =>
      section(
        x.id,
        extraViews[n] ?? "",
        CORRELATED_DETAIL_CHARS,
        `(correlated with ${x.of}: listed in its Correlated errors table, read by the runner for this run)`,
      ),
    ),
  ].join("\n\n");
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

/**
 * How the note of a `blocked` issue starts when the run judged it an outside cause with no failed user action. Report
 * tools match this text (it is not an open failure for the owner), so it is written by the runner only and never reworded.
 */
export const EXTERNAL_NOTE = "external, no failed user action:";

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
    /** `blocked`: when its dated check is due (ISO); Watch, the hub and the fix loop leave it alone until then. */
    eta?: string;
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
