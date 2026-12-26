import { expect, test } from "bun:test";
import type { Get } from "./scripts/search.ts";
import {
  ADVISORY_KINDS,
  canonicalLink,
  checkSite,
  dataUrls,
  daySample,
  type Fetch,
  type Fetched,
  healthItems,
  hostGone,
  inspectionProblems,
  jsonLdProblems,
  liveSitemaps,
  pageFacts,
  pageQuality,
  polite,
  robotsAllows,
  robotsRules,
  sitemapProblems,
} from "./scripts/site-health.ts";

// Search Console reports what a crawler sees on sitemap URLs; these checks catch it before Google does.

const SITE = "https://acme.test";
// A page that passes the page-quality checks (title, description, one h1) unless the test gives its own.
const page = (path: string, head: string, body = "") => {
  const title = head.includes("<title")
    ? ""
    : `<title>Acme ${path}</title><meta name="description" content="The ${path} page of the acme test site, described in one plain sentence.">`;
  const h1 = body.includes("<h1") ? "" : `<h1>Acme ${path}</h1>`;
  return `<!doctype html><html><head>${title}${head}</head><body>${h1}${body}</body></html>`.replace(
    "{self}",
    `${SITE}${path}`,
  );
};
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
    .map((p) => `<url><loc>${SITE}${p}</loc><lastmod>2026-01-01</lastmod></url>`)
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

test("own-site links never carry utm_* tags (they would replace the visitor's real last touch)", async () => {
  const site = fakeSite({
    "/sitemap.xml": sitemap(["/", "/blog/a"]),
    "/": page("/", canon, '<a href="/pricing">p</a>'),
    "/pricing": page("/pricing", canon),
    "/blog/a": page(
      "/blog/a",
      canon,
      [
        '<a href="/pricing?utm_source=blog&utm_medium=organic&utm_campaign=a">CTA</a>',
        '<a href="https://www.acme.test/?UTM_Campaign=x">home</a>',
        '<a href="https://app.acme.test/signup?utm_source=blog">sign up</a>',
        '<a href="/pricing?ref=blog">ref is fine</a>',
        '<a href="https://other.example/?utm_source=acme">outbound may be tagged</a>',
      ].join(""),
    ),
  });
  const r = await checkSite(new URL(SITE), site);
  const tagged = r.problems.filter((p) => p.kind === "internal-utm");
  expect(tagged.map((p) => p.url).sort()).toEqual([
    `${SITE}/pricing?utm_source=blog&utm_medium=organic&utm_campaign=a`,
    "https://app.acme.test/signup?utm_source=blog",
    "https://www.acme.test/?UTM_Campaign=x",
  ]);
  expect(tagged[0]?.detail).toContain(`linked from ${SITE}/blog/a with utm_source, utm_medium, utm_campaign`);
  // the issue names the links and how to fix them
  const [item] = healthItems("acme", "2026-01-01", tagged, SITE);
  expect(item?.logentry.message).toContain("internal-utm on 3 linked URLs");
  expect(item?.extra.fix).toContain("UTM only on off-site links");
});

