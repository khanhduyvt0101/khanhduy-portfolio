/**
 * Error check for a gradual rollout: how many NEW error events did watch receive for this release since the stage
 * started? Reads watch's `POST /v1/sql` (one read-only SELECT) with a read token from the deploy machine's
 * environment: WATCH_URL (API base) and WATCH_READ_TOKEN. Without both the check is skipped (`checked: false`).
 *
 * The release id is the product's git sha, shared by every Worker, process and browser bundle of that commit, so a
 * bare "errors of this release" count also sees other services and errors the previous release already had (an
 * upstream provider failing). Two filters keep the count to what the rolled-out code caused:
 * - `service`: only events whose watch `service` is one of these (the names the code passes to its telemetry init).
 * - new issues only (default): an event does not count when its issue was also seen on another release since
 *   `lookbackMs` (default 7 days) before the stage started; that includes the old version still serving the rest of
 *   the traffic. An existing error that only gets more frequent is left to health checks and watch alerts.
 * Reads go to watch's production data (its default read class): preview and development events never count.
 * An unanswered query during a short Watch restart is asked again (`WatchRetry`, about 30 s) before it counts as
 * unchecked.
 */
import type { ErrorCheck } from "./rollout.ts";

export interface ErrorScope {
  /** Count only events of these watch services (e.g. "worker-api"; comma lists allowed); unset = every service. */
  service?: string | string[];
  /** Count only issues this release introduced (default true); false counts every error event of the release. */
  newIssuesOnly?: boolean;
  /** How far before the stage start an issue seen on another release counts as already known (default 7 days). */
  lookbackMs?: number;
}

export const DEFAULT_LOOKBACK_MS = 7 * 24 * 3600_000;

/** The SELECT, its parameters and a label for the result; exported so tests run the exact text against SQLite. */
export function errorsQuery(release: string, sinceMs: number, scope: ErrorScope = {}) {
  const services = (Array.isArray(scope.service) ? scope.service : [scope.service ?? ""])
    .flatMap((s) => s.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  let query = "select count(*) as n from errors e where e.release = ? and e.ts >= ? and e.level in ('error', 'fatal')";
  const params: unknown[] = [release, sinceMs];
  if (services.length) {
    query += ` and e.service in (${services.map(() => "?").join(", ")})`;
    params.push(...services);
  }
  const newOnly = scope.newIssuesOnly !== false;
  if (newOnly) {
    query += " and not exists (select 1 from errors p where p.issue_id = e.issue_id and p.release <> ? and p.ts >= ?)";
    params.push(release, sinceMs - (scope.lookbackMs ?? DEFAULT_LOOKBACK_MS));
  }
  const on = services.length ? ` on ${services.join(", ")}` : "";
  return { query, params, label: `${newOnly ? "new " : ""}error events for ${release}${on}` };
}

/**
 * How an unanswered Watch query is asked again. Watch restarts for a few seconds when a new Kit revision is installed
 * on its host; a rollout that reads that gap as "errors unknown" decides on health alone, and a caller that fails
 * closed on it rolls a healthy canary back. Only a passing gap is retried: a 5xx/429 answer, no connection, a
 * timeout. Missing settings, a 4xx and an unreadable answer are final at once. After the tries the last answer is
 * returned (`checked: false`) and the caller decides on it as before.
 */
export interface WatchRetry {
  /** Queries in all (default 7; 1 = no retry). */
  tries?: number;
  /** Pause between them (default 5 s). */
  pauseMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
}

export const WATCH_RETRY = { tries: 7, pauseMs: 5_000 } as const;

type Answer = ErrorCheck & { passing?: boolean };

async function askOnce(
  project: string,
  release: string,
  sinceMs: number,
  fetcher: typeof fetch,
  scope: ErrorScope,
  url: string,
  token: string,
): Promise<Answer> {
  const { query, params, label } = errorsQuery(release, sinceMs, scope);
  try {
    const response = await fetcher(`${url.replace(/\/+$/, "")}/v1/sql`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ project, query, params }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      return {
        errors: 0,
        checked: false,
        detail: `watch answered ${response.status}`,
        passing: response.status >= 500 || response.status === 429,
      };
    const body = (await response.json()) as { rows?: unknown[] };
    const first = body.rows?.[0];
    const n = Array.isArray(first) ? Number(first[0]) : Number((first as { n?: unknown } | undefined)?.n);
    if (!Number.isFinite(n)) return { errors: 0, checked: false, detail: "unexpected answer from watch" };
    return { errors: n, checked: true, detail: `${n} ${label}` };
  } catch (error) {
    // no connection, a reset or the timeout: Watch is (re)starting or the network blinked
    return { errors: 0, checked: false, detail: error instanceof Error ? error.message : String(error), passing: true };
  }
}

export async function errorsSince(
  project: string,
  release: string,
  sinceMs: number,
  fetcher: typeof fetch = fetch,
  scope: ErrorScope = {},
  retry: WatchRetry = {},
): Promise<ErrorCheck> {
  const url = process.env.WATCH_URL;
  const token = process.env.WATCH_READ_TOKEN;
  if (!url || !token) return { errors: 0, checked: false, detail: "WATCH_URL / WATCH_READ_TOKEN not set" };
  const tries = Math.max(1, retry.tries ?? WATCH_RETRY.tries);
  const sleep = retry.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  let answer = await askOnce(project, release, sinceMs, fetcher, scope, url, token);
  let asked = 1;
  while (!answer.checked && answer.passing && asked < tries) {
    await sleep(retry.pauseMs ?? WATCH_RETRY.pauseMs);
    const before = answer.detail;
    answer = await askOnce(project, release, sinceMs, fetcher, scope, url, token);
    if (answer.checked) answer.detail += ` (after ${asked} unanswered: ${before})`;
    asked++;
  }
  if (!answer.checked && asked > 1) answer.detail += ` (${asked} tries)`;
  const { passing: _, ...check } = answer;
  return check;
}
