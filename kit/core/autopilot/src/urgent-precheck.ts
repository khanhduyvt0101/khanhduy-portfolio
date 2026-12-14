/**
 * Zero-token precheck of the frequent outage `bugfix` job (`docs/standards/autopilot.md` rule 14): run a fix session
 * only when watch holds an unclaimed urgent production issue of this product, or a health URL fails. The job keeps
 * `source: "watch-urgent"` (the bugfix default), so the run then claims that issue itself.
 *
 *   bun kit/core/autopilot/src/urgent-precheck.ts [--health <url>[,<url>...]]
 *
 * Exit 0 = work waiting (run the job), 1 = nothing to do (the runner ends silently, no session), 2 = cannot tell
 * (watch not configured or not answering: reported as a failed run, never read as "nothing").
 * Watch URL and project come from `kit.config.ts` (`services.watch` / `autopilot.watch`). Token: the product's own
 * project token (`autopilot.watch.readTokenEnv`, default `WATCH_TOKEN`; watch lets a per-project ci token read its
 * own issues), else the runner's write token (`tokenEnv`).
 */
import { loadSettings } from "./config.ts";
import type { Settings } from "./types.ts";

export type PrecheckResult = { code: 0 | 1 | 2; line: string; issue?: string; issues?: string[] };

/** The product's own token first: the precheck must not need a token that can read every product. */
export function precheckToken(s: Settings, env: Record<string, string | undefined>): string | undefined {
  return env[s.watch.readTokenEnv]?.trim() || env[s.watch.tokenEnv]?.trim() || undefined;
}

/** Pauses between Watch reads of one precheck: a Watch restart or a slow link must not end the check at once. */
export const PRECHECK_RETRY_MS = [2_000, 5_000];

export async function urgentPrecheck(
  watch: { url: string | null; project: string; token: string | undefined },
  health: string[],
  fetcher: typeof fetch = fetch,
  pauses: number[] = PRECHECK_RETRY_MS,
): Promise<PrecheckResult> {
  let last: PrecheckResult = { code: 2, line: "urgent precheck: not run" };
  for (let attempt = 0; attempt <= pauses.length; attempt++) {
    if (attempt) await Bun.sleep(pauses[attempt - 1] ?? 0);
    last = await urgentOnce(watch, health, fetcher);
    // only a transient read (time limit, network, 429/5xx) is read again; an answer or a config gap is final
    if (last.code !== 2 || !/timed out|abort|network|fetch failed|ECONN|socket|answered (429|5\d\d)/i.test(last.line))
      return last;
  }
  return last;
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
          line: `urgent precheck: ${first.short_id ?? "an issue"} is urgent and unclaimed`,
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
  const r = await loadSettings(process.cwd())
    .then((s) => urgentPrecheck({ ...s.watch, token: precheckToken(s, process.env) }, health))
    .catch((e: unknown): PrecheckResult => ({ code: 2, line: `urgent precheck: ${String(e)}` }));
  (r.code === 2 ? console.error : console.log)(r.line);
  process.exit(r.code);
}
