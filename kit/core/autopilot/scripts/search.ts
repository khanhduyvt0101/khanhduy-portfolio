#!/usr/bin/env bun
/**
 * Search numbers and index submissions, no agent (kit/core/docs/standards/tracking.md rule 12).
 *
 *   bun kit/core/autopilot/scripts/search.ts collect [--site https://<domain>] [--days 5] [--pages 200] [--queries 500] [--no-health] [--dry-run]
 *   bun kit/core/autopilot/scripts/search.ts submit  [--site https://<domain>] [--state <file>] [--dry-run]
 *
 * `collect` (a daily host timer): Google Search Console and Bing Webmaster daily totals of the last `--days` days
 * (default 5: Google's numbers settle after 2-3 days) as watch `metric` events, one per key and day with a uuid
 * derived from product, key and day, so a re-run replaces nothing and books nothing twice: `gsc_clicks`,
 * `gsc_impressions`, `gsc_position` (average), `gsc_pages` (pages with impressions), `bing_clicks`,
 * `bing_impressions`. Also the top `--pages` pages and `--queries` queries of the last 28 days (clicks, impressions,
 * CTR, average position) and the sitemap pages that had no impression in those 28 days and are older than them, as
 * `search_row` events (props kind page|query, key, clicks, impressions, ctr, position, end, days, lastmod), one per
 * row and window end with a uuid from product, kind, end day and key: the `blog` job's briefing reads the newest
 * window (`kit context --job blog`). Sends with WATCH_URL + WATCH_KEY (the runner's), to the product's watch
 * project, at most 100 items per request (watch's batch limit).
 *
 * `collect` also runs the search-health check (`site-health.ts`, unless `--no-health`): today's `HEALTH_SAMPLE`
 * sitemap URLs crawled the way Google judges them (200 itself, indexable, robots-allowed, self-canonical, reciprocal
 * hreflang, valid JSON-LD, no links to missing pages), Search Console's sitemap errors and URL Inspection of
 * `HEALTH_INSPECT` of them (problems Google saw at a crawl of the last 7 days). Each kind of problem becomes one watch
 * error (fingerprint `site-health/<kind>/<host>`), so the product's bugfix job fixes it like any other error and
 * watch reopens the issue when it comes back. The sample rotates daily, so every URL is seen within days; page
 * quality (`meta`, `headings`, `images`) runs on every sitemap URL each day, so its issue lists every failing page.
 *
 * Sitemaps: the `Sitemap:` lines of robots.txt, else the first of /sitemap.xml, /sitemap-index.xml,
 * /sitemap_index.xml that answers; sitemap indexes are followed (bounded).
 *
 * `submit` (the web pack's deploy script, after the smoke test): the sitemaps to Search Console and Bing, and the
 * sitemap URLs that are new or have a newer `lastmod` since the last submission to IndexNow (Bing, Yandex and
 * others share it). IndexNow needs the site to serve the key: `INDEXNOW_KEY` here and at
 * `https://<domain>/indexnow.txt` (web pack route) or `https://<domain>/<key>.txt`; a site serving neither is
 * skipped with a line. State: `.kit/deploys/search-submitted.json`. Every outcome (per engine and sitemap: submitted,
 * failed, skipped, nothing new; HTTP status; URLs submitted) goes to watch as `marketing.search_submit` (the Hub
 * Marketing page's search section shows the newest per engine) when WATCH_URL + WATCH_KEY are set.
 *
 * Every event both commands send carries `COLLECTOR_PROPS`: `is_internal` (watch never counts the collector as a
 * user: `search_row` used to add one "user" per product and day) and the collector `$lib` `collector/kit-search`. With
 * WATCH_SERVER_TOKEN set (a watch API token with write scope for the project) each batch also carries the server
 * identity header `watch-server-token`, so watch never files the events by the sending host's address.
 *
 * Credentials, each optional (a source without one is skipped with a line, never an error): `GSC_CREDENTIALS`
 * (service account JSON, or a path to it; the account is a user of the Search Console property), or
 * `GSC_TOKEN_COMMAND` (prints an OAuth access token); `GSC_PROPERTY` (default `sc-domain:<domain>`);
 * `BING_WEBMASTER_API_KEY`; `INDEXNOW_KEY`. Exit 0 also when a source fails (the line says why), 1 on bad usage.
 *
 * `DATA_BACKEND_URL` + `DATA_BACKEND_KEY` (optional, `search-backend.ts`): `collect` reads the same numbers through a
 * data backend's typed site intents instead of the engines (the backend holds their credentials); `submit` is unchanged.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  analyticsInput,
  backendHealth,
  backendRows,
  bingRowsOf,
  type DataBackend,
  dataBackend,
  type GscDim,
  gscRowsOf,
} from "./search-backend.ts";
import { checkSite, gscHealth, healthItems } from "./site-health.ts";

const DAY = 86_400_000;
const TIMEOUT = 60_000;

export interface Metric {
  key: string;
  day: string;
  value: number;
  unit: string;
  source: "gsc" | "bing";
}

export const uuidOf = (key: string): string => {
  const h = createHash("sha256").update(key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** watch `/v1/batch` items: event `metric` at noon UTC of its day, stable uuid per product, key and day. */
