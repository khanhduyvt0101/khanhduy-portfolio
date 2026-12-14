#!/usr/bin/env bun
/**
 * Site health for search engines, no agent (kit/core/docs/standards/tracking.md rule 12, growth.md).
 *
 *   bun kit/core/autopilot/scripts/site-health.ts [--site https://<domain>] [--sample N] [--max-links N] [--json]
 *
 * Reads the site's sitemaps (robots.txt `Sitemap:` lines, else /sitemap.xml ...) and checks each sitemap URL the
 * way a search engine judges it, so a release never ships what Search Console later reports:
 *   - `status`      the URL answers 200 itself (no redirect, no 4xx/5xx);
 *   - `noindex`     no `noindex` in `<meta name="robots|googlebot">` or the `X-Robots-Tag` header;
 *   - `robots`      robots.txt allows Googlebot to fetch it;
 *   - `canonical`   exactly one `<link rel="canonical">`, pointing at the URL itself;
 *   - `hreflang`    every `<link rel="alternate" hreflang>` target answers 200 and links back (reciprocal);
 *   - `json-ld`     every `<script type="application/ld+json">` parses, names `@context` and a `@type`;
 *   - `broken-link` no link from these pages to a page of the same site that answers 4xx/5xx (links robots.txt
 *                   disallows are skipped: Google does not fetch them);
 *   - `host-index`  the product's other hosts (`app.`, `api.`, `dl.`, `staging.`, `preview.` of the domain) never answer
 *                   200 to Google as an indexable page: they send `X-Robots-Tag: noindex` (or a noindex meta);
 *   - `sitemap`     a sitemap exists, is reachable and lists only URLs of the site.
 * `--sample N` checks N sitemap URLs (the same N on one day, others the next: the daily collector's mode); default all.
 * Exit 0 clean, 1 problems (one line each), 2 bad usage. `--json` prints `{checked, links, problems}`.
 *
 * The daily `search.ts collect` runs the same check on a sample, adds Search Console's own view (sitemap errors,
 * URL Inspection of a few sitemap URLs) and files every kind of problem as one watch issue, which the product's
 * bugfix job fixes like any other error. The web pack's deploy script runs the full check after the smoke test.
 */
import { existsSync, readFileSync } from "node:fs";
import { findSitemaps, type Get, gscBase, sitemapEntries, uuidOf } from "./search.ts";

export const KINDS = [
  "sitemap",
  "status",
  "noindex",
  "robots",
  "canonical",
  "hreflang",
  "json-ld",
  "broken-link",
  "twin-index",
  "host-index",
] as const;
export type Kind = (typeof KINDS)[number] | "gsc-sitemap" | "gsc-fetch" | "gsc-noindex" | "gsc-robots";

export interface Problem {
  kind: Kind;
  url: string;
  detail: string;
}

export interface Fetched {
  status: number;
  location: string | null;
  xRobots: string;
  /** body of a 200 HTML, text or XML answer, else "" */
  html: string;
}

/** One GET without following redirects (a sitemap URL must answer itself). Never throws: status 0 = no answer. */
export type Fetch = (url: string) => Promise<Fetched>;

const TIMEOUT = 20_000;
export const USER_AGENT = "Mozilla/5.0 (compatible; kit-site-health/1.0; +https://developers.google.com/search)";

