import { parseFixes } from "./issues.ts";
import { kit } from "./kit.ts";
import type { Exec, Settings } from "./types.ts";

/**
 * A release ships every fix already merged before it, not only the run's own: a fix merged by a merge-only job, by
 * hand, or by a squash that dropped its `Fixes:` trailer stayed `fixed` on Watch for ever (the Hub's "fixed on main,
 * waiting for release" note expires after 30 days). After each successful release the runner asks Watch for the
 * product's issues in work state `fixed` and marks `released` each one whose recorded fix is an ancestor of the
 * released commit: the work state's commit, the merge commit of its PR, or a commit carrying `Fixes: <id>`.
 */
export interface FixedIssue {
  id: string;
  commit: string | null;
  pr_url: string | null;
}

/** How many commits of the released history are read for `Fixes:` trailers. */
export const TRAILER_DEPTH = 2000;

/** Issues of the product in Watch work state `fixed` (any status: a fix resolves the issue). Null = cannot tell. */
export async function fixedIssues(
  s: Settings,
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): Promise<FixedIssue[] | null> {
  const base = s.watch.url?.replace(/\/+$/, "");
  const token = env[s.watch.readTokenEnv]?.trim() || env[s.watch.tokenEnv]?.trim();
  if (!base || !token) return null;
  const url = new URL(`${base}/v1/issues`);
  url.searchParams.set("project", s.watch.project);
  url.searchParams.set("work_state", "fixed");
  url.searchParams.set("status", "all");
  url.searchParams.set("limit", "500");
  const res = await fetcher(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return null;
  const j = (await res.json()) as {
    issues?: { short_id?: string; work?: { state?: string | null; commit?: string | null; pr_url?: string | null } }[];
  };
  return (j.issues ?? [])
    .filter((i) => i.short_id && i.work?.state === "fixed")
    .map((i) => ({
      id: String(i.short_id).toUpperCase(),
      commit: i.work?.commit ?? null,
      pr_url: i.work?.pr_url ?? null,
    }));
}

/** Merge commit of a merged PR through the product's `kit forge`, null when unknown. */
export function prMergeCommit(s: Settings, exec: Exec, dir: string): (url: string) => Promise<string | null> {
  return async (url) => {
    const r = await kit(s, exec, dir, `forge pr view ${JSON.stringify(url)}`, 60).catch(() => null);
    const pr = (r?.data as { pr?: { mergeCommit?: string | null } } | undefined)?.pr;
    return r?.code === 0 && pr?.mergeCommit ? pr.mergeCommit : null;
  };
}

/**
 * Which of `issues` the release at `sha` ships, with the commit that proves it. Git runs in `dir`, which must hold
 * `sha`; a fix commit this checkout does not have is not shipped (it cannot be an ancestor of a commit it has).
 */
export async function shippedFixes(
  exec: Exec,
  dir: string,
  sha: string,
  issues: FixedIssue[],
  mergeCommitOf: (prUrl: string) => Promise<string | null> = async () => null,
): Promise<{ id: string; commit: string }[]> {
  if (!issues.length || !/^[0-9a-f]{7,64}$/i.test(sha)) return [];
  const git = (args: string[]) => exec(["git", "-c", "safe.directory=*", ...args], { cwd: dir, timeoutS: 120 });
  const ancestor = async (c: string) =>
    /^[0-9a-f]{7,64}$/i.test(c) && (await git(["merge-base", "--is-ancestor", c, sha])).code === 0;
  // Trailers anywhere in the released history: every commit there is shipped by definition (newest first: the map
  // keeps an issue's newest trailer).
  const trailer = new Map<string, { hash: string; at: number }>();
  const log = await git(["log", `-n${TRAILER_DEPTH}`, "--format=%H%x01%ct%x01%B%x00", sha]);
  if (log.code === 0)
    for (const entry of log.stdout.split("\0")) {
      const [hash, at, body] = entry.trim().split("\x01");
      if (!hash || !body) continue;
      for (const id of parseFixes(body)) if (!trailer.has(id)) trailer.set(id, { hash, at: Number(at) || 0 });
    }
  /** Commit time of a commit this checkout has; null when it has not. */
  const timeOf = async (c: string) => {
    if (!/^[0-9a-f]{7,64}$/i.test(c)) return null;
    const r = await git(["show", "-s", "--format=%ct", `${c}^{commit}`]);
    return r.code === 0 && /^\d+$/.test(r.stdout.trim()) ? Number(r.stdout.trim()) : null;
  };
  const out: { id: string; commit: string }[] = [];
  for (const i of issues) {
    if (i.commit && (await ancestor(i.commit))) {
      out.push({ id: i.id, commit: i.commit });
      continue;
    }
    const merged = i.pr_url ? await mergeCommitOf(i.pr_url).catch(() => null) : null;
    if (merged && (await ancestor(merged))) {
      out.push({ id: i.id, commit: merged });
      continue;
    }
    const t = trailer.get(i.id);
    if (!t) continue;
    // a trailer older than the fix Watch recorded is an earlier fix of the same issue (it came back and was fixed
    // again): that one is not shipped yet. A trailer from the fix's squash or later counts (its commit is newer).
    const recorded = i.commit ? await timeOf(i.commit) : null;
    if (recorded !== null && t.at < recorded) continue;
    out.push({ id: i.id, commit: t.hash });
  }
  return out;
}

/** `fixedIssues` + `shippedFixes` for one release; never throws (a failed sweep never fails a release). */
export async function sweepReleased(
  s: Settings,
  exec: Exec,
  dir: string,
  sha: string,
  env: Record<string, string | undefined>,
  o: { fetcher?: typeof fetch; skip?: string[] } = {},
): Promise<{ id: string; commit: string }[]> {
  try {
    const skip = new Set((o.skip ?? []).map((x) => x.toUpperCase()));
    const fixed = (await fixedIssues(s, env, o.fetcher)) ?? [];
    return await shippedFixes(
      exec,
      dir,
      sha,
      fixed.filter((i) => !skip.has(i.id)),
      prMergeCommit(s, exec, dir),
    );
  } catch {
    return [];
  }
}
