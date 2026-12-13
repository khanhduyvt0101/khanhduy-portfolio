import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BATCH,
  bingMetrics,
  changedUrls,
  chunks,
  findSitemaps,
  type Get,
  gscMetrics,
  gscRows,
  keyFiles,
  metricItems,
  parseSitemap,
  robotsSitemaps,
  rowItems,
  SITEMAP_FILES,
  SUBMIT_EVENT,
  sitemapEntries,
  submit,
  submitItems,
  watchHeaders,
} from "./scripts/search.ts";
import { resolveSettings } from "./src/config.ts";
import { searchBrief } from "./src/growth.ts";
import { schedule } from "./src/main.ts";

// Search numbers feed the growth review; a re-run must replace nothing (stable uuid per key and day).
test("search collector: daily metric events with stable ids; IndexNow gets only new or changed URLs", () => {
  const gsc = gscMetrics(
    [{ keys: ["2026-12-01"], clicks: 4, impressions: 120, position: 8.26 }],
    [
      { keys: ["2026-12-01"], impressions: 3 },
      { keys: ["2026-12-01"], impressions: 0 },
      { keys: ["2026-12-01"], impressions: 9 },
    ],
  );
  expect(Object.fromEntries(gsc.map((m) => [m.key, m.value]))).toEqual({
    gsc_clicks: 4,
    gsc_impressions: 120,
    gsc_position: 8.3,
    gsc_pages: 2,
  });
  const bing = bingMetrics(
    [
      { Date: "/Date(1795996800000)/", Clicks: 1, Impressions: 30 },
      { Date: "/Date(1796515200000)/", Clicks: 2, Impressions: 40 },
    ],
    "2026-12-01",
  );
  expect(bing.map((m) => `${m.day} ${m.key} ${m.value}`)).toEqual([
    "2026-12-06 bing_clicks 2",
    "2026-12-06 bing_impressions 40",
  ]);
  const [a] = metricItems("demo", gsc);
  const [again] = metricItems(
    "demo",
    gscMetrics([{ keys: ["2026-12-01"], clicks: 5, impressions: 1, position: 1 }], []),
  );
  expect(a).toMatchObject({
    name: "metric",
    ts: "2026-12-01T12:00:00.000Z",
    props: { key: "gsc_clicks", day: "2026-12-01" },
  });
  expect(again?.uuid).toBe(a?.uuid as string);
  expect(metricItems("other", gsc)[0]?.uuid).not.toBe(a?.uuid as string);

  const map = parseSitemap(`<?xml version="1.0"?><urlset>
    <url><loc>https://demo.example/</loc></url>
    <url><loc>https://demo.example/blog/a</loc><lastmod>2026-12-05</lastmod></url>
    <url><loc>https://demo.example/blog/b</loc><lastmod>2026-11-01</lastmod></url></urlset>`);
  expect(map.index).toBe(false);
  const sent = {
    "https://demo.example/": "2026-12-01T00:00:00Z",
    "https://demo.example/blog/a": "2026-12-01T00:00:00Z",
  };
  expect(changedUrls(map.entries, sent)).toEqual(["https://demo.example/blog/a", "https://demo.example/blog/b"]);
  expect(
    parseSitemap("<sitemapindex><sitemap><loc>https://demo.example/s1.xml</loc></sitemap></sitemapindex>").index,
  ).toBe(true);
});