export function metricItems(product: string, metrics: Metric[]) {
  return metrics.map((m) => ({
    type: "event",
    uuid: uuidOf(`${product}:metric:${m.key}:${m.day}`),
    name: "metric",
    distinct_id: "metric",
    ts: `${m.day}T12:00:00.000Z`,
    environment: "production",
    props: { key: m.key, value: m.value, unit: m.unit, source: m.source, day: m.day, dim: "" },
  }));
}

export const ROW_DAYS = 28;

/** Props of every event this script sends: ours (never a user in watch's counts) and sent by a server lib. */
export const COLLECTOR_PROPS = { is_internal: true, $lib: "collector/kit-search" } as const;

export interface SearchRow {
  kind: "page" | "query";
  key: string;
  clicks: number;
  impressions: number;
  /** clicks / impressions, 0..1, 4 decimals */
  ctr: number;
  position: number;
  lastmod?: string;
}

type GscRow = { keys: string[]; clicks: number; impressions: number; ctr?: number; position: number };

const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;

/**
 * Rows of the 28-day window: the top `pages` pages and `queries` queries by clicks then impressions, and the sitemap
 * pages with no impression in the window whose `lastmod` is before its start (or unknown), at most 100.
 */
export function gscRows(
  pages: GscRow[],
  queries: GscRow[],
  sitemap: { loc: string; lastmod?: string }[],
  start: string,
  limits = { pages: 200, queries: 500 },
): SearchRow[] {
  const top = (rows: GscRow[], kind: SearchRow["kind"], n: number): SearchRow[] =>
    [...rows]
      .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
      .slice(0, n)
      .map((r) => ({
        kind,
        key: r.keys[0] ?? "",
        clicks: r.clicks,
        impressions: r.impressions,
        ctr: round(r.impressions ? r.clicks / r.impressions : 0, 4),
        position: round(r.position, 1),
      }));
  const seen = new Set(pages.filter((p) => p.impressions > 0).map((p) => p.keys[0]));
  const unseen = sitemap
    .filter((e) => !seen.has(e.loc) && (!e.lastmod || e.lastmod.slice(0, 10) < start))
    .slice(0, 100)
    .map(
      (e): SearchRow => ({
        kind: "page",
        key: e.loc,
        clicks: 0,
        impressions: 0,
        ctr: 0,
        position: 0,
        ...(e.lastmod ? { lastmod: e.lastmod.slice(0, 10) } : {}),
      }),
    );
  return [...top(pages, "page", limits.pages), ...unseen, ...top(queries, "query", limits.queries)];
}

/** watch `/v1/batch` items: event `search_row` at noon UTC of the window's end, stable uuid per row and window. */
export function rowItems(product: string, end: string, rows: SearchRow[]) {
  return rows.map((r) => ({
    type: "event",
    uuid: uuidOf(`${product}:search_row:${r.kind}:${end}:${r.key}`),
    name: "search_row",
    distinct_id: "metric",
    ts: `${end}T12:00:00.000Z`,
    environment: "production",
    props: { ...COLLECTOR_PROPS, source: "gsc", end, days: ROW_DAYS, ...r },
  }));
}

