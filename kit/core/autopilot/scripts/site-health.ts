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
 *   - `internal-utm` no link from these pages to a page of the same site (or another host of its domain) carries
 *                   `utm_*` tags: an own-site click would replace the visitor's real source (search, referral) as the
 *                   last touch (attribution.md); UTM belongs only on links posted off the site;
 *   - `host-index`  the product's other hosts (`app.`, `api.`, `dl.`, `staging.`, `preview.` of the domain) never answer
 *                   200 to Google as an indexable page: they send `X-Robots-Tag: noindex` (or a noindex meta);
 *   - `sitemap`     a sitemap exists, is reachable and lists only URLs of the site;
 *   - `client-nav`  a React Router site answers its single-fetch data URL (`<path>.data`) for every page: an
 *                   in-site click asks for that URL, and a loader that reads the page path with `.data` left on
 *                   answers 404 there while the full page load works.
 * Advisory kinds (`client-nav` above and the page quality below) print as WARN and never fail the exit code; the daily
 * collector files them as watch issues like the rest. Page quality:
 *   - `meta`        a `<title>` of at most 60 characters and a meta description of 50-155, unique titles;
 *   - `headings`    one `<h1>` and no skipped heading level going down (h2 -> h4);
 *   - `images`      every `<img>` has `alt` (`alt=""` for decoration); content images (inside `<main>`/`<article>`
 *                   when the page has one) have alt of at most 125 characters and `width`/`height`;
 *   - `lastmod`     every sitemap URL carries a `<lastmod>` (the content date: IndexNow re-sends only newer
 *                   dates) and none is in the future;
 *   - `twin-canonical` a page's `.md` twin names the page in `Link: <url>; rel="canonical"`.
 * `--sample N` checks N sitemap URLs (the same N on one day, others the next: the daily collector's mode); default all.
 * Page quality (`meta`, `headings`, `images`) runs on every sitemap URL whatever the sample, and names every
 * offending image, so an issue lists all that a fix must clean. `--only kind,kind` prints just those kinds.
 * Exit 0 clean (advisory WARN lines allowed), 1 problems (one line each), 2 bad usage. `--json` prints `{checked, links, problems}`.
 *
 * The daily `search.ts collect` runs the same check on a sample, adds Search Console's own view (sitemap errors,
 * URL Inspection of a few sitemap URLs) and files every kind of problem as one watch issue, which the product's
 * bugfix job fixes like any other error. The web pack's deploy script runs the full check after the smoke test.
 */
import { lookup } from "node:dns/promises";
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
  "internal-utm",
  "twin-index",
  "host-index",
  "client-nav",
  "meta",
  "headings",
  "images",
  "lastmod",
  "twin-canonical",
] as const;
export type Kind = (typeof KINDS)[number] | "gsc-sitemap" | "gsc-fetch" | "gsc-noindex" | "gsc-robots";

/**
 * Kinds that never fail a deploy (exit code) but are still filed as watch issues for the bugfix job: page quality,
 * and `client-nav`, which a live site may already have (a failed post-promotion check must not undo a good release).
 */
export const ADVISORY_KINDS: ReadonlySet<Kind> = new Set<Kind>([
  "client-nav",
  "meta",
  "headings",
  "images",
  "lastmod",
  "twin-canonical",
]);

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
  /** the `Link` header (machine twins name their page as canonical there) */
  link?: string;
  /** the `Retry-After` header (seconds) of a site that asks for less traffic */
  retryAfter?: string;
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
      link: r.headers.get("link") ?? "",
      retryAfter: r.headers.get("retry-after") ?? "",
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
  /** the head's `<title>` text (entities decoded), null when there is none */
  title: string | null;
  descriptions: string[];
  /** heading levels and texts in document order */
  headings: { level: number; text: string }[];
  /** `inMain`: inside `<main>` or `<article>` (content, not the header's logo or the footer's badges) */
  images: { src: string; alt: string | null; sized: boolean; hidden: boolean; inMain: boolean }[];
  /** the page has a `<main>` or `<article>` element */
  hasMain: boolean;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  mdash: "\u2014",
  ndash: "\u2013",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  hellip: "\u2026",
  middot: "\u00b7",
  bull: "\u2022",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  times: "\u00d7",
  rarr: "\u2192",
};
/** HTML text as a reader sees it: entities decoded, whitespace collapsed. */
export const decodeText = (s: string): string =>
  s
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
      const code = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    })
    .replace(/\s+/g, " ")
    .trim();
