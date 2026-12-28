/**
 * Real-user signals for the zero-token prechecks of maintenance jobs (`docs/standards/autopilot.md` rule 18): an
 * agent session opens only when a real user is affected or asked. Shared by `bugfix-precheck.ts`,
 * `feature-precheck.ts` and `urgent-precheck.ts`.
 *
 * - Watch: an unresolved issue with at least one errored distinct id that is a real user (the id has production
 *   events with `non_user` null) within the window. Server errors with no user id prove nothing about users.
 * - Feedback: open reports from real users (not internal, not one of the host's team installs, not a test or sales
 *   mail the support triage closes).
 * - Attempt cap: an issue that already took `ATTEMPT_CAP` agent runs within `ATTEMPT_WINDOW_MS` gets no further run;
 *   it is written to `<stateDir>/capped/<product>.json` and the daily digest lists it for the owner instead.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hostSetting } from "./keywords.ts";
import { writeAtomic } from "./util.ts";

export const SIGNAL_WINDOW_MS = 7 * 86_400_000;
/** Outcome of the follow-up's marker row of a task handed to the owner's digest instead of an agent session. */
export const TO_DIGEST = "to_digest";
export const ATTEMPT_CAP = 2;
export const ATTEMPT_WINDOW_MS = 7 * 86_400_000;

export type WatchAccess = { url: string | null; project: string; token: string | undefined };
export type RealIssue = { id: string; title: string; users: number; state: string | null };

/** Work states of an issue somebody is fixing right now (or whose fix waits for its release). */
const IN_PROGRESS = new Set(["claimed", "investigating", "pr_open", "fixed"]);

/** One read-only SELECT through watch `POST /v1/sql` (the product's own token may read its own project). */
export async function watchSql(w: WatchAccess, query: string, fetcher: typeof fetch = fetch): Promise<unknown[][]> {
  const base = w.url?.replace(/\/+$/, "");
  if (!base || !w.token) throw new Error("watch url or token not set");
  const res = await fetcher(`${base}/v1/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${w.token}`, "content-type": "application/json" },
    body: JSON.stringify({ project: w.project, query }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`watch answered ${res.status}`);
  const body = (await res.json()) as { rows?: unknown[][] };
  if (!Array.isArray(body.rows)) throw new Error("unexpected answer (no rows)");
  return body.rows;
}

/** `ACME-12` -> 12 for the project, else null. */
export function issueNumber(project: string, shortId: string): number | null {
  const m = /^([A-Za-z0-9_-]+)-(\d+)$/.exec(shortId.trim());
  return m && m[1]?.toLowerCase() === project.toLowerCase() ? Number(m[2]) : null;
}

/**
 * Unresolved issues of the project with at least one errored real user since `sinceMs`, most users first. `only`
 * limits the read to these short ids. `active: false` drops issues whose fix is in progress.
 */
export async function realIssues(
  w: WatchAccess,
  sinceMs: number,
  { only, active = true, fetcher = fetch }: { only?: string[]; active?: boolean; fetcher?: typeof fetch } = {},
): Promise<RealIssue[]> {
  const since = Math.floor(sinceMs);
  const ids = only?.map((s) => issueNumber(w.project, s)).filter((n): n is number => n !== null);
  if (only && !ids?.length) return [];
  const query = `select i.id, i.title, i.work_state, count(distinct e.distinct_id) as users
 from errors e join issues i on i.id = e.issue_id
 where i.status = 'unresolved' and e.ts > ${since} and e.distinct_id is not null${ids ? ` and i.id in (${ids.join(",")})` : ""}
 and e.distinct_id in (select distinct_id from events where ts > ${since} and non_user is null and distinct_id is not null)
 group by i.id order by users desc limit 50`;
  const rows = await watchSql(w, query, fetcher);
  return rows
    .map((r) => ({
      id: `${w.project.toUpperCase()}-${r[0]}`,
      title: String(r[1] ?? ""),
      state: r[2] == null ? null : String(r[2]),
      users: Number(r[3] ?? 0),
    }))
    .filter((i) => i.users > 0 && (!active || !IN_PROGRESS.has(i.state ?? "")));
}