/** Search Console rows by `date` (totals) and by `date,page` (pages with impressions) -> metrics per day. */
export function gscMetrics(
  totals: { keys: string[]; clicks: number; impressions: number; position: number }[],
  pages: { keys: string[]; impressions: number }[],
): Metric[] {
  const out: Metric[] = [];
  const pageCount = new Map<string, number>();
  for (const p of pages)
    if (p.impressions > 0) pageCount.set(p.keys[0] ?? "", (pageCount.get(p.keys[0] ?? "") ?? 0) + 1);
  for (const r of totals) {
    const day = r.keys[0] ?? "";
    out.push({ key: "gsc_clicks", day, value: r.clicks, unit: "count", source: "gsc" });
    out.push({ key: "gsc_impressions", day, value: r.impressions, unit: "count", source: "gsc" });
    out.push({ key: "gsc_position", day, value: Math.round(r.position * 10) / 10, unit: "rank", source: "gsc" });
    out.push({ key: "gsc_pages", day, value: pageCount.get(day) ?? 0, unit: "count", source: "gsc" });
  }
  return out;
}

/** Bing `GetRankAndTrafficStats` rows (`Date: "/Date(<ms>)/"`) -> metrics of the days since `fromDay`. */
export function bingMetrics(rows: { Date: string; Clicks: number; Impressions: number }[], fromDay: string): Metric[] {
  const out: Metric[] = [];
  for (const r of rows) {
    const ms = Number(/\d+/.exec(r.Date)?.[0]);
    if (!ms) continue;
    const day = new Date(ms).toISOString().slice(0, 10);
    if (day < fromDay) continue;
    out.push({ key: "bing_clicks", day, value: r.Clicks, unit: "count", source: "bing" });
    out.push({ key: "bing_impressions", day, value: r.Impressions, unit: "count", source: "bing" });
  }
  return out;
}

/** `<loc>` and `<lastmod>` of a sitemap or the `<loc>` of a sitemap index's children. */
export function parseSitemap(xml: string): { index: boolean; entries: { loc: string; lastmod?: string }[] } {
  const index = /<sitemapindex[\s>]/.test(xml);
  const entries = [...xml.matchAll(/<(?:url|sitemap)>([\s\S]*?)<\/(?:url|sitemap)>/g)].flatMap((m) => {
    const loc = /<loc>\s*([^<\s]+)\s*<\/loc>/.exec(m[1] ?? "")?.[1];
    const lastmod = /<lastmod>\s*([^<\s]+)\s*<\/lastmod>/.exec(m[1] ?? "")?.[1];
    return loc ? [{ loc: loc.replace(/&amp;/g, "&"), ...(lastmod ? { lastmod } : {}) }] : [];
  });
  return { index, entries };
}

/** Sitemap paths tried in order when robots.txt names no sitemap that answers. */
export const SITEMAP_PATHS = ["/sitemap.xml", "/sitemap-index.xml", "/sitemap_index.xml"];
/** Sitemap indexes are followed this many levels deep and through at most this many sitemap files in all. */
export const SITEMAP_DEPTH = 2;
export const SITEMAP_FILES = 50;

export type Get = (url: string) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
const httpGet: Get = (url) => fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });

const bare = (host: string) => host.replace(/^www\./, "");

/** `Sitemap:` lines of a robots.txt on the site's own domain (with or without `www.`), in order, once each. */
export function robotsSitemaps(robots: string, site: URL): string[] {
  const urls = [...robots.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)].flatMap((m) => {
    try {
      const url = new URL(m[1] ?? "");
      return bare(url.hostname) === bare(site.hostname) ? [url.href] : [];
    } catch {
      return [];
    }
  });
  return [...new Set(urls)];
}

const isSitemap = async (url: string, get: Get) => {
  const r = await get(url).catch(() => null);
  return !!r?.ok && /<(?:urlset|sitemapindex)[\s>]/.test(await r.text().catch(() => ""));
};

/**
 * The site's sitemaps: every `Sitemap:` line of robots.txt that answers with a sitemap, else the first of
 * `SITEMAP_PATHS` that does; none = `[]`.
 */
export async function findSitemaps(site: URL, get: Get = httpGet): Promise<string[]> {
  const robots = await get(`${site.origin}/robots.txt`)
    .then((r) => (r.ok ? r.text() : ""))
    .catch(() => "");
  const listed: string[] = [];
  for (const url of robotsSitemaps(robots, site)) if (await isSitemap(url, get)) listed.push(url);
  if (listed.length) return listed;
  for (const path of SITEMAP_PATHS) if (await isSitemap(`${site.origin}${path}`, get)) return [`${site.origin}${path}`];
  return [];
}

