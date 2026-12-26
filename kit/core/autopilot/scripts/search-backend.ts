/**
 * Optional data backend for `search.ts collect` (reads only).
 *
 * With `DATA_BACKEND_URL` and `DATA_BACKEND_KEY` set, the daily collect reads the Search Console and Bing numbers, and
 * the search-health check its sitemap status and URL Inspection, through the backend's typed site intents instead of
 * calling Google and Bing itself: one metered place for every data read of the fleet, with the engines' credentials
 * held by the backend. Unset = today's direct calls, unchanged. Submissions (sitemaps, IndexNow) always go to the
 * engines directly: they are writes.
 *
 * Wire: `POST <url>/v1/<intent>`, `authorization: Bearer <key>`, flat JSON input; answer
 * `{ok, data: row[], meta: {coverage, ...}, error?: {code, message}}`.
 * - `site.search_analytics` {engine: google|bing, site, since, until, dimensions, fresh, limit}
 *   -> rows {query, page, country, device, date (YYYY-MM-DD), clicks, impressions, ctr, position}
 * - `site.sitemaps` {engine, site} -> rows {path, errors, warnings, ...}
 * - `site.inspect` {engine, site, urls} -> rows {url, verdict, coverage_state, indexing_state, robots_state,
 *   page_fetch_state, last_crawl_at, ...}
 * No answer, a 5xx or a 429 is tried again (`RETRY_AFTER_MS`): the reads are free and repeatable, and one bad second
 * must not cost the day's rows. An error answer after that, or a job instead of rows (`meta.coverage` "pending"),
 * fails that source like an engine error: a line plus one watch issue (`readFailure` in search.ts); the collect exits 0.
 */
import {
  daySample,
  type Inspection,
  inspectionProblems,
  liveSitemaps,
  type Problem,
  type SitemapStatus,
  sitemapProblems,
} from "./site-health.ts";

const TIMEOUT = 60_000;
/** Waits before the 2nd, 3rd and 4th try. */
export const RETRY_AFTER_MS = [5_000, 30_000, 60_000];

export interface DataBackend {
  url: string;
  key: string;
}

export type GscDim = "query" | "page" | "country" | "device" | "date";

/** The backend from the environment, or null (then the collect calls the engines itself). */
export function dataBackend(env: Record<string, string | undefined> = process.env): DataBackend | null {
  const url = env.DATA_BACKEND_URL?.trim().replace(/\/+$/, "");
  const key = env.DATA_BACKEND_KEY?.trim();
  return url && key ? { url, key } : null;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** The backend's answer; no answer, a 5xx or a 429 is tried again, the last try's outcome stands. */
async function post(b: DataBackend, intent: string, input: Record<string, unknown>, fetchImpl: Fetch, waits: number[]) {
  for (const wait of [...waits, null]) {
    const answer = fetchImpl(`${b.url}/v1/${intent}`, {
      method: "POST",
      headers: { authorization: `Bearer ${b.key}`, "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (wait === null) return answer;
    const response = await answer.catch(() => null);
    if (response && response.status < 500 && response.status !== 429) return response;
    await Bun.sleep(wait);
  }
  throw new Error("unreachable");
}

/** One intent call; the rows, or an Error naming the backend's code (never the key). */
export async function backendRows(
  b: DataBackend,
  intent: string,
  input: Record<string, unknown>,
  fetchImpl: Fetch = fetch,
  waits: number[] = RETRY_AFTER_MS,
): Promise<Record<string, unknown>[]> {
  const response = await post(b, intent, input, fetchImpl, waits);
  const body = (await response.json().catch(() => null)) as {
    ok?: boolean;
    data?: unknown;
    meta?: { coverage?: string };
    error?: { code?: string; message?: string };
  } | null;
  if (!response.ok || !body?.ok) {
    const why = body?.error
      ? `${String(body.error.code ?? "error").slice(0, 40)}: ${String(body.error.message ?? "").slice(0, 200)}`.trim()
      : "no envelope";
    // The answer's text is the backend's: never let it carry the key into a log line.
    throw new Error(`data backend ${intent}: HTTP ${response.status} ${why}`.replaceAll(b.key, "***"));
  }
  if (body.meta?.coverage === "pending") throw new Error(`data backend ${intent}: answered a job, not rows`);
  if (!Array.isArray(body.data)) return [];
  return body.data.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
}

/** Search Console `searchAnalytics/query` body -> the intent input (final data, as the direct call reads). */
export function analyticsInput(
  engine: "google" | "bing",
  site: string,
  body: { startDate: string; endDate?: string; dimensions: GscDim[]; rowLimit?: number },
): Record<string, unknown> {
  return {
    engine,
    site,
    since: body.startDate,
    ...(body.endDate ? { until: body.endDate } : {}),
    dimensions: body.dimensions,
    fresh: false,
    limit: body.rowLimit ?? 1000,
  };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** Intent rows -> Search Console rows (`keys` in the order of `dimensions`). */
export function gscRowsOf(rows: Record<string, unknown>[], dimensions: GscDim[]) {
  return rows.map((r) => ({
    keys: dimensions.map((d) => str(r[d]) ?? ""),
    clicks: num(r.clicks),
    impressions: num(r.impressions),
    ctr: num(r.ctr),
    position: num(r.position),
  }));
}

/** Intent rows by date (engine bing) -> `GetRankAndTrafficStats` rows, so `bingMetrics` reads both alike. */
export function bingRowsOf(rows: Record<string, unknown>[]) {
  return rows.flatMap((r) => {
    const ms = Date.parse(`${str(r.date) ?? ""}T00:00:00Z`);
    return Number.isFinite(ms)
      ? [{ Date: `/Date(${ms})/`, Clicks: num(r.clicks), Impressions: num(r.impressions) }]
      : [];
  });
}

/** Intent rows -> the sitemap status the health check reads. */
export function sitemapsOf(rows: Record<string, unknown>[]): SitemapStatus[] {
  return rows.map((r) => ({ path: str(r.path) ?? "", errors: num(r.errors), warnings: num(r.warnings) }));
}

/** Intent rows -> URL Inspection results the health check reads. */
export function inspectionsOf(rows: Record<string, unknown>[]): Inspection[] {
  return rows.map((r) => ({
    url: str(r.url) ?? "",
    verdict: str(r.verdict),
    coverageState: str(r.coverage_state),
    indexingState: str(r.indexing_state),
    robotsTxtState: str(r.robots_state),
    pageFetchState: str(r.page_fetch_state),
    lastCrawlTime: str(r.last_crawl_at),
  }));
}

/** The health check's Search Console part through the backend: sitemap errors + URL Inspection of `inspect` URLs. */
export async function backendHealth(
  b: DataBackend,
  property: string,
  urls: string[],
  inspect: number,
  fetchImpl: Fetch = fetch,
): Promise<Problem[]> {
  const site = { engine: "google", site: property };
  const maps = await backendRows(b, "site.sitemaps", site, fetchImpl);
  const problems = sitemapProblems(await liveSitemaps(sitemapsOf(maps), property));
  const sample = daySample(urls, inspect);
  if (!sample.length) return problems;
  const inspected = await backendRows(b, "site.inspect", { ...site, urls: sample }, fetchImpl);
  return [...problems, ...inspectionProblems(inspectionsOf(inspected))];
}