/** A claim (`claimed`/`investigating`, no PR) older than this with no new progress is stale: nobody works on it. */
export const STALE_CLAIM_MS = 6 * 3600_000;
/** Errors after a claim count only once the claim is this old (its fix run is usually done by then). */
export const RECUR_GRACE_MS = 2 * 3600_000;

/** Whether a run of the product that worked on `issue` is still going (ledger row without an end, last 6 h). */
export function runningOn(stateDir: string, product: string, issue: string, now = Date.now()): boolean {
  const file = join(stateDir, "ledger.db");
  if (!existsSync(file)) return false;
  let db: Database;
  try {
    db = new Database(file, { readonly: true });
  } catch {
    return false;
  }
  try {
    const row = db
      .query<{ n: number }, [string, number, string]>(
        "select count(*) as n from runs where product = ? and ended_at is null and started_at > ? and instr(issues, ?) > 0",
      )
      .get(product, now - STALE_CLAIM_MS, `"${issue}"`);
    return (row?.n ?? 0) > 0;
  } finally {
    db.close();
  }
}

/**
 * Issues somebody claimed (`claimed`/`investigating`, no PR yet) that still hurt real users and are not really being
 * worked on: the real-user errors came back AFTER the claim (the claim did not fix it), or the claim is older than
 * `STALE_CLAIM_MS` (the run that claimed it ended without a PR). The bugfix job must look again (the attempt cap still
 * applies). The claim time is the newest `issue_work` row of the issue's current state. A watch without that table
 * answers with an error: the caller treats it as "none" (the plain signal still runs).
 */
export async function recurringClaimed(
  w: WatchAccess,
  sinceMs: number,
  { fetcher = fetch, now = Date.now() }: { fetcher?: typeof fetch; now?: number } = {},
): Promise<RealIssue[]> {
  const since = Math.floor(sinceMs);
  const query = `select i.id, i.title, i.work_state, count(distinct e.distinct_id) as users, max(e.ts) as last_error,
 (select max(w.ts) from issue_work w where w.issue_id = i.id and w.state = i.work_state) as claimed_at
 from errors e join issues i on i.id = e.issue_id
 where i.status = 'unresolved' and i.work_state in ('claimed', 'investigating') and e.ts > ${since}
 and e.distinct_id is not null
 and e.distinct_id in (select distinct_id from events where ts > ${since} and non_user is null and distinct_id is not null)
 group by i.id order by users desc limit 20`;
  const rows = await watchSql(w, query, fetcher);
  return rows
    .filter((r) => {
      const last = Number(r[4] ?? 0);
      const claimed = Number(r[5] ?? 0);
      // no claim row = unknown claim time: leave it alone; a fresh claim gets RECUR_GRACE_MS to work before
      // returning errors count (a live bug keeps erroring while its fix is being made)
      if (!claimed) return false;
      return (last > claimed && claimed < now - RECUR_GRACE_MS) || claimed < now - STALE_CLAIM_MS;
    })
    .map((r) => ({
      id: `${w.project.toUpperCase()}-${r[0]}`,
      title: String(r[1] ?? ""),
      state: r[2] == null ? null : String(r[2]),
      users: Number(r[3] ?? 0),
    }))
    .filter((i) => i.users > 0);
}

/**
 * An issue open this long with nobody on it is work even without a real user (rule 18: target 24 h). 2 h: the host's
 * `kit-sla` wakes the product's bugfix job for such an issue then, and this precheck must name it to that run.
 */
export const AGED_MS = 2 * 3600_000;
/** A claim, an investigation or a PR with no work update for this long holds nothing: the issue is open work again. */
export const STALE_WORK_MS = 24 * 3600_000;
/** An issue may wait for its dated check (`blocked` with an `eta`) this long at most, from its last work update. */
export const CHECK_MAX_MS = 14 * 24 * 3600_000;