/**
 * The page entries of these sitemaps, following sitemap indexes (bounded by `SITEMAP_DEPTH` and `SITEMAP_FILES`,
 * each file read once). A top sitemap that does not answer throws; a child that does not is skipped.
 */
export async function sitemapEntries(
  roots: string[],
  get: Get = httpGet,
): Promise<{ loc: string; lastmod?: string }[]> {
  const seen = new Set<string>();
  const out: { loc: string; lastmod?: string }[] = [];
  let level = roots;
  for (let depth = 0; level.length && depth <= SITEMAP_DEPTH; depth++) {
    const next: string[] = [];
    for (const url of level) {
      if (seen.has(url) || seen.size >= SITEMAP_FILES) continue;
      seen.add(url);
      const response = await get(url).catch((e: Error) => {
        if (depth === 0) throw e;
        return null;
      });
      if (!response?.ok) {
        if (depth === 0) throw new Error(`${url}: HTTP ${response?.status}`);
        continue;
      }
      const map = parseSitemap(await response.text());
      if (map.index) next.push(...map.entries.map((e) => e.loc));
      else out.push(...map.entries);
    }
    level = next;
  }
  return out;
}

const NO_SITEMAP = `no sitemap found (robots.txt Sitemap: lines, ${SITEMAP_PATHS.join(", ")})`;

/** URLs to send to IndexNow: never sent before, or a `lastmod` after the last time they were sent. */
export function changedUrls(entries: { loc: string; lastmod?: string }[], sent: Record<string, string>): string[] {
  return entries
    .filter((e) => {
      const at = sent[e.loc];
      return !at || (e.lastmod !== undefined && Date.parse(e.lastmod) > Date.parse(at));
    })
    .map((e) => e.loc);
}

// ---------------------------------------------------------------- I/O (not unit-tested; dry-run prints it)

const b64url = (data: ArrayBuffer | string) =>
  Buffer.from(typeof data === "string" ? data : new Uint8Array(data)).toString("base64url");

export async function googleToken(): Promise<string | null> {
  const command = process.env.GSC_TOKEN_COMMAND?.trim();
  if (command) {
    const run = Bun.spawnSync(["sh", "-c", command], { stdout: "pipe", stderr: "pipe" });
    if (run.exitCode !== 0) throw new Error(`GSC_TOKEN_COMMAND exited with ${run.exitCode}`);
    return run.stdout.toString().trim();
  }
  const raw = process.env.GSC_CREDENTIALS?.trim();
  if (!raw) return null;
  const account = JSON.parse(raw.startsWith("{") ? raw : readFileSync(raw, "utf8")) as {
    client_email: string;
    private_key: string;
    token_uri?: string;
  };
  const now = Math.floor(Date.now() / 1000);
  const uri = account.token_uri ?? "https://oauth2.googleapis.com/token";
  const claims = { iss: account.client_email, scope: "https://www.googleapis.com/auth/webmasters", aud: uri };
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ ...claims, iat: now, exp: now + 3600 }))}`;
  const der = Buffer.from(account.private_key.replace(/-----[^-]+-----|\s/g, ""), "base64");
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const response = await fetch(uri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${b64url(signature)}`,
    }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!response.ok) throw new Error(`Google token: HTTP ${response.status}`);
  return ((await response.json()) as { access_token: string }).access_token;
}

export const gscProperty = (domain: string) => process.env.GSC_PROPERTY?.trim() || `sc-domain:${domain}`;
export const gscBase = (domain: string) =>
  `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(gscProperty(domain))}`;

async function gscQuery(token: string, domain: string, body: object) {
  const response = await fetch(`${gscBase(domain)}/searchAnalytics/query`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!response.ok) throw new Error(`Search Console: HTTP ${response.status}`);
  return ((await response.json()) as { rows?: never[] }).rows ?? [];
}

const bing = async (method: string, params: Record<string, string>, body?: object) => {
  const key = process.env.BING_WEBMASTER_API_KEY?.trim() ?? "";
  const url = `https://ssl.bing.com/webmaster/api.svc/json/${method}?${new URLSearchParams({ ...params, apikey: key })}`;
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json; charset=utf-8" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!response.ok)
    throw Object.assign(new Error(`Bing ${method}: HTTP ${response.status}`), { status: response.status });
  return ((await response.json()) as { d?: unknown }).d;
};

