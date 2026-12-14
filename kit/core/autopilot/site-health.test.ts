import { expect, test } from "bun:test";
import type { Get } from "./scripts/search.ts";
import {
  checkSite,
  daySample,
  type Fetch,
  type Fetched,
  healthItems,
  inspectionProblems,
  jsonLdProblems,
  pageFacts,
  robotsAllows,
  robotsRules,
  sitemapProblems,
} from "./scripts/site-health.ts";

// Search Console reports what a crawler sees on sitemap URLs; these checks catch it before Google does.

const SITE = "https://acme.test";
const page = (path: string, head: string, body = "") =>
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`.replace("{self}", `${SITE}${path}`);
const canon = '<link rel="canonical" href="{self}">';

function fakeSite(pages: Record<string, Partial<Fetched> | string>, robots = "User-agent: *\nAllow: /\n") {
  const all: Record<string, Partial<Fetched> | string> = { "/robots.txt": robots, ...pages };
  const fetchFn: Fetch = async (url) => {
    const u = new URL(url);
    // other hosts of the product are keyed by their full origin ("https://app.acme.test/")
    const hit = u.origin === SITE ? all[`${u.pathname}${u.search}`] : all[u.href];
    if (hit === undefined) return { status: 404, location: null, xRobots: "", html: "" };
    if (typeof hit === "string") return { status: 200, location: null, xRobots: "", html: hit };
    return { status: 200, location: null, xRobots: "", html: "", ...hit };
  };
  const get: Get = async (url) => {
    const r = await fetchFn(url);
    return { ok: r.status === 200, status: r.status, text: async () => r.html };
  };
  return { fetch: fetchFn, get };
}

const sitemap = (paths: string[]) =>
  `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths
    .map((p) => `<url><loc>${SITE}${p}</loc></url>`)
    .join("")}</urlset>`;

test("a clean site has no problems", async () => {
  const site = fakeSite({
    "/sitemap.xml": sitemap(["/", "/pricing"]),
    "/": page(
      "/",
      canon,
      '<a href="/pricing">p</a><a href="/go/x">tracked</a><a href="/cdn-cgi/l/email-protection#ab">mail</a>',
    ),
    "/go/x": { status: 302, location: "https://video.example/x" },
    "/pricing": page(
      "/pricing",
      `${canon}<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"A"}</script>`,
    ),
  });
  const r = await checkSite(new URL(SITE), { ...site, concurrency: 2 });
  expect(r.problems).toEqual([]);
  expect(r.checked).toBe(2);
});

test("every problem kind a crawler reports on sitemap URLs is found", async () => {
  const site = fakeSite(
    {
      "/sitemap.xml": sitemap(["/", "/moved", "/hidden", "/header", "/wrong", "/none", "/ld", "/en", "/private/x"]),
      "/": page("/", canon, '<a href="/gone">gone</a><a href="/private/y">disallowed</a>'),
      "/moved": { status: 301, location: "/new" },
      "/hidden": page("/hidden", `${canon}<meta name="robots" content="noindex, follow">`),
      "/header": { html: page("/header", canon), xRobots: "noindex" },
      "/wrong": page("/wrong", '<link rel="canonical" href="https://acme.test/">'),
      "/none": page("/none", ""),
      "/ld": page("/ld", `${canon}<script type="application/ld+json">{"@type":"Thing",}</script>`),
      "/en": page(
        "/en",
        `${canon}<link rel="alternate" hreflang="en" href="${SITE}/en"><link rel="alternate" hreflang="vi" href="${SITE}/vi"><link rel="alternate" hreflang="english" href="${SITE}/en">`,
      ),
      "/vi": page("/vi", canon),
      "/private/x": page("/private/x", canon),
    },
    "User-agent: *\nDisallow: /private/\n",
  );
  const r = await checkSite(new URL(SITE), site);
  const kinds = (k: string) =>
    r.problems
      .filter((p) => p.kind === k)
      .map((p) => new URL(p.url).pathname)
      .sort();
  expect(kinds("status")).toEqual(["/moved"]);
  expect(kinds("noindex")).toEqual(["/header", "/hidden"]);
  expect(kinds("canonical")).toEqual(["/none", "/wrong"]);
  expect(kinds("json-ld")).toEqual(["/ld"]);
  expect(kinds("hreflang")).toEqual(["/en", "/en"]); // invalid code + /vi does not link back
  expect(kinds("robots")).toEqual(["/private/x"]);
  expect(kinds("broken-link")).toEqual(["/gone"]); // /private/y is disallowed: Google never fetches it
});

test("machine twins must be noindex: llms.txt, feeds a page links, .md twins, /__manifest", async () => {
  const site = fakeSite({
    "/sitemap.xml": sitemap(["/", "/docs/a"]),
    "/": page("/", canon),
    "/docs/a": page("/docs/a", `${canon}<link rel="alternate" type="application/rss+xml" href="/news.xml">`),
    "/docs/a.md": { html: "# A", xRobots: "noindex" },
    "/news.xml": "<rss/>",
    "/llms.txt": "# acme",
    "/__manifest?p=%2F": { html: "{}", xRobots: "noindex, nofollow" },
  });
  const r = await checkSite(new URL(SITE), site);
  expect(r.problems.map((p) => `${p.kind} ${new URL(p.url).pathname}`).sort()).toEqual([
    "twin-index /llms.txt",
    "twin-index /news.xml",
  ]);
});

test("the product's other hosts (app, API, downloads, previews) are never indexable", async () => {
  const site = fakeSite({
    "/sitemap.xml": sitemap(["/"]),
    "/": page("/", canon),
    "https://app.acme.test/": page("/", "<title>Sign in</title>"),
    "https://api.acme.test/": { html: "{}", xRobots: "noindex" },
    "https://staging.acme.test/": page("/", '<meta name="robots" content="noindex">'),
  });
  const r = await checkSite(new URL(SITE), site);
  expect(r.problems.map((p) => `${p.kind} ${p.url}`)).toEqual(["host-index https://app.acme.test/"]);
});

test("a missing or foreign sitemap is a problem", async () => {
  expect((await checkSite(new URL(SITE), fakeSite({}))).problems.map((p) => p.kind)).toEqual(["sitemap"]);
  const foreign = fakeSite({ "/sitemap.xml": sitemap(["/"]).replace(`${SITE}/`, "https://other.test/") });
  expect((await checkSite(new URL(SITE), foreign)).problems[0]?.detail).toContain("not on this site");
});

test("robots.txt matching follows Google: Googlebot group first, longest rule wins, Allow on a tie", () => {
  const rules = robotsRules(
    "User-agent: *\nDisallow: /\n\nUser-agent: Googlebot\nUser-agent: Bingbot\nDisallow: /app\nAllow: /app/public\nDisallow: /*.json$\n",
  );
  expect(robotsAllows(rules, "/")).toBe(true);
  expect(robotsAllows(rules, "/app/x")).toBe(false);
  expect(robotsAllows(rules, "/app/public/x")).toBe(true);
  expect(robotsAllows(rules, "/data.json")).toBe(false);
  expect(robotsAllows(rules, "/data.json?x=1")).toBe(true);
  expect(robotsAllows(robotsRules("User-agent: *\nDisallow:\n"), "/x")).toBe(true);
});

test("page facts read robots meta, canonical, hreflang, JSON-LD and links", async () => {
  const f = await pageFacts(
    `<meta name="googlebot" content="NOINDEX"><link rel="canonical" href="/a#top"><link rel="alternate" hreflang="vi" href="/vi/a"><script type="application/ld+json">{"a":1}</script><a href="mailto:x@y">m</a><a href="/b#c">b</a><a href="/b">b</a>`,
    `${SITE}/a`,
  );
  expect(f.robots).toEqual(["noindex"]);
  expect(f.feeds).toEqual([]);
  expect(f.canonicals).toEqual([`${SITE}/a`]);
  expect(f.hreflang).toEqual([{ lang: "vi", href: `${SITE}/vi/a` }]);
  expect(f.jsonld).toEqual(['{"a":1}']);
  expect(f.links).toEqual([`${SITE}/b`]);
});

test("JSON-LD needs a schema.org context and a type on every node", () => {
  expect(jsonLdProblems('{"@context":"https://schema.org","@graph":[{"@type":"A"},{"@type":"B"}]}')).toEqual([]);
  expect(jsonLdProblems('{"@context":"https://schema.org","@graph":[{"name":"x"}]}')).toEqual([
    "has a node without @type",
  ]);
  expect(jsonLdProblems('{"@type":"A"}')).toEqual(["has no schema.org @context"]);
  expect(jsonLdProblems("{")[0]).toStartWith("does not parse");
  // Search Console's Image metadata and Dataset reports flag these fields (fleet mails, 2026-12)
  expect(
    jsonLdProblems('{"@context":"https://schema.org","@type":"ImageObject","contentUrl":"x","creditText":"A"}'),
  ).toEqual(['ImageObject lacks "creator"', 'ImageObject lacks "license"', 'ImageObject lacks "acquireLicensePage"']);
  expect(
    jsonLdProblems(
      '{"@context":"https://schema.org","@type":"ImageObject","contentUrl":"x","creator":{"@type":"Organization","name":"A"},"license":"https://a/terms","acquireLicensePage":"https://a/terms"}',
    ),
  ).toEqual([]);
  expect(jsonLdProblems('{"@context":"https://schema.org","@type":"Dataset","name":"a","description":"b"}')).toEqual([
    'Dataset lacks "license"',
  ]);
});

test("the daily sample rotates through every URL", () => {
  const list = Array.from({ length: 10 }, (_, i) => i);
  const seen = new Set([0, 1, 2, 3, 4].flatMap((d) => daySample(list, 2, d)));
  expect(seen.size).toBe(10);
  expect(daySample(list, 20, 3)).toEqual(list);
});

test("problems become one watch error per kind, stable for a day, so the bugfix job gets one issue per kind", () => {
  const items = healthItems(
    "acme",
    "2026-12-14",
    [
      { kind: "canonical", url: `${SITE}/a`, detail: "canonical points at x" },
      { kind: "canonical", url: `${SITE}/b`, detail: "no <link rel=canonical>" },
      { kind: "status", url: `${SITE}/c`, detail: "answers 404" },
    ],
    SITE,
  );
  expect(items).toHaveLength(2);
  const c = items.find((i) => i.fingerprint[1] === "canonical");
  expect(c?.type).toBe("error");
  expect(c?.level).toBe("error");
  expect(c?.fingerprint).toEqual(["site-health", "canonical", "acme.test"]);
  expect(c?.logentry.message).toContain("2 sitemap URLs");
  expect(c?.extra.problems).toHaveLength(2);
  expect(healthItems("acme", "2026-12-14", [], SITE)).toEqual([]);
  const again = healthItems("acme", "2026-12-14", [{ kind: "canonical", url: `${SITE}/z`, detail: "x" }], SITE);
  expect(again[0]?.uuid).toBe(c?.uuid as string);
  expect(
    healthItems("acme", "2026-12-15", [{ kind: "canonical", url: `${SITE}/z`, detail: "x" }], SITE)[0]?.uuid,
  ).not.toBe(c?.uuid as string);
});

test("Search Console's view: sitemap errors and what Google saw at a recent crawl, never a stale crawl", () => {
  expect(
    sitemapProblems([
      { path: `${SITE}/sitemap.xml`, errors: "2" },
      { path: "b", errors: "0" },
    ]),
  ).toEqual([{ kind: "gsc-sitemap", url: `${SITE}/sitemap.xml`, detail: "Search Console: 2 errors" }]);
  const now = Date.parse("2026-12-14T00:00:00Z");
  const recent = "2026-12-12T10:00:00Z";
  const got = inspectionProblems(
    [
      { url: "a", pageFetchState: "SERVER_ERROR", lastCrawlTime: recent },
      { url: "b", indexingState: "BLOCKED_BY_META_TAG", lastCrawlTime: recent },
      { url: "c", robotsTxtState: "DISALLOWED", lastCrawlTime: recent },
      { url: "d", pageFetchState: "SUCCESSFUL", indexingState: "INDEXING_ALLOWED", lastCrawlTime: recent },
      { url: "e", pageFetchState: "NOT_FOUND", lastCrawlTime: "2026-11-01T00:00:00Z" },
      { url: "f", coverageState: "URL is unknown to Google" },
    ],
    now,
  );
  expect(got.map((p) => `${p.kind} ${p.url}`)).toEqual(["gsc-fetch a", "gsc-noindex b", "gsc-robots c"]);
});