const sqlLike = (v: string) => v.replace(/[\\%_]/g, "\\$&").replace(/'/g, "''");

const bookedCheck = (now: number) => `coalesce(json_extract(work, '$.eta'), 0) >= ${Math.floor(now - AGED_MS)}
              and json_extract(work, '$.eta') <= coalesce(json_extract(work, '$.updated_at'), 0) + ${CHECK_MAX_MS}`;

/** Booked checks on issues blocked by this product's runner, including the two-hour grace after the check. */
export async function bookedChecks(
  w: WatchAccess,
  only: string[],
  now: number,
  fetcher?: typeof fetch,
): Promise<Set<string>> {
  const ids = only.map((id) => issueNumber(w.project, id)).filter((id): id is number => id !== null);
  if (!ids.length) return new Set();
  const rows = await watchSql(
    w,
    `select id from issues where status = 'unresolved' and id in (${ids.join(",")})
    and work_state = 'blocked' and work_owner like '${sqlLike(w.project)}-%@%' escape '\\' and (${bookedCheck(now)})`,
    fetcher,
  );
  return new Set(rows.map(([id]) => `${w.project.toUpperCase()}-${id}`));
}

/**
 * Open issues the fix loop owes an answer for, real user or not (`autopilot.md` rule 18): a failed fix (the issue
 * came back after a recorded fix: always, at once), an issue open longer than `AGED_MS` that nobody works on, and a
 * claim / investigation / PR whose last work update is older than `STALE_WORK_MS`. `blocked` by one of the product's
 * own jobs (owner `<product>-<job>@<host>`: a run gave up) is nobody's work after `AGED_MS`: the next run takes it with
 * what the first one left (the attempt cap still applies), except while it waits for a dated check (`eta` at most 14
 * days after that update; owed again `AGED_MS` after it). `blocked` by anybody else stays with its blocker.
 * Oldest first. Watch's synthetic alarms (service silence, monitors) count too: somebody has to end them.
 */
export async function agedIssues(
  w: WatchAccess,
  { fetcher = fetch, now = Date.now() }: { fetcher?: typeof fetch; now?: number } = {},
): Promise<RealIssue[]> {
  const aged = Math.floor(now - AGED_MS);
  const stale = Math.floor(now - STALE_WORK_MS);
  const query = `select id, title, work_state, users_seen from issues where status = 'unresolved' and (
 work_state = 'fix_failed'
 or (coalesce(work_state, 'none') in ('none', 'released', 'wont_fix') and coalesce(opened_at, first_seen) < ${aged})
 or (work_state = 'blocked' and work_owner like '${sqlLike(w.project)}-%@%' escape '\\'
     and coalesce(json_extract(work, '$.updated_at'), 0) < ${aged}
     and not (${bookedCheck(now)}))
 or (work_state in ('claimed', 'investigating', 'pr_open') and coalesce(json_extract(work, '$.updated_at'), 0) < ${stale}))
 order by case when work_state = 'fix_failed' then 0 else 1 end, coalesce(opened_at, first_seen) limit 50`;
  const rows = await watchSql(w, query, fetcher);
  return rows.map((r) => ({
    id: `${w.project.toUpperCase()}-${r[0]}`,
    title: String(r[1] ?? ""),
    state: r[2] == null ? null : String(r[2]),
    users: Number(r[3] ?? 0),
  }));
}

/** Of `only`, the issues whose recorded fix failed (they came back after fixed/released): owed at once, user or not. */
export async function failedFixes(w: WatchAccess, only: string[], fetcher: typeof fetch = fetch): Promise<RealIssue[]> {
  const ids = only.map((s) => issueNumber(w.project, s)).filter((n): n is number => n !== null);
  if (!ids.length) return [];
  const rows = await watchSql(
    w,
    `select id, title, work_state, users_seen from issues where status = 'unresolved' and work_state = 'fix_failed' and id in (${ids.join(",")})`,
    fetcher,
  );
  return rows.map((r) => ({
    id: `${w.project.toUpperCase()}-${r[0]}`,
    title: String(r[1] ?? ""),
    state: "fix_failed",
    users: Number(r[3] ?? 0),
  }));
}

/**
 * Watch marks an issue urgent and nobody took it for this long: it is owed a run, real user or not. A plain regression
 * (closed without a recorded fix) or a spike of server errors names no user, so the event-started run refuses it, and
 * the 2 h rule (`AGED_MS`) is too late: the Hub shows an urgent issue without an owner as an incident after 60 min.
 * 15 min + one tick of the 30 min net + the queue stay under that; a blip that watch clears earlier costs no session.
 */
export const URGENT_UNTAKEN_MS = 15 * 60_000;

/** Of `only`, the urgent issues nobody has worked on for `URGENT_UNTAKEN_MS`, longest waiting first. */
export async function untakenUrgent(
  w: WatchAccess,
  only: string[],
  { fetcher = fetch, now = Date.now() }: { fetcher?: typeof fetch; now?: number } = {},
): Promise<RealIssue[]> {
  const ids = only.map((s) => issueNumber(w.project, s)).filter((n): n is number => n !== null);
  if (!ids.length) return [];
  const rows = await watchSql(
    w,
    `select id, title, work_state, users_seen from issues where status = 'unresolved' and urgent is not null
    and urgent_at <= ${Math.floor(now - URGENT_UNTAKEN_MS)} and coalesce(work_state, 'none') in ('none', 'released', 'wont_fix')
    and id in (${ids.join(",")}) order by urgent_at`,
    fetcher,
  );
  return rows.map((r) => ({
    id: `${w.project.toUpperCase()}-${r[0]}`,
    title: String(r[1] ?? ""),
    state: r[2] == null ? null : String(r[2]),
    users: Number(r[3] ?? 0),
  }));
}

/** The host's team installs (`KIT_TEAM_INSTALLS`, comma-separated install id prefixes): their reports are ours. */
export function teamInstalls(env: Record<string, string | undefined> = process.env): string[] {
  return (hostSetting("KIT_TEAM_INSTALLS", env) ?? "")
    .split(/[\s,]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
}

/** The fields of a Feedback report the signal reads (the feedback module's `TriageReport` plus its install id). */
export type SignalReport = {
  id: string;
  kind: string;
  status: string;
  internal?: boolean;
  deleted?: boolean;
  created_at: number;
  bug_id?: string | null;
  install_id?: string | null;
};

/** An open report a real user sent: not internal, not deleted, not from a team install, not a test or sales mail. */
export function fromRealUser<R extends SignalReport>(
  r: R,
  team: string[],
  classify: (r: R) => unknown = () => null,
): boolean {
  if (r.internal || r.deleted) return false;
  if (r.status !== "new" && r.status !== "triaged") return false;
  const install = (r.install_id ?? "").toLowerCase();
  if (install && team.some((t) => install.startsWith(t))) return false;
  return classify(r) === null;
}

type WorkRow = { issues: string; inputs: string; pr_url: string | null; sessions: number };

/** Runs of the product since `sinceMs` that name `issue` or were given it, newest first ([] = no readable ledger). */
function workOn(stateDir: string, product: string, issue: string, sinceMs: number) {
  const file = join(stateDir, "ledger.db");
  if (!existsSync(file)) return [];
  let db: Database;
  try {
    db = new Database(file, { readonly: true });
  } catch {
    return []; // a runner user that cannot read the machine's ledger counts no attempts (the cap is best effort)
  }
  try {
    // a ledger last opened by an older runner has no `inputs` yet
    const inputs = db
      .query<{ name: string }, []>("pragma table_info(runs)")
      .all()
      .some((c) => c.name === "inputs")
      ? "inputs"
      : "''";
    const ids = (raw: string): string[] => {
      try {
        return raw ? (JSON.parse(raw) as string[]) : [];
      } catch {
        return [];
      }
    };
    return db
      .query<WorkRow, [string, number, string]>(
        `select issues, ${inputs} as inputs, pr_url, sessions from runs where product = ? and started_at > ? and run_id not like '%.%' and instr(issues || ${inputs}, ?) > 0 order by started_at desc`,
      )
      .all(product, sinceMs, `"${issue}"`)
      .map((r) => ({ ...r, issues: ids(r.issues), inputs: ids(r.inputs) }))
      .filter((r) => r.issues.includes(issue) || r.inputs.includes(issue));
  } finally {
    db.close();
  }
}

/**
 * Agent runs of the product that worked on `issue` since `sinceMs` (sessions > 0): the ones that named it and the ones
 * whose session was given it (`inputs`). A session that names no issue still used up an attempt.
 */
export function attempts(stateDir: string, product: string, issue: string, sinceMs: number): number {
  return workOn(stateDir, product, issue, sinceMs).filter((r) => r.sessions > 0).length;
}

/**
 * The product's pull request that is still open for `issue`, null when there is none. A run's PR belongs to the issues
 * the run named; when it named none, to the ones it was given. `isOpen` asks the forge (a PR it cannot read does not
 * hold the issue: the attempt cap still does).
 */
export async function openPrFor(
  stateDir: string,
  product: string,
  issue: string,
  isOpen: (url: string) => Promise<boolean>,
  now = Date.now(),
): Promise<string | null> {
  const urls = workOn(stateDir, product, issue, now - CHECK_MAX_MS)
    .filter((r) => !r.issues.length || r.issues.includes(issue))
    .map((r) => r.pr_url);
  for (const url of new Set(urls)) if (url && (await isOpen(url))) return url;
  return null;
}

/** Splits `ids` into those a new run may take and those it must not (`why` per id): an open PR, or the attempt cap. */
export async function claimable(
  stateDir: string,
  product: string,
  ids: string[],
  isOpen: (url: string) => Promise<boolean>,
  now = Date.now(),
): Promise<{ open: string[]; held: { id: string; why: string }[] }> {
  const open: string[] = [];
  const held: { id: string; why: string }[] = [];
  for (const id of new Set(ids)) {
    const n = attempts(stateDir, product, id, now - ATTEMPT_WINDOW_MS);
    const pr = await openPrFor(stateDir, product, id, isOpen, now);
    if (pr) held.push({ id, why: `${pr} is open for it` });
    else if (n >= ATTEMPT_CAP) held.push({ id, why: `${n} runs worked on it this week` });
    else open.push(id);
  }
  return { open, held };
}

export type Capped = { id: string; title: string; attempts: number; at: number };

const cappedFile = (stateDir: string, product: string) => join(stateDir, "capped", `${product}.json`);

export function readCapped(stateDir: string, product: string): Record<string, Capped> {
  try {
    return JSON.parse(readFileSync(cappedFile(stateDir, product), "utf8")) as Record<string, Capped>;
  } catch {
    return {};
  }
}

/** Notes an issue that reached the attempt cap (once per window; the digest lists it once). */
export function noteCapped(stateDir: string, product: string, c: Omit<Capped, "at">, now = Date.now()): boolean {
  const all = readCapped(stateDir, product);
  const prev = all[c.id];
  if (prev && now - prev.at < ATTEMPT_WINDOW_MS) return false;
  for (const [id, x] of Object.entries(all)) if (now - x.at > 4 * ATTEMPT_WINDOW_MS) delete all[id];
  all[c.id] = { ...c, at: now };
  mkdirSync(join(stateDir, "capped"), { recursive: true });
  writeAtomic(cappedFile(stateDir, product), `${JSON.stringify(all, null, 2)}\n`);
  return true;
}

/** Issues capped since `sinceMs` (for the digest). */
export function cappedSince(stateDir: string, product: string, sinceMs: number): Capped[] {
  return Object.values(readCapped(stateDir, product)).filter((c) => c.at > sinceMs);
}

/** Splits issues into those that may get a run and those at the cap (noting the capped ones). */
export function applyCap(
  stateDir: string,
  product: string,
  issues: RealIssue[],
  now = Date.now(),
): { open: RealIssue[]; capped: (RealIssue & { attempts: number })[] } {
  const open: RealIssue[] = [];
  const capped: (RealIssue & { attempts: number })[] = [];
  for (const i of issues) {
    const n = attempts(stateDir, product, i.id, now - ATTEMPT_WINDOW_MS);
    if (n >= ATTEMPT_CAP) {
      capped.push({ ...i, attempts: n });
      noteCapped(stateDir, product, { id: i.id, title: i.title, attempts: n }, now);
    } else open.push(i);
  }
  return { open, capped };
}

/** Open reports of the app and the support triage's classifier, or why they cannot be read (null = no source). */
export async function openReports(
  env: Record<string, string | undefined>,
  app: string,
): Promise<{ reports: SignalReport[]; classify: (r: SignalReport) => unknown } | null> {
  // the feedback module sits next to this one in the vendored kit; a product may leave it out
  const dir = join(import.meta.dir, "..", "..", "feedback", "src", "report");
  if (!existsSync(join(dir, "support-precheck.ts"))) return null;
  const { adminFrom } = await import(join(dir, "support-precheck.ts"));
  const { classifyReport } = await import(join(dir, "triage.ts"));
  const admin = adminFrom(env);
  if (typeof admin === "string") return null;
  const reports = (await admin.list(app)) as SignalReport[];
  return { reports, classify: classifyReport as (r: SignalReport) => unknown };
}