export const httpFetch: Fetch = async (url) => {
  try {
    const r = await fetch(url, {
      redirect: "manual",
      headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,*/*" },
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const type = r.headers.get("content-type") ?? "";
    const html = r.status === 200 && /html|text\/plain|xml/i.test(type) ? (await r.text()).slice(0, 2_000_000) : "";
    if (!html) await r.body?.cancel().catch(() => {});
    return {
      status: r.status,
      location: r.headers.get("location"),
      xRobots: r.headers.get("x-robots-tag") ?? "",
      html,
    };
  } catch {
    return { status: 0, location: null, xRobots: "", html: "" };
  }
};

// ---------------------------------------------------------------- page facts

export interface PageFacts {
  robots: string[];
  canonicals: string[];
  /** `<link rel="alternate" type="application/rss+xml|atom+xml|text/markdown">` targets */
  feeds: string[];
  hreflang: { lang: string; href: string }[];
  jsonld: string[];
  links: string[];
}

const abs = (href: string, base: string): string | null => {
  try {
    const u = new URL(href.trim(), base);
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
};

/** What a crawler reads from a page's HTML: robots meta, canonical, hreflang, JSON-LD bodies, links. */
export async function pageFacts(html: string, base: string): Promise<PageFacts> {
  const f: PageFacts = { robots: [], canonicals: [], feeds: [], hreflang: [], jsonld: [], links: [] };
  let ld: string[] | null = null;
  const rw = new HTMLRewriter()
    .on("meta", {
      element(e) {
        const name = (e.getAttribute("name") ?? "").toLowerCase();
        if (name === "robots" || name === "googlebot") f.robots.push((e.getAttribute("content") ?? "").toLowerCase());
      },
    })
    .on("link", {
      element(e) {
        const rel = (e.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
        const href = e.getAttribute("href");
        if (!href) return;
        const url = abs(href, base);
        if (!url) return;
        if (rel.includes("canonical")) f.canonicals.push(url);
        const lang = e.getAttribute("hreflang");
        if (rel.includes("alternate") && lang) f.hreflang.push({ lang: lang.trim(), href: url });
        else if (rel.includes("alternate") && /rss|atom|markdown/i.test(e.getAttribute("type") ?? ""))
          f.feeds.push(url);
      },
    })
    .on("a", {
      element(e) {
        const href = e.getAttribute("href");
        if (!href || /^(mailto|tel|javascript|data|sms):/i.test(href.trim())) return;
        const url = abs(href, base);
        if (url?.startsWith("http")) f.links.push(url);
      },
    })
    .on('script[type="application/ld+json"]', {
      element(e) {
        const buf: string[] = [];
        ld = buf;
        e.onEndTag(() => {
          f.jsonld.push(buf.join(""));
          ld = null;
        });
      },
      text(t) {
        ld?.push(t.text);
      },
    });
  await rw.transform(new Response(html)).text();
  f.links = [...new Set(f.links)];
  return f;
}

// ---------------------------------------------------------------- robots.txt

export interface RobotsRules {
  allow: string[];
  disallow: string[];
}

/** The rules Googlebot follows: its own group when robots.txt has one, else the `*` group. */
export function robotsRules(txt: string): RobotsRules {
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  let cur: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = (m[1] ?? "").toLowerCase();
    const value = (m[2] ?? "").trim();
    if (key === "user-agent") {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], allow: [], disallow: [] };
        groups.push(cur);
      }
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!cur) continue;
    if (key === "allow" && value) cur.allow.push(value);
    if (key === "disallow" && value) cur.disallow.push(value);
  }
  const pick =
    groups.filter((g) => g.agents.some((a) => a === "googlebot")).length > 0
      ? groups.filter((g) => g.agents.includes("googlebot"))
      : groups.filter((g) => g.agents.includes("*"));
  return { allow: pick.flatMap((g) => g.allow), disallow: pick.flatMap((g) => g.disallow) };
}

const ruleRegex = (rule: string) =>
  new RegExp(
    `^${rule
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\\\$$/, "$")}`,
  );

/** Google's matching: the longest matching rule wins, `Allow` on a tie. */
export function robotsAllows(rules: RobotsRules, pathAndQuery: string): boolean {
  let best = -1;
  let allowed = true;
  for (const [list, verdict] of [
    [rules.disallow, false],
    [rules.allow, true],
  ] as const) {
    for (const rule of list) {
      if (!ruleRegex(rule).test(pathAndQuery)) continue;
      if (rule.length > best || (rule.length === best && verdict)) {
        best = rule.length;
        allowed = verdict;
      }
    }
  }
  return allowed;
}

// ---------------------------------------------------------------- checks

/** Machine twins every site may serve; each must carry `X-Robots-Tag: noindex` when it answers. */
export const TWIN_PATHS = [
  "/llms.txt",
  "/llms-full.txt",
  "/rss.xml",
  "/feed.xml",
  "/blog/rss.xml",
  "/blog/feed.xml",
  "/__manifest?p=%2F",
];
/** Subdomains of a product that are not its site (app, API, downloads, previews): never indexable. */
export const OTHER_HOSTS = ["app", "api", "dl", "staging", "preview"];

/** Pages whose `.md` twin and linked feeds are checked per run. */
export const TWIN_PAGES = 5;

const HREFLANG = /^(x-default|[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|\d{3}))?)$/i;
const bare = (host: string) => host.replace(/^www\./, "");
export const sameSite = (url: string, site: URL) => {
  try {
    return bare(new URL(url).hostname) === bare(site.hostname);
  } catch {
    return false;
  }
};
const pathOf = (url: string) => {
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
};