/** Sitemap URLs the daily search-health check crawls, and of those how many it asks URL Inspection about. */
export const HEALTH_SAMPLE = 40;
export const HEALTH_INSPECT = 8;

/**
 * Search health (`site-health.ts`): the crawler checks on today's sample of sitemap URLs plus Search Console's own
 * view (sitemap errors, URL Inspection), as watch error items: one issue per kind for the product's bugfix job.
 */
async function healthFor(
  site: URL,
  product: string,
  day: string,
  data: DataBackend | null,
): Promise<ReturnType<typeof healthItems>> {
  const res = await checkSite(site, { sample: HEALTH_SAMPLE });
  const problems = [...res.problems];
  const domain = site.hostname.replace(/^www\./, "");
  try {
    if (data) problems.push(...(await backendHealth(data, gscProperty(domain), res.urls, HEALTH_INSPECT)));
    else {
      const token = await googleToken();
      if (token) problems.push(...(await gscHealth(token, domain, res.urls, HEALTH_INSPECT)));
    }
  } catch (error) {
    console.log(`health gsc: failed (${masked((error as Error).message)})`);
  }
  console.log(
    `health: ${res.checked} of ${res.sitemapUrls} sitemap URLs, ${res.links} links checked, ${problems.length} problems`,
  );
  for (const p of problems.slice(0, 20)) console.log(`  ${p.kind} ${p.url}: ${p.detail}`);
  return healthItems(product, day, problems, site.origin);
}

/** A search engine whose numbers were not read today: one watch issue per engine and site, never only a log line. */
export function readFailure(product: string, day: string, engine: "google" | "bing", host: string, why: string) {
  return {
    type: "error",
    uuid: uuidOf(`${product}:search-read:${engine}:${day}`),
    ts: new Date().toISOString(),
    level: "error",
    environment: "production",
    service: "search-collect",
    logentry: { message: `Search numbers of ${host} not read from ${engine}: ${why}` },
    fingerprint: ["search-read", engine, host],
    tags: { engine, source: "kit-search" },
  };
}