test("machine twins must be noindex: llms.txt, feeds a page links, .md twins, /__manifest", async () => {
  const site = fakeSite({
    "/sitemap.xml": sitemap(["/", "/docs/a"]),
    "/": page("/", canon),
    "/docs/a": page("/docs/a", `${canon}<link rel="alternate" type="application/rss+xml" href="/news.xml">`),
    "/docs/a.md": { html: "# A", xRobots: "noindex", link: `<${SITE}/docs/a>; rel="canonical"` },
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

test("a sitemap of a deleted sibling host is no issue; own host, living siblings and unsure DNS still count", async () => {
  const asked: string[] = [];
  const gone = async (host: string) => (asked.push(host), host === "old.acme.test");
  const entry = (host: string, errors = "1") => ({ path: `https://${host}/sitemap.xml`, errors });
  const list = [entry("acme.test"), entry("www.acme.test"), entry("old.acme.test"), entry("docs.acme.test")];
  for (const property of ["sc-domain:acme.test", "https://www.acme.test/"]) {
    asked.length = 0;
    const kept = await liveSitemaps([...list, entry("old2.acme.test", "0")], property, gone);
    expect(sitemapProblems(kept).map((p) => new URL(p.url).hostname)).toEqual([
      "acme.test",
      "www.acme.test",
      "docs.acme.test",
    ]);
    expect(asked).toEqual(["old.acme.test", "docs.acme.test"]);
  }
  expect(await hostGone("localhost")).toBe(false);
});

test("page quality: title and description lengths, one h1, no skipped level, sized content images with alt", async () => {
  const facts = (html: string) => pageFacts(html, `${SITE}/a`);
  const good = await facts(
    `<head><title>Acme &amp; co: plans</title><meta name="description" content="${"d".repeat(120)}"></head><body><header><img src="/logo.svg" alt="Acme" class="size-8"></header><main><svg><title>icon</title></svg><h1>A</h1><h2>B</h2><h3>C</h3><h2>D</h2><img src="/a.webp" alt="A chart of runs per day" width="800" height="450"><img src="/deco.svg" alt="" width="10" height="10"><img src="/x.gif" aria-hidden="true"></main></body>`,
  );
  expect(good.title).toBe("Acme & co: plans");
  expect(pageQuality(good)).toEqual([]);
  const bad = await facts(
    `<head><title>${"t".repeat(61)}</title><meta name="description" content="short"></head><body><h1>A</h1><h1>B</h1><h2>C</h2><h4>D &amp; E</h4><img src="/a.webp"><img src="/b.webp" alt="${"a".repeat(126)}" width="1" height="1"></body>`,
  );
  expect(pageQuality(bad).map((q) => `${q.kind}: ${q.detail}`)).toEqual([
    `meta: title has 61 characters (at most 60): "${"t".repeat(61)}"`,
    "meta: description has 5 characters (50-155)",
    "headings: 2 <h1> elements (one per page)",
    'headings: <h4> "D & E" follows <h2> (skips a level)',
    "images: 1 <img> without alt (/a.webp)",
    "images: 1 alt texts over 125 characters (move the detail into a caption; /b.webp 126)",
    "images: 1 <img> without width and height (layout shift; /a.webp)",
  ]);
  expect(pageQuality(await facts("<p>x</p>")).map((q) => q.detail)).toEqual([
    "no <title>",
    "no meta description",
    "no <h1>",
  ]);
  // characters as a reader counts them (accents, emoji, named entities): 60 pass, 61 do not
  const sixty = await facts(`<head><title>${"é".repeat(58)}&mdash;🙂</title></head>`);
  expect(sixty.title).toBe(`${"é".repeat(58)}\u2014🙂`);
  expect(pageQuality(sixty).map((q) => q.detail)).not.toContain(expect.stringContaining("title has"));
  const over = await facts(`<head><title>${"é".repeat(59)}&rsquo;🙂</title></head>`);
  expect(pageQuality(over).map((q) => q.detail)).toContainEqual(expect.stringContaining("title has 61 characters"));
});

test("page quality covers every sitemap URL and names every long alt, also on a sampled day", async () => {
  // a fix of the sampled pages (or of the one image named) alone used to come back as "regressed" the next day
  const long = (n: string) => `<img src="/${n}.webp" alt="${"a".repeat(130)}" width="1" height="1">`;
  const site = fakeSite({
    "/sitemap.xml": sitemap(["/", "/a", "/b"]),
    "/": page("/", canon),
    "/a": page("/a", "", long("x") + long("y")),
    "/b": page("/b", `<link rel="canonical" href="${SITE}/other">`, long("z")),
  });
  const r = await checkSite(new URL(SITE), { ...site, sample: 1, day: 0 });
  expect(r.checked).toBe(1);
  expect(r.quality).toBe(3);
  expect(r.problems.map((p) => `${p.kind} ${new URL(p.url).pathname}: ${p.detail}`).sort()).toEqual([
    "images /a: 2 alt texts over 125 characters (move the detail into a caption; /x.webp 130, /y.webp 130)",
    "images /b: 1 alt texts over 125 characters (move the detail into a caption; /z.webp 130)",
  ]);
});

test("page quality on the live crawl: duplicate titles, lastmod, .md twin canonical; advisory, never a failed exit", async () => {
  const sitemapNoDates = `<?xml version="1.0"?><urlset><url><loc>${SITE}/</loc></url><url><loc>${SITE}/docs/a</loc><lastmod>2026-01-01</lastmod></url><url><loc>${SITE}/docs/b</loc><lastmod>2999-01-01</lastmod></url></urlset>`;
  const site = fakeSite({
    "/sitemap.xml": sitemapNoDates,
    "/": page("/", canon),
    "/docs/a": page("/docs/a", `<title>Docs</title><meta name="description" content="${"d".repeat(80)}">${canon}`),
    "/docs/b": page("/docs/b", `<title>Docs</title><meta name="description" content="${"d".repeat(80)}">${canon}`),
    "/docs/a.md": { html: "# A", xRobots: "noindex", link: `<${SITE}/docs/a>; rel="canonical"` },
    "/docs/b.md": { html: "# B", xRobots: "noindex" },
  });
  const r = await checkSite(new URL(SITE), site);
  expect(r.problems.map((p) => `${p.kind} ${new URL(p.url).pathname}: ${p.detail}`).sort()).toEqual([
    "lastmod /: 1 of 3 sitemap URLs have no <lastmod> (use the content's updated date, never the build date)",
    "lastmod /docs/b: <lastmod> 2999-01-01 is in the future",
    `meta /docs/b: same title as ${SITE}/docs/a: "Docs"`,
    `twin-canonical /docs/b.md: no Link: <${SITE}/docs/b>; rel="canonical" header (the page it mirrors)`,
  ]);
  expect(r.problems.every((p) => ADVISORY_KINDS.has(p.kind))).toBe(true);
  expect(canonicalLink(`<${SITE}/x>; rel=preload, <${SITE}/a>; rel="canonical"`, `${SITE}/a`)).toBe(true);
  expect(canonicalLink(`<${SITE}/a>; rel="alternate"`, `${SITE}/a`)).toBe(false);
});

test("React Router sites: an in-site click's data URL must answer, or the click 404s while the page loads", async () => {
  const rr = (path: string) => page(path, canon, "<script>window.__reactRouterContext = {};</script>");
  const site = fakeSite({
    "/sitemap.xml": sitemap(["/", "/blog/a", "/blog/b", "/plain", "/docs"]),
    "/": rr("/"),
    "/_root.data": "[]", // an older React Router names the root data URL /_root.data
    "/docs": rr("/docs"),
    "/docs.data": { status: 500 },
    "/blog/a": rr("/blog/a"),
    "/blog/a.data": "[]",
    "/blog/b": rr("/blog/b"), // its loader read "/blog/b.data" as the slug: 404
    "/plain": page("/plain", canon), // not a React Router page: no data URL
  });
  const r = await checkSite(new URL(SITE), site);
  expect(r.problems.map((p) => `${p.kind} ${new URL(p.url).pathname}`).sort()).toEqual([
    "client-nav /blog/b",
    "client-nav /docs",
  ]);
  expect(r.problems.find((p) => p.url.endsWith("/blog/b"))?.detail).toContain(`${SITE}/blog/b.data answers 404`);
  expect(r.problems.find((p) => p.url.endsWith("/docs"))?.detail).toContain(`${SITE}/docs.data answers 500`);
  // a live site may already have it: reported and filed, but a post-promotion check never fails the deploy for it
  expect(ADVISORY_KINDS.has("client-nav")).toBe(true);
  expect(dataUrls(`${SITE}/docs/x?q=1`)).toEqual([`${SITE}/docs/x.data?q=1`]);
  expect(dataUrls(`${SITE}/fr/`)).toEqual([`${SITE}/fr/_.data`, `${SITE}/fr.data`]);
  expect(dataUrls(`${SITE}/`)).toEqual([`${SITE}/_.data`, `${SITE}/_root.data`]);
});

test("the crawl never loads the site: at most 2 pages at once, and a 503 pauses all of it before one more ask", async () => {
  const paths = ["/", ...Array.from({ length: 12 }, (_, i) => `/p${i}`)];
  const site = fakeSite({
    "/sitemap.xml": sitemap(paths),
    ...Object.fromEntries(paths.map((p) => [p, page(p, canon)])),
  });
  let now = 0;
  let most = 0;
  const slow: Fetch = async (url) => {
    most = Math.max(most, ++now);
    await Bun.sleep(1);
    now--;
    return site.fetch(url);
  };
  await checkSite(new URL(SITE), { ...site, fetch: slow });
  expect(most).toBe(2);

  const slept: number[] = [];
  const asked: string[] = [];
  let busy = true;
  const get = polite(
    async (url) => {
      asked.push(url);
      return { status: busy ? 503 : 200, location: null, xRobots: "", html: "", retryAfter: "7" };
    },
    async (ms) => {
      slept.push(ms);
      busy = false;
    },
  );
  expect((await Promise.all([get("a"), get("b")])).map((r) => r.status)).toEqual([200, 200]);
  expect(slept).toEqual([7000]);
  expect(asked).toEqual(["a", "b", "a", "b"]);
});