// The blog job picks its task from these rows; a re-run on the same day must book each row once.
test("search rows: top pages/queries, old sitemap pages without impressions, stable ids, batches of 100", () => {
  const g = (key: string, clicks: number, impressions: number, position: number) => ({
    keys: [key],
    clicks,
    impressions,
    position,
  });
  const site = "https://demo.example";
  const rows = gscRows(
    [g(`${site}/a`, 1, 900, 6.04), g(`${site}/b`, 30, 400, 3), g(`${site}/c`, 0, 0, 0)],
    [g("demo tool", 2, 300, 8.26), g("demo", 25, 200, 1.2), g("rare", 0, 3, 40)],
    [
      { loc: `${site}/a` },
      { loc: `${site}/old`, lastmod: "2026-10-01" },
      { loc: `${site}/new`, lastmod: "2026-12-05" },
      { loc: `${site}/c` },
    ],
    "2026-11-10",
    { pages: 1, queries: 2 },
  );
  expect(rows.map((r) => `${r.kind} ${r.key} ${r.clicks}/${r.impressions} ${r.ctr} ${r.position}`)).toEqual([
    `page ${site}/b 30/400 0.075 3`,
    `page ${site}/old 0/0 0 0`,
    `page ${site}/c 0/0 0 0`,
    "query demo 25/200 0.125 1.2",
    "query demo tool 2/300 0.0067 8.3",
  ]);
  const items = rowItems("demo", "2026-12-07", rows);
  expect(items[0]).toMatchObject({
    name: "search_row",
    ts: "2026-12-07T12:00:00.000Z",
    props: { kind: "page", key: `${site}/b`, end: "2026-12-07", days: 28, source: "gsc" },
  });
  expect(rowItems("demo", "2026-12-07", rows)[3]?.uuid).toBe(items[3]?.uuid as string);
  expect(rowItems("demo", "2026-12-08", rows)[3]?.uuid).not.toBe(items[3]?.uuid as string);
  expect(new Set(items.map((i) => i.uuid)).size).toBe(items.length);
  expect(keyFiles(new URL(`${site}/x`), "k1")).toEqual([`${site}/indexnow.txt`, `${site}/k1.txt`]);
  expect(
    chunks(
      Array.from({ length: 250 }, (_, i) => i),
      BATCH,
    ).map((c) => c.length),
  ).toEqual([100, 100, 50]);

  const brief = searchBrief(
    [
      ...rowItems("demo", "2026-12-07", [
        ...gscRows(
          [g(`${site}/a`, 1, 900, 6), g(`${site}/b`, 30, 400, 3), g(`${site}/d`, 3, 60, 9)],
          [g("demo tool", 2, 300, 8.3), g("demo", 25, 200, 1.2), g("deep", 0, 40, 18)],
          [{ loc: `${site}/old` }],
          "2026-11-10",
        ),
      ]).map((i) => ({ ...i.props, win_end: i.props.end, lastmod: i.props.lastmod ?? null })),
    ],
    site,
  );
  expect(brief.site_ctr).toStartWith("2.5% (34 clicks / 1360 impressions");
  expect(brief.low_ctr_pages).toEqual(["/a · 900 impr · 1 clicks · CTR 0.1% · pos 6"]);
  expect(brief.rank_5_20_queries).toEqual([
    '"demo tool" · 300 impr · 2 clicks · CTR 0.7% · pos 8.3',
    '"deep" · 40 impr · 0 clicks · CTR 0.0% · pos 18',
  ]);
  expect(brief.pages_without_impressions).toEqual(["/old (no lastmod)"]);
  expect(brief.window).toBe("28 days to 2026-12-07");
});

test("search collector entry: a no-agent schedule entry only when autopilot.search is set", () => {
  const repo = "/tmp/demo";
  const entries = (search?: { schedule?: string; command?: string; submit?: string }) =>
    (
      schedule(resolveSettings({ autopilot: { product: "demo", jobs: [], ...(search ? { search } : {}) } }, repo, {}))
        .data.entries as { id: string; cron: string; command: string }[]
    ).filter((e) => e.id === "demo-search");
  expect(entries()).toEqual([]);
  expect(entries({ schedule: "daily 04:20" })[0]).toMatchObject({
    cron: "20 4 * * *",
    command: "bun kit/core/autopilot/scripts/search.ts collect",
  });
  expect(entries({ schedule: "daily 04:20", command: "wrap bun x" })[0]?.command).toBe("wrap bun x");
  // submit only: no schedule entry, the runner runs it after each verified release
  expect(entries({ submit: "wrap bun s" })).toEqual([]);
});