async function collect(
  site: URL,
  product: string,
  days: number,
  limits: { pages: number; queries: number },
  dryRun: boolean,
  health = true,
): Promise<void> {
  const domain = site.hostname.replace(/^www\./, "");
  const end = new Date(Date.now() - DAY).toISOString().slice(0, 10);
  const start = new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
  const rowStart = new Date(Date.now() - ROW_DAYS * DAY).toISOString().slice(0, 10);
  const metrics: Metric[] = [];
  let rows: SearchRow[] = [];
  const failed: ReturnType<typeof readFailure>[] = [];
  const data = dataBackend();
  if (data) console.log("search data: through DATA_BACKEND_URL");
  try {
    const token = data ? null : await googleToken();
    const query = (body: { startDate: string; endDate: string; dimensions: GscDim[]; rowLimit?: number }) =>
      data
        ? backendRows(data, "site.search_analytics", analyticsInput("google", gscProperty(domain), body)).then((r) =>
            gscRowsOf(r, body.dimensions),
          )
        : gscQuery(token as string, domain, body);
    if (!data && !token) console.log("gsc: skipped (no GSC_CREDENTIALS or GSC_TOKEN_COMMAND)");
    else {
      const totals = await query({ startDate: start, endDate: end, dimensions: ["date"] });
      const pages = await query({
        startDate: start,
        endDate: end,
        dimensions: ["date", "page"],
        rowLimit: 25_000,
      });
      const got = gscMetrics(totals, pages);
      metrics.push(...got);
      console.log(`gsc: ${got.length / 4} days`);
      const window = { startDate: rowStart, endDate: end, rowLimit: 25_000 };
      const [byPage, byQuery] = await Promise.all([
        query({ ...window, dimensions: ["page"] }),
        query({ ...window, dimensions: ["query"], rowLimit: limits.queries }),
      ]);
      const sitemap = await findSitemaps(site)
        .then((maps) => {
          if (!maps.length) throw new Error(NO_SITEMAP);
          return sitemapEntries(maps);
        })
        .catch((e: Error) => {
          console.log(`sitemap: ${e.message} (no pages-without-impressions rows)`);
          return [];
        });
      rows = gscRows(byPage, byQuery, sitemap, rowStart, limits);
      const count = (k: string, zero: boolean) =>
        rows.filter((r) => r.kind === k && (r.impressions === 0) === zero).length;
      console.log(
        `gsc rows ${rowStart}..${end}: ${count("page", false)} pages, ${count("query", false)} queries, ${count("page", true)} sitemap pages without impressions`,
      );
    }
  } catch (error) {
    console.log(`gsc: failed (${masked((error as Error).message)})`);
    failed.push(readFailure(product, end, "google", domain, masked((error as Error).message)));
  }
  try {
    if (!data && !process.env.BING_WEBMASTER_API_KEY?.trim()) console.log("bing: skipped (no BING_WEBMASTER_API_KEY)");
    else {
      const rows = data
        ? bingRowsOf(
            await backendRows(
              data,
              "site.search_analytics",
              analyticsInput("bing", `${site.origin}/`, { startDate: start, dimensions: ["date"] }),
            ),
          )
        : ((await bing("GetRankAndTrafficStats", { siteUrl: `${site.origin}/` })) as Parameters<typeof bingMetrics>[0]);
      const got = bingMetrics(rows ?? [], start);
      metrics.push(...got);
      console.log(`bing: ${got.length / 2} days`);
    }
  } catch (error) {
    console.log(`bing: failed (${masked((error as Error).message)})`);
    failed.push(readFailure(product, end, "bing", domain, masked((error as Error).message)));
  }
  const issues = health ? await healthFor(site, product, new Date().toISOString().slice(0, 10), data) : [];
  const items = [...metricItems(product, metrics), ...rowItems(product, end, rows), ...issues, ...failed];
  const url = process.env.WATCH_URL?.trim();
  const key = process.env.WATCH_KEY?.trim();
  if (dryRun || !url || !key) {
    console.log(dryRun ? "dry run: not sent" : "not sent: WATCH_URL or WATCH_KEY is not set");
    for (const m of metrics) console.log(`  ${m.day} ${m.key} ${m.value}`);
    for (const r of rows.slice(0, 5))
      console.log(`  ${r.kind} ${r.key} ${r.clicks}/${r.impressions} pos ${r.position}`);
    return;
  }
  if (await sendToWatch(url, key, items))
    console.log(
      `watch: sent ${metrics.length} metric and ${rows.length} search_row events, ${issues.length} search-health errors`,
    );
}

/** ingest headers: the project key, plus the server identity when a write token is configured */
export function watchHeaders(key: string, serverToken?: string): Record<string, string> {
  const h: Record<string, string> = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  if (serverToken?.trim()) h["watch-server-token"] = serverToken.trim();
  return h;
}