/** Characters as a reader counts them (code points, not UTF-16 units). */
const chars = (s: string) => [...s].length;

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
  const f: PageFacts = {
    robots: [],
    canonicals: [],
    feeds: [],
    hreflang: [],
    jsonld: [],
    links: [],
    title: null,
    descriptions: [],
    headings: [],
    images: [],
    hasMain: false,
  };
  let mainDepth = 0;
  let ld: string[] | null = null;
  let title: string[] | null = null;
  let heading: string[] | null = null;
  const rw = new HTMLRewriter()
    .on("meta", {
      element(e) {
        const name = (e.getAttribute("name") ?? "").toLowerCase();
        if (name === "robots" || name === "googlebot") f.robots.push((e.getAttribute("content") ?? "").toLowerCase());
        if (name === "description") f.descriptions.push(decodeText(e.getAttribute("content") ?? ""));
      },
    })
    .on("head > title", {
      element(e) {
        if (f.title !== null || title) return;
        const buf: string[] = [];
        title = buf;
        e.onEndTag(() => {
          f.title = decodeText(buf.join(""));
          title = null;
        });
      },
      text(t) {
        title?.push(t.text);
      },
    })
    .on("h1, h2, h3, h4, h5, h6", {
      element(e) {
        const buf: string[] = [];
        const h = { level: Number(e.tagName.slice(1)), text: "" };
        f.headings.push(h);
        heading = buf;
        e.onEndTag(() => {
          h.text = decodeText(buf.join("")).slice(0, 60);
          heading = null;
        });
      },
      text(t) {
        heading?.push(t.text);
      },
    })
    .on("main, article", {
      element(e) {
        f.hasMain = true;
        mainDepth++;
        e.onEndTag(() => {
          mainDepth--;
        });
      },
    })
    .on("img", {
      element(e) {
        const role = (e.getAttribute("role") ?? "").toLowerCase();
        f.images.push({
          src: e.getAttribute("src") ?? e.getAttribute("srcset")?.split(/[\s,]/)[0] ?? "",
          alt: e.hasAttribute("alt") ? decodeText(e.getAttribute("alt") ?? "") : null,
          sized: !!e.getAttribute("width") && !!e.getAttribute("height"),
          hidden: e.getAttribute("aria-hidden") === "true" || role === "presentation" || role === "none",
          inMain: mainDepth > 0,
        });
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
/** A link to the site itself or another host of its domain (`app.`, `docs.`): never an acquisition. */
const ownLink = (url: string, site: URL) => {
  if (sameSite(url, site)) return true;
  try {
    return new URL(url).hostname.endsWith(`.${bare(site.hostname)}`);
  } catch {
    return false;
  }
};
/** True when a `Link` header names `page` with rel=canonical. */
export const canonicalLink = (link: string, page: string): boolean =>
  link.split(/,(?=\s*<)/).some((part) => {
    const m = /^\s*<([^>]+)>(.*)$/.exec(part);
    return !!m && m[1] === page && /rel\s*=\s*"?canonical"?/i.test(m[2] ?? "");
  });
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

/** Limits of the page-quality checks (standard blog.md rules 5-6: title, description, alt text). */
export const LIMITS = { title: 60, descriptionMin: 50, descriptionMax: 155, altMax: 125 } as const;

/** `meta`, `headings` and `images` problems of one page's facts (advisory kinds). */
export function pageQuality(f: PageFacts): { kind: Kind; detail: string }[] {
  const out: { kind: Kind; detail: string }[] = [];
  const t = f.title ?? "";
  if (!t) out.push({ kind: "meta", detail: "no <title>" });
  else if (chars(t) > LIMITS.title)
    out.push({ kind: "meta", detail: `title has ${chars(t)} characters (at most ${LIMITS.title}): "${t}"` });
  const d = f.descriptions[0] ?? "";
  if (!d) out.push({ kind: "meta", detail: "no meta description" });
  else if (chars(d) > LIMITS.descriptionMax || chars(d) < LIMITS.descriptionMin)
    out.push({
      kind: "meta",
      detail: `description has ${chars(d)} characters (${LIMITS.descriptionMin}-${LIMITS.descriptionMax})`,
    });
  if (f.descriptions.length > 1) out.push({ kind: "meta", detail: `${f.descriptions.length} meta descriptions` });
  const h1 = f.headings.filter((h) => h.level === 1).length;
  if (h1 !== 1) out.push({ kind: "headings", detail: h1 ? `${h1} <h1> elements (one per page)` : "no <h1>" });
  let prev = 0;
  for (const h of f.headings) {
    if (prev && h.level > prev + 1) {
      out.push({ kind: "headings", detail: `<h${h.level}> "${h.text}" follows <h${prev}> (skips a level)` });
      break;
    }
    prev = h.level;
  }
  const shown = f.images.filter((i) => !i.hidden && !i.src.startsWith("data:"));
  const content = shown.filter((i) => i.inMain || !f.hasMain);
  const noAlt = shown.filter((i) => i.alt === null);
  const badAlt = content.filter((i) => i.alt && chars(i.alt) > LIMITS.altMax);
  const unsized = content.filter((i) => !i.sized);
  // every offending image by name, not one example: a fix of the example alone leaves the page failing
  const named = (list: string[]) =>
    `${list.slice(0, 10).join(", ")}${list.length > 10 ? ` and ${list.length - 10} more` : ""}`;
  if (noAlt.length)
    out.push({ kind: "images", detail: `${noAlt.length} <img> without alt (${named(noAlt.map((i) => i.src))})` });
  if (badAlt.length)
    out.push({
      kind: "images",
      detail: `${badAlt.length} alt texts over ${LIMITS.altMax} characters (move the detail into a caption; ${named(badAlt.map((i) => `${i.src} ${chars(i.alt ?? "")}`))})`,
    });
  if (unsized.length)
    out.push({
      kind: "images",
      detail: `${unsized.length} <img> without width and height (layout shift; ${named(unsized.map((i) => i.src))})`,
    });
  return out;
}

/**
 * React Router's single-fetch data URLs of a page (what an in-site click requests), newest naming first:
 * `/a` -> `/a.data`; `/a/` -> `/a/_.data` (then `/a.data`); `/` -> `/_.data` (then `/_root.data`, older 7.x).
 */
export function dataUrls(url: string): string[] {
  const u = new URL(url);
  const bare = u.pathname.replace(/\/+$/, "");
  const paths = u.pathname.endsWith("/") ? [`${bare}/_.data`, bare ? `${bare}.data` : "/_root.data"] : [`${bare}.data`];
  return paths.map((p) => `${u.origin}${p}${u.search}`);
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

/**
 * Pages fetched at once. The daily check reads every sitemap URL, most of them in no cache: 6 at once asked one site
 * for 15 uncached pages a second and overloaded its database, so our own monitor filed the errors real visitors got.
 */
const CONCURRENCY = 2;
const PAUSE_MS = 5_000;
const MAX_PAUSE_MS = 30_000;

/** A site that answers 429 or 503 gets a pause of the whole crawl (`Retry-After`, at most 30 s), then one more ask. */
export function polite(get: Fetch, sleep: (ms: number) => Promise<unknown> = (ms) => Bun.sleep(ms)): Fetch {
  let pause: Promise<unknown> | null = null;
  return async (url) => {
    if (pause) await pause;
    const r = await get(url);
    if (r.status !== 429 && r.status !== 503) return r;
    const asked = Number(r.retryAfter) * 1000;
    pause ??= sleep(Math.min(asked > 0 ? asked : PAUSE_MS, MAX_PAUSE_MS)).then(() => {
      pause = null;
    });
    await pause;
    return get(url);
  };
}

export interface CheckOptions {
  fetch?: Fetch;
  /** sitemap reader (search.ts `Get`); default plain fetch */
  get?: Get;
  /**
   * check only this many sitemap URLs (daySample); default all. Page quality (`meta`, `headings`, `images`) still runs on every
   * sitemap URL (up to `qualityMax`), so one issue names every page that fails a kind.
   */
  sample?: number;
  /** sitemap URLs checked for page quality; default 2000 */
  qualityMax?: number;
  day?: number;
  /** distinct same-site links fetched for `broken-link`; default 300 */
  maxLinks?: number;
  /** default 2 (`CONCURRENCY`) */
  concurrency?: number;
}

export interface CheckResult {
  sitemapUrls: number;
  checked: number;
  /** sitemap URLs checked for page quality (`meta`, `headings`, `images`): all of them, whatever the sample */
  quality: number;
  links: number;
  problems: Problem[];
  /** every sitemap URL (the collector samples them for URL Inspection) */
  urls: string[];
}

/** Check the site's sitemap URLs (see the file comment). Never throws on site errors: they are problems. */
export async function checkSite(site: URL, o: CheckOptions = {}): Promise<CheckResult> {
  const get = polite(o.fetch ?? httpFetch);
  const problems: Problem[] = [];
  const add = (kind: Kind, url: string, detail: string) => problems.push({ kind, url, detail });
  const robotsRes = await get(`${site.origin}/robots.txt`);
  const robotsTxt = robotsRes.status === 200 ? robotsRes.html : "";
  const rules = robotsRules(robotsTxt);

  let urls: string[] = [];
  let entries: { loc: string; lastmod?: string }[] = [];
  try {
    const maps = await findSitemaps(site, o.get);
    if (!maps.length) add("sitemap", site.origin, "no sitemap (robots.txt Sitemap: lines, /sitemap.xml)");
    else {
      entries = await sitemapEntries(maps, o.get);
      urls = [...new Set(entries.map((e) => e.loc))];
    }
  } catch (e) {
    add("sitemap", site.origin, `sitemap unreadable: ${(e as Error).message.slice(0, 120)}`);
  }
  for (const u of urls) if (!sameSite(u, site)) add("sitemap", u, "listed in the sitemap but not on this site");
  const own = urls.filter((u) => sameSite(u, site));
  // lastmod: the content date of each page (search.ts submit re-sends a URL to IndexNow only when it grows)
  const undated = entries.filter((e) => sameSite(e.loc, site) && !e.lastmod);
  if (undated.length)
    add(
      "lastmod",
      undated[0]?.loc ?? site.origin,
      `${undated.length} of ${own.length} sitemap URLs have no <lastmod> (use the content's updated date, never the build date)`,
    );
  const tomorrow = Date.now() + 86_400_000;
  for (const e of entries)
    if (e.lastmod && sameSite(e.loc, site) && Date.parse(e.lastmod) > tomorrow)
      add("lastmod", e.loc, `<lastmod> ${e.lastmod} is in the future`);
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

  await pool(chosen, o.concurrency ?? CONCURRENCY, async (url) => {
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
    for (const q of pageQuality(f)) add(q.kind, self, q.detail);
    // React Router: an in-site click loads `<path>.data`; a 4xx there breaks the click while the page itself works
    if (r.html.includes("__reactRouterContext")) {
      const tried: string[] = [];
      let ok = false;
      for (const d of dataUrls(self)) {
        const status = (await once(d)).status;
        if (status > 0 && status < 400) {
          ok = true;
          break;
        }
        tried.push(`${d} answers ${status || "nothing"}`);
      }
      if (!ok)
        add(
          "client-nav",
          self,
          `${tried.join(", ")}: an in-site click to this page fails (loaders must read the page path without ".data")`,
        );
    }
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
  const twinOf = new Map<string, string>();
  for (const url of chosen.slice(0, TWIN_PAGES)) {
    const u = new URL(url);
    if (u.pathname !== "/") twinOf.set(`${u.origin}${u.pathname.replace(/\/$/, "")}.md`, u.href);
  }
  await pool([...twins], o.concurrency ?? CONCURRENCY, async (url) => {
    const r = await once(url);
    if (r.status !== 200) return;
    if (!/noindex|none/i.test(r.xRobots))
      add("twin-index", url, "answers 200 without X-Robots-Tag: noindex (a machine twin of a page)");
    else if (twinOf.has(url) && !canonicalLink(r.link ?? "", twinOf.get(url) as string))
      add("twin-canonical", url, `no Link: <${twinOf.get(url)}>; rel="canonical" header (the page it mirrors)`);
  });

  // Page quality on EVERY sitemap URL, not only today's sample: a fix of the sampled pages alone came back as
  // "regressed" the next day on pages of the next sample. The issue lists every page failing the kind instead.
  const sampled = new Set(chosen.map((u) => new URL(u).href));
  const rest = own
    .map((u) => new URL(u).href)
    .filter((u) => !sampled.has(u) && robotsAllows(rules, pathOf(u)))
    .slice(0, o.qualityMax ?? 2000);
  await pool(rest, o.concurrency ?? CONCURRENCY, async (self) => {
    const f = await factsOf(self);
    if (f) for (const q of pageQuality(f)) add(q.kind, self, q.detail);
  });

  // the product's other hosts: a 200 page there without noindex gets indexed next to the site
  const apex = site.hostname.replace(/^www\./, "");
  await pool(OTHER_HOSTS, o.concurrency ?? CONCURRENCY, async (sub) => {
    const url = `https://${sub}.${apex}/`;
    const r = await once(url);
    if (r.status !== 200 || /noindex|none/i.test(r.xRobots)) return;
    const meta = r.html ? (await pageFacts(r.html, url)).robots : [];
    if (!meta.some((c) => /noindex|none/.test(c)))
      add("host-index", url, "answers 200 without X-Robots-Tag: noindex (not the site: app, API, downloads, previews)");
  });

  // own-site links with utm_* tags: each click would overwrite the visitor's real last touch
  const tagged = new Set<string>();
  for (const url of chosen) {
    for (const l of facts.get(new URL(url).href)?.links ?? []) {
      if (tagged.has(l) || !ownLink(l, site)) continue;
      const keys = [...new URL(l).searchParams.keys()].filter((k) => k.toLowerCase().startsWith("utm_"));
      if (!keys.length) continue;
      tagged.add(l);
      add("internal-utm", l, `linked from ${url} with ${keys.join(", ")}`);
    }
  }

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
  await pool(links, o.concurrency ?? CONCURRENCY, async (l) => {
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
  // one title per page: two sitemap pages with the same title compete for the same query
  const byTitle = new Map<string, string>();
  for (const url of [...chosen, ...rest]) {
    const t = facts.get(new URL(url).href)?.title;
    if (!t) continue;
    const first = byTitle.get(t);
    if (first) add("meta", url, `same title as ${first}: "${t}"`);
    else byTitle.set(t, url);
  }
  // status problems of sitemap URLs are also counted when another page links them: keep one line per URL and kind
  const seen = new Set<string>();
  const unique = problems.filter((p) => {
    const k = `${p.kind} ${p.url} ${p.detail}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
  return {
    sitemapUrls: own.length,
    checked: chosen.length,
    quality: chosen.length + rest.length,
    links: links.length,
    problems: unique,
    urls: own,
  };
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

/** True only when DNS says the name does not exist: a resolver that fails or times out proves nothing. */
export async function hostGone(host: string): Promise<boolean> {
  try {
    await lookup(host);
    return false;
  } catch (error) {
    return (error as { code?: string }).code === "ENOTFOUND";
  }
}

/**
 * The submitted sitemaps this product can answer for. A domain property also lists the sitemaps of its other hosts, and
 * a host that was taken down keeps its entry (with errors) until someone deletes it in Search Console: no change of this
 * product fixes that, so it is a log line, never an issue. The property's own host always counts, also when DNS fails.
 */
export async function liveSitemaps(
  list: SitemapStatus[],
  property: string,
  gone: (host: string) => Promise<boolean> = hostGone,
): Promise<SitemapStatus[]> {
  const bare = (host: string) => host.replace(/^www\./, "");
  const own = bare(
    URL.canParse(property) && !property.startsWith("sc-domain:")
      ? new URL(property).hostname
      : property.replace("sc-domain:", ""),
  );
  const out: SitemapStatus[] = [];
  for (const s of list) {
    const host = URL.canParse(s.path) ? new URL(s.path).hostname : "";
    if (Number(s.errors ?? 0) > 0 && host && bare(host) !== own && (await gone(host)))
      console.log(`health gsc: ${s.path} is still submitted but ${host} no longer exists: delete it in Search Console`);
    else out.push(s);
  }
  return out;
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
  const submitted = ((await maps.json()) as { sitemap?: SitemapStatus[] }).sitemap ?? [];
  const problems = sitemapProblems(await liveSitemaps(submitted, property));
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
  "internal-utm":
    "drop the utm_* tags from links between the site's own pages (blog CTAs, banners, nav); UTM only on off-site links",
  "host-index": "make every response of that host send X-Robots-Tag: noindex (Worker middleware or zone header rule)",
  "twin-index":
    "send X-Robots-Tag: noindex on machine twins (llms.txt, .md twins, feeds, /__manifest); never on sitemaps",
  "client-nav":
    "React Router loaders get `<path>.data` on in-site clicks: strip the .data suffix before reading the path (or use params); click a link on the live site to confirm",
  meta: "give every page its own <title> of at most 60 characters and one meta description of 50-155 characters",
  headings:
    "one <h1> per page; headings go down one level at a time (add the missing h2, or style a lower level instead)",
  images:
    'every <img> needs alt (alt="" when decorative); content images: alt of at most 125 characters (detail goes in a caption) and width/height from the file\'s real size',
  lastmod:
    "give every sitemap URL a <lastmod>: the date its content last changed (front matter updated, release date), never the build date",
  "twin-canonical": 'send Link: <page URL>; rel="canonical" with each .md twin, next to X-Robots-Tag: noindex',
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
    const what = kind === "broken-link" || kind === "internal-utm" ? "linked URLs" : "sitemap URLs";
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
    console.error(
      "usage: site-health.ts [--site https://<domain>] [--sample N] [--max-links N] [--only kind,kind] [--json]",
    );
    process.exit(2);
  }
  const res = await checkSite(new URL(siteArg), {
    ...(opt("sample") ? { sample: Number(opt("sample")) } : {}),
    ...(opt("max-links") ? { maxLinks: Number(opt("max-links")) } : {}),
  });
  // --only images,meta: just these kinds (a fix's check: no line left for the issue's kind on the whole site)
  const only = opt("only")?.split(",").filter(Boolean);
  if (only) res.problems = res.problems.filter((p) => only.includes(p.kind));
  if (args.includes("--json")) console.log(JSON.stringify({ ...res, urls: undefined }));
  else {
    for (const p of res.problems)
      console.log(`${ADVISORY_KINDS.has(p.kind) ? "WARN" : "FAIL"} ${p.kind} ${p.url}: ${p.detail}`);
    console.log(
      `site health ${siteArg}: ${res.checked} of ${res.sitemapUrls} sitemap URLs (page quality: ${res.quality}), ${res.links} links checked, ${res.problems.length} problems`,
    );
  }
  process.exit(res.problems.some((p) => !ADVISORY_KINDS.has(p.kind)) ? 1 : 0);
}