/**
 * Fields Search Console asks for per type (its Enhancements reports and mails flag them even when "non-critical"):
 * Image metadata wants creator, license and acquireLicensePage on every ImageObject; Dataset wants a license.
 */
export const REQUIRED_FIELDS: Record<string, string[]> = {
  ImageObject: ["contentUrl", "creator", "license", "acquireLicensePage"],
  Dataset: ["name", "description", "license"],
  BreadcrumbList: ["itemListElement"],
};

/** Problems of one JSON-LD block (empty = valid). */
export function jsonLdProblems(body: string): string[] {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch (e) {
    return [`does not parse (${(e as Error).message.slice(0, 80)})`];
  }
  const tops = Array.isArray(data) ? data : [data];
  const out: string[] = [];
  for (const top of tops) {
    if (!top || typeof top !== "object") {
      out.push("is not an object");
      continue;
    }
    const o = top as Record<string, unknown>;
    if (!String(o["@context"] ?? "").includes("schema.org")) out.push("has no schema.org @context");
    const nodes = Array.isArray(o["@graph"]) ? (o["@graph"] as Record<string, unknown>[]) : [o];
    for (const n of nodes) {
      if (!n || typeof n !== "object" || !n["@type"]) {
        out.push("has a node without @type");
        continue;
      }
      const types = [n["@type"]].flat().map(String);
      for (const t of types)
        for (const field of REQUIRED_FIELDS[t] ?? []) if (!n[field]) out.push(`${t} lacks "${field}"`);
    }
  }
  return [...new Set(out)];
}

