/**
 * Zero-token precheck of the frequent outage `bugfix` job (`docs/standards/autopilot.md` rules 14 and 18): run a fix
 * session only when a health URL fails (a real outage), or watch holds an unclaimed urgent production issue of this
 * product that hit a real user (`signal.ts`: an errored distinct id with real-user events in the last 7 days) and
 * took fewer than `ATTEMPT_CAP` agent runs this week (a failed recorded fix counts without a real user: watch marks
 * it urgent when it comes back; so does an urgent issue nobody took for 15 min, `untakenUrgent`). An issue at the cap gets no further run: it is noted for the
 * owner's daily digest (`<stateDir>/capped/`). The job keeps `source: "watch-urgent"` (the bugfix default); the
 * precheck names the issue to take (`KIT_URGENT_ISSUE:`), so the run claims that one, not a capped or unreal one.
 * An event-started run (`autopilot trigger --issue`, env `KIT_ISSUE`) checks that issue only.
 *
 *   bun kit/core/autopilot/src/urgent-precheck.ts [--health <url>[,<url>...]] [--all-issues]
 *
 * `--all-issues` keeps every urgent issue (jobs that keep our own machines running, where no user is involved).
 *
 * Exit 0 = work waiting (run the job), 1 = nothing to do (the runner ends silently, no session), 2 = cannot tell
 * (watch not configured or not answering: reported as a failed run, never read as "nothing").
 * Watch URL and project come from `kit.config.ts` (`services.watch` / `autopilot.watch`). Token: the product's own
 * project token (`autopilot.watch.readTokenEnv`, default `WATCH_TOKEN`; watch lets a per-project ci token read its
 * own issues), else the runner's write token (`tokenEnv`).
 */
import { loadSettings } from "./config.ts";
import { applyCap, failedFixes, realIssues, SIGNAL_WINDOW_MS, untakenUrgent } from "./signal.ts";
import type { Settings } from "./types.ts";

export type PrecheckResult = { code: 0 | 1 | 2; line: string; issue?: string; issues?: string[] };

/** The product's own token first: the precheck must not need a token that can read every product. */
export function precheckToken(s: Settings, env: Record<string, string | undefined>): string | undefined {
  return env[s.watch.readTokenEnv]?.trim() || env[s.watch.tokenEnv]?.trim() || undefined;
}

/** Pauses between Watch reads of one precheck: a Watch restart or a slow link must not end the check at once. */
export const PRECHECK_RETRY_MS = [2_000, 5_000];

/** Real-user filter and attempt cap of the urgent issues (off = every urgent issue counts, as before). */
export type UrgentFilter = { stateDir: string; product: string; issue?: string | null; now?: number } | null;

export async function urgentPrecheck(
  watch: { url: string | null; project: string; token: string | undefined },
  health: string[],
  fetcher: typeof fetch = fetch,
  pauses: number[] = PRECHECK_RETRY_MS,
  filter: UrgentFilter = null,
): Promise<PrecheckResult> {
  let last: PrecheckResult = { code: 2, line: "urgent precheck: not run" };
  for (let attempt = 0; attempt <= pauses.length; attempt++) {
    if (attempt) await Bun.sleep(pauses[attempt - 1] ?? 0);
    last = await urgentOnce(watch, health, fetcher);
    if (last.code === 0 && filter && last.issues?.length) last = await realOnly(watch, last, fetcher, filter);
    // only a transient read (time limit, network, 429/5xx) is read again; an answer or a config gap is final
    if (last.code !== 2 || !/timed out|abort|network|fetch failed|ECONN|socket|answered (429|5\d\d)/i.test(last.line))
      return last;
  }
  return last;
}