// A site may serve its sitemap at /sitemap-index.xml (named in robots.txt) and nothing at /sitemap.xml.
test("sitemaps: robots.txt Sitemap: lines first, then the usual paths; indexes followed, bounded", async () => {
  const site = new URL("https://demo.example/x");
  const web = (pages: Record<string, string>): Get & { hits: string[] } => {
    const hits: string[] = [];
    const get = async (url: string) => {
      hits.push(url);
      const body = pages[url];
      return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => body ?? "" };
    };
    return Object.assign(get, { hits });
  };
  const urlset = (...locs: string[]) => `<urlset>${locs.map((l) => `<url><loc>${l}</loc></url>`).join("")}</urlset>`;
  const index = (...locs: string[]) =>
    `<sitemapindex>${locs.map((l) => `<sitemap><loc>${l}</loc></sitemap>`).join("")}</sitemapindex>`;
  const s = "https://demo.example";

  expect(
    robotsSitemaps(
      `User-agent: *\nSitemap: ${s}/sitemap-index.xml\nsitemap:${s}/sitemap-index.xml\n  SITEMAP: https://www.demo.example/b.xml\nSitemap: https://other.example/s.xml\nSitemap: not a url`,
      site,
    ),
  ).toEqual([`${s}/sitemap-index.xml`, "https://www.demo.example/b.xml"]);

  // robots.txt names an index; /sitemap.xml is a 404 page
  const astro = web({
    [`${s}/robots.txt`]: `Sitemap: ${s}/sitemap-index.xml`,
    [`${s}/sitemap-index.xml`]: index(`${s}/sitemap-0.xml`, `${s}/missing.xml`),
    [`${s}/sitemap-0.xml`]: urlset(`${s}/`, `${s}/blog/a`),
  });
  const found = await findSitemaps(site, astro);
  expect(found).toEqual([`${s}/sitemap-index.xml`]);
  expect((await sitemapEntries(found, astro)).map((e) => e.loc)).toEqual([`${s}/`, `${s}/blog/a`]);

  // no robots.txt: the first usual path that answers with a sitemap (an HTML 200 page is not one)
  const plain = web({ [`${s}/sitemap.xml`]: "<html>not found</html>", [`${s}/sitemap_index.xml`]: urlset(`${s}/`) });
  expect(await findSitemaps(site, plain)).toEqual([`${s}/sitemap_index.xml`]);
  expect(await findSitemaps(site, web({}))).toEqual([]);
  // a robots.txt sitemap that does not answer falls back to the usual paths
  expect(
    await findSitemaps(
      site,
      web({ [`${s}/robots.txt`]: `Sitemap: ${s}/gone.xml`, [`${s}/sitemap.xml`]: urlset(`${s}/`) }),
    ),
  ).toEqual([`${s}/sitemap.xml`]);

  // a top sitemap that fails throws; loops and deep or wide indexes stay bounded
  await expect(sitemapEntries([`${s}/gone.xml`], web({}))).rejects.toThrow("HTTP 404");
  const loop = web({
    [`${s}/a.xml`]: index(`${s}/a.xml`, `${s}/b.xml`),
    [`${s}/b.xml`]: index(`${s}/a.xml`, `${s}/c.xml`),
  });
  expect(await sitemapEntries([`${s}/a.xml`], loop)).toEqual([]);
  expect(loop.hits).toEqual([`${s}/a.xml`, `${s}/b.xml`, `${s}/c.xml`]);
  const deep = web({
    [`${s}/1.xml`]: index(`${s}/2.xml`),
    [`${s}/2.xml`]: index(`${s}/3.xml`),
    [`${s}/3.xml`]: index(`${s}/4.xml`),
    [`${s}/4.xml`]: urlset(`${s}/deep`),
  });
  expect(await sitemapEntries([`${s}/1.xml`], deep)).toEqual([]);
  expect(deep.hits).not.toContain(`${s}/4.xml`);
  const many = Array.from({ length: SITEMAP_FILES + 20 }, (_, i) => `${s}/m${i}.xml`);
  const wide = web({
    [`${s}/wide.xml`]: index(...many),
    ...Object.fromEntries(many.map((m, i) => [m, urlset(`${s}/p${i}`)])),
  });
  expect((await sitemapEntries([`${s}/wide.xml`], wide)).length).toBe(SITEMAP_FILES - 1);
});

// The collector is not a person: its rows must never add a "user" to watch's active counts, and they must stay in the
// prod project (a server lib), like every other collector event.
test("collector events: search_row and submissions are internal with a collector lib", () => {
  const [row] = rowItems("demo", "2026-12-07", [
    { kind: "page", key: "https://demo.example/", clicks: 1, impressions: 2, ctr: 0.5, position: 3 },
  ]);
  expect(row?.props).toMatchObject({ is_internal: true, $lib: "collector/kit-search", kind: "page" });
  const at = "2026-12-09T10:00:00.000Z";
  const subs = submitItems("demo", at, [
    { engine: "google", sitemap: "https://demo.example/sitemap.xml", result: "submitted", status: 200, urls: 12 },
    { engine: "indexnow", sitemap: null, result: "skipped", status: null, urls: 0, note: "no INDEXNOW_KEY" },
  ]);
  expect(subs.map((e) => e.name)).toEqual([SUBMIT_EVENT, SUBMIT_EVENT]);
  expect(subs[0]).toMatchObject({
    ts: at,
    distinct_id: "metric",
    environment: "production",
    props: {
      is_internal: true,
      $lib: "collector/kit-search",
      engine: "google",
      sitemap: "https://demo.example/sitemap.xml",
      result: "submitted",
      status_code: 200,
      urls_submitted: 12,
    },
  });
  expect(subs[1]?.props).toMatchObject({ result: "skipped", note: "no INDEXNOW_KEY", status_code: null });
  expect(new Set(subs.map((e) => e.uuid)).size).toBe(2);
  expect(
    submitItems("demo", at, [{ engine: "google", sitemap: null, result: "failed", status: 500, urls: 0 }])[0]?.uuid,
  ).toBe(
    submitItems("demo", at, [{ engine: "google", sitemap: null, result: "failed", status: 403, urls: 0 }])[0]
      ?.uuid as string,
  );
});