/** `n` of `list`, the same on one day and moving on each day (rotation by day number). */
export function daySample<T>(list: T[], n: number, day = Math.floor(Date.now() / 86_400_000)): T[] {
  if (n >= list.length) return list;
  const start = (day * n) % list.length;
  return [...list.slice(start), ...list.slice(0, start)].slice(0, n);
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

export interface CheckOptions {
  fetch?: Fetch;
  /** sitemap reader (search.ts `Get`); default plain fetch */
  get?: Get;
  /** check only this many sitemap URLs (daySample); default all */
  sample?: number;
  day?: number;
  /** distinct same-site links fetched for `broken-link`; default 300 */
  maxLinks?: number;
  concurrency?: number;
}

export interface CheckResult {
  sitemapUrls: number;
  checked: number;
  links: number;
  problems: Problem[];
  /** every sitemap URL (the collector samples them for URL Inspection) */
  urls: string[];
}

/** Check the site's sitemap URLs (see the file comment). Never throws on site errors: they are problems. */
export async function checkSite(site: URL, o: CheckOptions = {}): Promise<CheckResult> {
  const get = o.fetch ?? httpFetch;
  const problems: Problem[] = [];
  const add = (kind: Kind, url: string, detail: string) => problems.push({ kind, url, detail });
  const robotsRes = await get(`${site.origin}/robots.txt`);
  const robotsTxt = robotsRes.status === 200 ? robotsRes.html : "";
  const rules = robotsRules(robotsTxt);

  let urls: string[] = [];
  try {
    const maps = await findSitemaps(site, o.get);
    if (!maps.length) add("sitemap", site.origin, "no sitemap (robots.txt Sitemap: lines, /sitemap.xml)");
    else urls = [...new Set((await sitemapEntries(maps, o.get)).map((e) => e.loc))];
  } catch (e) {
    add("sitemap", site.origin, `sitemap unreadable: ${(e as Error).message.slice(0, 120)}`);
  }
  for (const u of urls) if (!sameSite(u, site)) add("sitemap", u, "listed in the sitemap but not on this site");
  const own = urls.filter((u) => sameSite(u, site));
  const chosen = o.sample ? daySample(own, o.sample, o.day) : own;
  const inSitemap = new Set(own.map((u) => new URL(u).href));
  const facts = new Map<string, PageFacts>();
  const fetched = new Map<string, Promise<Fetched>>();
  const once = (u: string) => {
    let p = fetched.get(u);
    if (!p) {
      p = get(u);
      fetched.set(u, p);
    }
    return p;
  };
  const factsOf = async (u: string): Promise<PageFacts | null> => {
    if (facts.has(u)) return facts.get(u) ?? null;
    const r = await once(u);
    if (r.status !== 200 || !r.html) return null;
    const f = await pageFacts(r.html, u);
    facts.set(u, f);
    return f;
  };

  await pool(chosen, o.concurrency ?? 6, async (url) => {
    const self = new URL(url).href;
    if (!robotsAllows(rules, pathOf(self))) add("robots", self, "robots.txt disallows a sitemap URL");
    const r = await once(self);
    if (r.status !== 200) {
      const where = r.location ? ` -> ${abs(r.location, self)}` : "";
      add(
        "status",
        self,
        r.status ? `answers ${r.status}${where} (a sitemap URL must answer 200 itself)` : "no answer",
      );
      return;
    }
    if (/noindex|none/i.test(r.xRobots)) add("noindex", self, `X-Robots-Tag: ${r.xRobots}`);
    const f = await factsOf(self);
    if (!f) return;
    if (f.robots.some((c) => /noindex|none/.test(c))) add("noindex", self, `meta robots "${f.robots.join(", ")}"`);
    const canon = [...new Set(f.canonicals)];
    if (!canon.length) add("canonical", self, "no <link rel=canonical>");
    else if (canon.length > 1) add("canonical", self, `${canon.length} different canonicals: ${canon.join(" ")}`);
    else if (canon[0] !== self) add("canonical", self, `canonical points at ${canon[0]}`);
    for (const body of f.jsonld) for (const p of jsonLdProblems(body)) add("json-ld", self, `JSON-LD ${p}`);
    for (const alt of f.hreflang) {
      if (!HREFLANG.test(alt.lang)) add("hreflang", self, `invalid hreflang code "${alt.lang}"`);
      if (alt.href === self) continue;
      const t = await once(alt.href);
      if (t.status !== 200) {
        add("hreflang", self, `hreflang ${alt.lang} -> ${alt.href} answers ${t.status || "nothing"}`);
        continue;
      }
      const back = await factsOf(alt.href);
      if (back && !back.hreflang.some((b) => b.href === self))
        add("hreflang", self, `hreflang ${alt.lang} -> ${alt.href} does not link back (not reciprocal)`);
    }
  });

  // machine twins: agent and feed files must not compete with the pages in Google's index
  const twins = new Set(TWIN_PATHS.map((p) => `${site.origin}${p}`));
  for (const url of chosen.slice(0, TWIN_PAGES)) {
    const u = new URL(url);
    if (u.pathname !== "/") twins.add(`${u.origin}${u.pathname.replace(/\/$/, "")}.md`);
    for (const feed of facts.get(new URL(url).href)?.feeds ?? []) if (sameSite(feed, site)) twins.add(feed);
  }
  await pool([...twins], o.concurrency ?? 6, async (url) => {
    const r = await once(url);
    if (r.status === 200 && !/noindex|none/i.test(r.xRobots))
      add("twin-index", url, "answers 200 without X-Robots-Tag: noindex (a machine twin of a page)");
  });

  // the product's other hosts: a 200 page there without noindex gets indexed next to the site
  const apex = site.hostname.replace(/^www\./, "");
  await pool(OTHER_HOSTS, o.concurrency ?? 6, async (sub) => {
    const url = `https://${sub}.${apex}/`;
    const r = await once(url);
    if (r.status !== 200 || /noindex|none/i.test(r.xRobots)) return;
    const meta = r.html ? (await pageFacts(r.html, url)).robots : [];
    if (!meta.some((c) => /noindex|none/.test(c)))
      add("host-index", url, "answers 200 without X-Robots-Tag: noindex (not the site: app, API, downloads, previews)");
  });

  // broken internal links from the checked pages
  const from = new Map<string, string>();
  for (const url of chosen) {
    const f = facts.get(new URL(url).href);
    for (const l of f?.links ?? []) {
      if (!sameSite(l, site) || from.has(l) || inSitemap.has(l)) continue;
      // Cloudflare's own paths (email obfuscation rewrites mailto links to /cdn-cgi/l/email-protection, a 404 for
      // crawlers): Google ignores them as harmless, and the fix is a zone setting with a spam trade-off, not code.
      if (new URL(l).pathname.startsWith("/cdn-cgi/")) continue;
      if (!robotsAllows(rules, pathOf(l))) continue;
      from.set(l, url);
    }
  }
  const links = [...from.keys()].slice(0, o.maxLinks ?? 300);
  await pool(links, o.concurrency ?? 6, async (l) => {
    let url = l;
    for (let hop = 0; hop < 5; hop++) {
      const r = await once(url);
      if (r.status >= 300 && r.status < 400 && r.location) {
        const next = abs(r.location, url);
        if (!next || !sameSite(next, site)) return;
        url = next;
        continue;
      }
      if (r.status >= 400 || r.status === 0)
        add("broken-link", l, `linked from ${from.get(l)} answers ${r.status || "nothing"}`);
      return;
    }
  });
  // status problems of sitemap URLs are also counted when another page links them: keep one line per URL and kind
  const seen = new Set<string>();
  const unique = problems.filter((p) => {
    const k = `${p.kind} ${p.url} ${p.detail}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
  return { sitemapUrls: own.length, checked: chosen.length, links: links.length, problems: unique, urls: own };
}

// ---------------------------------------------------------------- Search Console's own view

export interface SitemapStatus {
  path: string;
  errors?: string | number;
  warnings?: string | number;
}

/** Submitted sitemaps Search Console reports errors in. */
export function sitemapProblems(list: SitemapStatus[]): Problem[] {
  return list
    .filter((s) => Number(s.errors ?? 0) > 0)
    .map((s) => ({ kind: "gsc-sitemap" as const, url: s.path, detail: `Search Console: ${s.errors} errors` }));
}

export interface Inspection {
  url: string;
  verdict?: string;
  coverageState?: string;
  indexingState?: string;
  robotsTxtState?: string;
  pageFetchState?: string;
  lastCrawlTime?: string;
}

/** Days a URL Inspection result counts: an older crawl may predate the fix that is already live. */
export const FRESH_CRAWL_DAYS = 7;

/** Problems Google itself saw on sitemap URLs at a recent crawl (URL Inspection API). */
export function inspectionProblems(list: Inspection[], now = Date.now()): Problem[] {
  const out: Problem[] = [];
  for (const i of list) {
    if (!i.lastCrawlTime || now - Date.parse(i.lastCrawlTime) > FRESH_CRAWL_DAYS * 86_400_000) continue;
    const at = `crawled ${i.lastCrawlTime.slice(0, 10)}, ${i.coverageState ?? "?"}`;
    if (i.pageFetchState && !["SUCCESSFUL", "PAGE_FETCH_STATE_UNSPECIFIED"].includes(i.pageFetchState))
      out.push({ kind: "gsc-fetch", url: i.url, detail: `Googlebot fetch ${i.pageFetchState} (${at})` });
    if (i.indexingState === "BLOCKED_BY_META_TAG" || i.indexingState === "BLOCKED_BY_HTTP_HEADER")
      out.push({ kind: "gsc-noindex", url: i.url, detail: `${i.indexingState} (${at})` });
    if (i.robotsTxtState === "DISALLOWED") out.push({ kind: "gsc-robots", url: i.url, detail: `robots.txt (${at})` });
  }
  return out;
}

/** Search Console: sitemap errors and URL Inspection of `inspect` sitemap URLs (daySample). Throws on API errors. */
export async function gscHealth(token: string, domain: string, urls: string[], inspect: number): Promise<Problem[]> {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const base = gscBase(domain);
  const property = decodeURIComponent(base.split("/sites/")[1] ?? "");
  const maps = await fetch(`${base}/sitemaps`, { headers, signal: AbortSignal.timeout(TIMEOUT) });
  if (!maps.ok) throw new Error(`Search Console sitemaps: HTTP ${maps.status}`);
  const problems = sitemapProblems(((await maps.json()) as { sitemap?: SitemapStatus[] }).sitemap ?? []);
  const results: Inspection[] = [];
  for (const url of daySample(urls, inspect)) {
    const r = await fetch("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", {
      method: "POST",
      headers,
      body: JSON.stringify({ inspectionUrl: url, siteUrl: property }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (!r.ok) throw new Error(`URL Inspection: HTTP ${r.status}`);
    const idx = ((await r.json()) as { inspectionResult?: { indexStatusResult?: Omit<Inspection, "url"> } })
      .inspectionResult?.indexStatusResult;
    results.push({ url, ...idx });
  }
  return [...problems, ...inspectionProblems(results)];
}

// ---------------------------------------------------------------- watch issues

/** What the bugfix job should do about each kind (the issue text names it). */
export const HOW_TO_FIX: Record<Kind, string> = {
  sitemap: "serve a sitemap that lists only this site's own canonical URLs and name it in robots.txt",
  status: "list only final URLs: make each answer 200 itself, or drop it from the sitemap (redirected/removed pages)",
  noindex: "pages listed in the sitemap must be indexable: remove the noindex, or drop the page from the sitemap",
  robots: "robots.txt must allow every sitemap URL: change the rule or drop the URL from the sitemap",
  canonical: "each listed page needs exactly one <link rel=canonical> to its own sitemap URL (scheme, host, slash)",
  hreflang: "every hreflang alternate must answer 200 and list this page back (reciprocal, valid language codes)",
  "json-ld": "JSON-LD must parse and carry @context https://schema.org and an @type on every node",
  "broken-link": "fix or remove links to missing pages, or redirect the old path to the page that replaced it",
  "host-index": "make every response of that host send X-Robots-Tag: noindex (Worker middleware or zone header rule)",
  "twin-index":
    "send X-Robots-Tag: noindex on machine twins (llms.txt, .md twins, feeds, /__manifest); never on sitemaps",
  "gsc-sitemap": "Search Console reports errors in a submitted sitemap: fix the sitemap, then resubmit it",
  "gsc-fetch": "Googlebot could not fetch sitemap URLs (server error, 403, redirect error): make them answer 200",
  "gsc-noindex": "Google saw noindex on sitemap URLs: remove it or drop the URLs from the sitemap",
  "gsc-robots": "Google is blocked by robots.txt on sitemap URLs: allow them or drop them from the sitemap",
};

/**
 * Watch `/v1/batch` error items: one per kind, fingerprint `site-health/<kind>/<host>` (one issue per kind and site,
 * reopened by watch when it comes back after a fix), uuid stable per product, kind and day (a re-run sends nothing
 * twice). The bugfix job takes them like any other error.
 */
export function healthItems(product: string, day: string, problems: Problem[], site: string) {
  const host = new URL(site).hostname;
  const byKind = new Map<Kind, Problem[]>();
  for (const p of problems) byKind.set(p.kind, [...(byKind.get(p.kind) ?? []), p]);
  return [...byKind].map(([kind, list]) => {
    const first = list[0] as Problem;
    const what = kind === "broken-link" ? "linked URLs" : "sitemap URLs";
    return {
      type: "error",
      uuid: uuidOf(`${product}:site-health:${kind}:${day}`),
      ts: new Date().toISOString(),
      level: "error",
      environment: "production",
      service: "site-health",
      logentry: {
        message: `Search health ${host}: ${kind} on ${list.length} ${what} (e.g. ${first.url}: ${first.detail})`,
      },
      fingerprint: ["site-health", kind, host],
      tags: { kind, source: "site-health" },
      extra: { fix: HOW_TO_FIX[kind], problems: list.slice(0, 50), total: list.length },
    };
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const manifest = existsSync(".kit/manifest.json")
    ? (JSON.parse(readFileSync(".kit/manifest.json", "utf8")) as { product: { domain?: string } })
    : undefined;
  const siteArg = opt("site") ?? (manifest?.product.domain ? `https://${manifest.product.domain}` : undefined);
  if (!siteArg || args.includes("--help")) {
    console.error("usage: site-health.ts [--site https://<domain>] [--sample N] [--max-links N] [--json]");
    process.exit(2);
  }
  const res = await checkSite(new URL(siteArg), {
    ...(opt("sample") ? { sample: Number(opt("sample")) } : {}),
    ...(opt("max-links") ? { maxLinks: Number(opt("max-links")) } : {}),
  });
  if (args.includes("--json")) console.log(JSON.stringify({ ...res, urls: undefined }));
  else {
    for (const p of res.problems) console.log(`FAIL ${p.kind} ${p.url}: ${p.detail}`);
    console.log(
      `site health ${siteArg}: ${res.checked} of ${res.sitemapUrls} sitemap URLs, ${res.links} links checked, ${res.problems.length} problems`,
    );
  }
  process.exit(res.problems.length ? 1 : 0);
}