/** POST the items to watch in batches; false (with a line) when a batch is refused. */
async function sendToWatch(url: string, key: string, items: object[]): Promise<boolean> {
  let sent = 0;
  for (const batch of chunks(items, BATCH)) {
    const response = await fetch(`${url.replace(/\/+$/, "")}/v1/batch`, {
      method: "POST",
      headers: watchHeaders(key, process.env.WATCH_SERVER_TOKEN),
      body: JSON.stringify({ items: batch }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (!response.ok) {
      console.log(`watch: HTTP ${response.status} after ${sent} of ${items.length} events (a re-run resends them)`);
      return false;
    }
    sent += batch.length;
  }
  return true;
}

export const SUBMIT_EVENT = "marketing.search_submit";

/** One `submit` outcome: an engine and sitemap (IndexNow: all sitemaps), what happened, the HTTP status, URLs. */
export interface Submission {
  engine: "google" | "bing" | "indexnow";
  sitemap: string | null;
  result: "submitted" | "failed" | "skipped" | "nothing_new";
  /** the engine's HTTP status; null when no request was made or it failed before an answer */
  status: number | null;
  /** URLs submitted: the sitemap's pages for a sitemap, the URL list for IndexNow; 0 when not submitted */
  urls: number;
  note?: string;
}

/** watch `/v1/batch` items: one `marketing.search_submit` event per outcome, all at the submission's time. */
export function submitItems(product: string, at: string, subs: Submission[]) {
  return subs.map((s) => ({
    type: "event",
    uuid: uuidOf(`${product}:${SUBMIT_EVENT}:${at}:${s.engine}:${s.sitemap ?? ""}`),
    name: SUBMIT_EVENT,
    distinct_id: "metric",
    ts: at,
    environment: "production",
    props: {
      ...COLLECTOR_PROPS,
      source: "kit-search",
      engine: s.engine,
      sitemap: s.sitemap,
      result: s.result,
      status_code: s.status,
      urls_submitted: s.urls,
      ...(s.note ? { note: s.note } : {}),
    },
  }));
}

/** An error text without the credentials this script holds (a request URL may carry the Bing key). */
const masked = (text: string) =>
  [process.env.BING_WEBMASTER_API_KEY, process.env.INDEXNOW_KEY]
    .map((k) => k?.trim())
    .filter((k): k is string => !!k)
    .reduce((t, k) => t.split(k).join("<key>"), text);
const statusOf = (error: unknown) => {
  const s = (error as { status?: unknown })?.status;
  return typeof s === "number" ? s : null;
};

/** watch accepts at most 100 items per `/v1/batch` request. */
export const BATCH = 100;

export const chunks = <T>(list: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/** Where a site may serve its IndexNow key: the web pack route, then the protocol's default `/<key>.txt`. */
export const keyFiles = (site: URL, key: string) => [`${site.origin}/indexnow.txt`, `${site.origin}/${key}.txt`];

/** The first key file that answers with the key (a submission the engines cannot verify is refused anyway). */
async function servedKeyLocation(site: URL, key: string): Promise<string | null> {
  for (const url of keyFiles(site, key)) {
    const r = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) }).catch(() => null);
    if (r?.ok && (await r.text()).trim() === key) return url;
  }
  return null;
}

export async function submit(site: URL, stateFile: string, dryRun: boolean, product: string): Promise<Submission[]> {
  const domain = site.hostname.replace(/^www\./, "");
  const sitemaps = await findSitemaps(site);
  if (!sitemaps.length) console.log(`sitemap: ${NO_SITEMAP}`);
  const say = (line: string) => console.log(dryRun ? `dry run: would ${line}` : line);
  const subs: Submission[] = [];
  const pages = new Map<string, number>();
  const pagesOf = async (sitemap: string) => {
    if (!pages.has(sitemap)) pages.set(sitemap, (await sitemapEntries([sitemap]).catch(() => [])).length);
    return pages.get(sitemap) ?? 0;
  };
  const skip = (engine: Submission["engine"], note: string) =>
    subs.push({ engine, sitemap: null, result: "skipped", status: null, urls: 0, note });
  try {
    const token = await googleToken();
    if (!token) {
      console.log("gsc sitemap: skipped (no GSC_CREDENTIALS or GSC_TOKEN_COMMAND)");
      skip("google", "no GSC_CREDENTIALS or GSC_TOKEN_COMMAND");
    }
    if (token && !sitemaps.length) skip("google", "no sitemap found");
    for (const sitemap of token ? sitemaps : []) {
      if (dryRun) say(`submit ${sitemap} to Search Console`);
      else {
        const r = await fetch(`${gscBase(domain)}/sitemaps/${encodeURIComponent(sitemap)}`, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(TIMEOUT),
        });
        console.log(`gsc sitemap ${sitemap}: ${r.ok ? "submitted" : `HTTP ${r.status}`}`);
        subs.push({
          engine: "google",
          sitemap,
          result: r.ok ? "submitted" : "failed",
          status: r.status,
          urls: r.ok ? await pagesOf(sitemap) : 0,
        });
      }
    }
  } catch (error) {
    console.log(`gsc sitemap: failed (${masked((error as Error).message)})`);
    subs.push({
      engine: "google",
      sitemap: null,
      result: "failed",
      status: statusOf(error),
      urls: 0,
      note: masked((error as Error).message),
    });
  }
  if (!process.env.BING_WEBMASTER_API_KEY?.trim()) {
    console.log("bing sitemap: skipped (no BING_WEBMASTER_API_KEY)");
    skip("bing", "no BING_WEBMASTER_API_KEY");
  } else if (!sitemaps.length) skip("bing", "no sitemap found");
  else
    for (const sitemap of sitemaps) {
      if (dryRun) say(`submit ${sitemap} to Bing`);
      else
        try {
          await bing("SubmitFeed", {}, { siteUrl: `${site.origin}/`, feedUrl: sitemap });
          console.log(`bing sitemap ${sitemap}: submitted`);
          subs.push({ engine: "bing", sitemap, result: "submitted", status: 200, urls: await pagesOf(sitemap) });
        } catch (error) {
          const note = masked((error as Error).message);
          console.log(`bing sitemap ${sitemap}: failed (${note})`);
          subs.push({ engine: "bing", sitemap, result: "failed", status: statusOf(error), urls: 0, note });
        }
    }
  await indexNow(site, sitemaps, stateFile, dryRun, say, subs);
  if (dryRun || !subs.length) return subs;
  const url = process.env.WATCH_URL?.trim();
  const key = process.env.WATCH_KEY?.trim();
  if (!url || !key) console.log("watch: submissions not sent (WATCH_URL or WATCH_KEY is not set)");
  else
    try {
      if (await sendToWatch(url, key, submitItems(product, new Date().toISOString(), subs)))
        console.log(`watch: sent ${subs.length} ${SUBMIT_EVENT} events`);
    } catch (error) {
      console.log(`watch: failed (${masked((error as Error).message)})`);
    }
  return subs;
}