// After a deploy the Hub shows what each engine answered: one event per engine and sitemap reaches watch.
test("submit: Bing per sitemap with its status, IndexNow URL count, outcomes sent to watch without the keys", async () => {
  const s = "https://demo.example";
  const env = { ...process.env };
  const realFetch = globalThis.fetch;
  const posted: { url: string; body: string }[] = [];
  const pages: Record<string, string> = {
    [`${s}/robots.txt`]: `Sitemap: ${s}/sitemap.xml`,
    [`${s}/sitemap.xml`]: `<urlset><url><loc>${s}/</loc></url><url><loc>${s}/blog/a</loc></url></urlset>`,
    [`${s}/indexnow.txt`]: "nowkey",
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (init?.method === "POST") {
      posted.push({ url, body: String(init.body ?? "") });
      if (url.includes("ssl.bing.com")) return new Response("{}", { status: 400 });
      if (url.includes("indexnow.org")) return new Response("", { status: 202 });
      return new Response("{}", { status: 200 });
    }
    const body = pages[url];
    return new Response(body ?? "", { status: body === undefined ? 404 : 200 });
  }) as typeof fetch;
  try {
    delete process.env.GSC_CREDENTIALS;
    delete process.env.GSC_TOKEN_COMMAND;
    process.env.BING_WEBMASTER_API_KEY = "bingsecret";
    process.env.INDEXNOW_KEY = "nowkey";
    process.env.WATCH_URL = "https://watch.test";
    process.env.WATCH_KEY = "wk";
    const state = join(mkdtempSync(join(tmpdir(), "search-submit-")), "sent.json");
    const subs = await submit(new URL(s), state, false, "demo");
    expect(subs.map((x) => `${x.engine} ${x.result} ${x.status} ${x.urls}`)).toEqual([
      "google skipped null 0",
      "bing failed 400 0",
      "indexnow submitted 202 2",
    ]);
    expect(subs[1]?.sitemap).toBe(`${s}/sitemap.xml`);
    expect(Object.keys(JSON.parse(readFileSync(state, "utf8")))).toEqual([`${s}/`, `${s}/blog/a`]);
    const batch = posted.find((p) => p.url === "https://watch.test/v1/batch");
    const items = JSON.parse(batch?.body ?? "{}").items as { name: string; props: Record<string, unknown> }[];
    expect(items.map((i) => `${i.name} ${i.props.engine} ${i.props.status_code} ${i.props.urls_submitted}`)).toEqual([
      `${SUBMIT_EVENT} google null 0`,
      `${SUBMIT_EVENT} bing 400 0`,
      `${SUBMIT_EVENT} indexnow 202 2`,
    ]);
    expect(batch?.body).not.toContain("bingsecret");
    // nothing new on the next deploy: one "nothing_new" line, no IndexNow request
    posted.length = 0;
    const again = await submit(new URL(s), state, false, "demo");
    expect(again.at(-1)).toMatchObject({ engine: "indexnow", result: "nothing_new", urls: 0 });
    expect(posted.some((p) => p.url.includes("indexnow.org"))).toBe(false);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env, env);
  }
});

test("watch headers: the server identity is sent only when a write token is configured", () => {
  expect(watchHeaders("wk_x")).toEqual({ authorization: "Bearer wk_x", "content-type": "application/json" });
  expect(watchHeaders("wk_x", " ")["watch-server-token"]).toBeUndefined();
  expect(watchHeaders("wk_x", "wt_w")["watch-server-token"]).toBe("wt_w");
});