/** Keeps the urgent issues that hit a real user and are under the attempt cap; names the first one to claim. */
async function realOnly(
  watch: { url: string | null; project: string; token: string | undefined },
  found: PrecheckResult,
  fetcher: typeof fetch,
  f: NonNullable<UrgentFilter>,
): Promise<PrecheckResult> {
  const now = f.now ?? Date.now();
  const wanted = f.issue ? [f.issue] : (found.issues ?? []);
  try {
    const real = await realIssues(watch, now - SIGNAL_WINDOW_MS, { only: wanted, active: false, fetcher });
    // a regression after a recorded fix is owed at once, real user or not (rule 18): our fix did not hold
    for (const i of await failedFixes(watch, wanted, fetcher).catch(() => []))
      if (!real.some((x) => x.id === i.id)) real.push(i);
    // an urgent issue nobody took is owed a run too: without a user it would wait for the 2 h rule, red on the Hub
    for (const i of await untakenUrgent(watch, wanted, { fetcher, now }).catch(() => []))
      if (!real.some((x) => x.id === i.id)) real.push(i);
    const { open, capped } = applyCap(f.stateDir, f.product, real, now);
    const notes = [
      wanted.length > real.length
        ? `${wanted.length - real.length} without a real user (a run after 15 min with nobody on it)`
        : "",
      capped.length ? `capped (owner digest): ${capped.map((c) => `${c.id} after ${c.attempts} runs`).join(", ")}` : "",
    ].filter(Boolean);
    const first = open[0];
    const tail = notes.length ? `; ${notes.join("; ")}` : "";
    return first
      ? {
          code: 0,
          line: `urgent precheck: ${first.id} is urgent and ${first.users ? `hit ${first.users} real user(s)` : "nobody is on it"}${tail}\nKIT_URGENT_ISSUE: ${first.id}`,
          issue: first.id,
          issues: open.map((i) => i.id),
        }
      : { code: 1, line: `urgent precheck: nothing urgent hit a real user for ${watch.project}${tail}` };
  } catch (error) {
    return {
      code: 2,
      line: `urgent precheck: real-user read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function urgentOnce(
  watch: { url: string | null; project: string; token: string | undefined },
  health: string[],
  fetcher: typeof fetch,
): Promise<PrecheckResult> {
  for (const url of health) {
    const ok = await fetcher(url, { signal: AbortSignal.timeout(15_000) })
      .then((r) => r.ok)
      .catch(() => false);
    if (!ok) return { code: 0, line: `urgent precheck: ${url} is not healthy` };
  }
  const base = watch.url?.replace(/\/+$/, "");
  if (!base || !watch.token) return { code: 2, line: "urgent precheck: watch url or token not set" };
  const url = new URL(`${base}/v1/urgent`);
  url.searchParams.set("project", watch.project);
  url.searchParams.set("unclaimed", "1");
  url.searchParams.set("limit", "10");
  try {
    const res = await fetcher(url, {
      headers: { authorization: `Bearer ${watch.token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { code: 2, line: `urgent precheck: watch answered ${res.status}` };
    const body = (await res.json()) as { issues?: { short_id?: string }[] };
    if (!Array.isArray(body.issues)) return { code: 2, line: "urgent precheck: unexpected answer (no issues)" };
    const first = body.issues[0];
    return first
      ? {
          code: 0,
          line: `urgent precheck: ${first.short_id ?? "an issue"} is urgent and unclaimed${first.short_id ? `\nKIT_URGENT_ISSUE: ${first.short_id}` : ""}`,
          issue: first.short_id,
          issues: body.issues.map((i) => i.short_id).filter((id): id is string => !!id),
        }
      : { code: 1, line: `urgent precheck: nothing urgent for ${watch.project}` };
  } catch (error) {
    return { code: 2, line: `urgent precheck: ${error instanceof Error ? error.message : String(error)}` };
  }
}

if (import.meta.main) {
  const i = process.argv.indexOf("--health");
  const health = i > 0 ? (process.argv[i + 1] ?? "").split(",").filter(Boolean) : [];
  const all = process.argv.includes("--all-issues");
  const r = await loadSettings(process.cwd())
    .then((s) =>
      urgentPrecheck(
        { ...s.watch, token: precheckToken(s, process.env) },
        health,
        fetch,
        PRECHECK_RETRY_MS,
        all ? null : { stateDir: s.stateDir, product: s.product, issue: process.env.KIT_ISSUE?.trim() || null },
      ),
    )
    .catch((e: unknown): PrecheckResult => ({ code: 2, line: `urgent precheck: ${String(e)}` }));
  (r.code === 2 ? console.error : console.log)(r.line);
  process.exit(r.code);
}