async function indexNow(
  site: URL,
  sitemaps: string[],
  stateFile: string,
  dryRun: boolean,
  say: (line: string) => void,
  subs: Submission[],
): Promise<void> {
  const sitemap = sitemaps.length ? sitemaps.join(" ") : null;
  const out = (result: Submission["result"], status: number | null, urls: number, note?: string) =>
    subs.push({ engine: "indexnow", sitemap, result, status, urls, ...(note ? { note } : {}) });
  const key = process.env.INDEXNOW_KEY?.trim();
  if (!key) {
    console.log("indexnow: skipped (no INDEXNOW_KEY)");
    return void out("skipped", null, 0, "no INDEXNOW_KEY");
  }
  try {
    const sent: Record<string, string> = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
    const urls = changedUrls(await sitemapEntries(sitemaps), sent)
      .filter((u) => new URL(u).hostname === site.hostname)
      .slice(0, 10_000);
    if (!urls.length) {
      console.log("indexnow: nothing new");
      return void out("nothing_new", null, 0);
    }
    const keyLocation = await servedKeyLocation(site, key);
    if (!keyLocation) {
      const note = `the site serves the key at neither ${keyFiles(site, "<key>").join(" nor ")}`;
      console.log(`indexnow: skipped (${note})`);
      return void out("skipped", null, 0, note);
    }
    if (dryRun) return say(`send ${urls.length} URLs to IndexNow (key at ${keyLocation.replace(key, "<key>")})`);
    const r = await fetch("https://api.indexnow.org/indexnow", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ host: site.hostname, key, keyLocation, urlList: urls }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    console.log(`indexnow: ${urls.length} URLs, HTTP ${r.status}`);
    if (!r.ok) return void out("failed", r.status, 0);
    out("submitted", r.status, urls.length);
    const at = new Date().toISOString();
    for (const u of urls) sent[u] = at;
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, `${JSON.stringify(sent, null, 1)}\n`);
  } catch (error) {
    const note = masked((error as Error).message);
    console.log(`indexnow: failed (${note})`);
    out("failed", statusOf(error), 0, note);
  }
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const opt = (name: string) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const manifest = existsSync(".kit/manifest.json")
    ? (JSON.parse(readFileSync(".kit/manifest.json", "utf8")) as { product: { id: string; domain?: string } })
    : undefined;
  const siteArg = opt("site") ?? (manifest?.product.domain ? `https://${manifest.product.domain}` : undefined);
  if ((command !== "collect" && command !== "submit") || !siteArg) {
    console.error(
      "usage: search.ts collect|submit [--site https://<domain>] [--days N] [--pages N] [--queries N] [--no-health] [--state F] [--dry-run]",
    );
    process.exit(1);
  }
  const site = new URL(siteArg);
  const dryRun = rest.includes("--dry-run");
  const product = process.env.WATCH_PROJECT?.trim() || manifest?.product.id || site.hostname;
  if (command === "collect") {
    const limits = { pages: Number(opt("pages") ?? 200), queries: Number(opt("queries") ?? 500) };
    await collect(site, product, Math.max(1, Number(opt("days") ?? 5)), limits, dryRun, !rest.includes("--no-health"));
  } else await submit(site, opt("state") ?? join(".kit", "deploys", "search-submitted.json"), dryRun, product);
}
