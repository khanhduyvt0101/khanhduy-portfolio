import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  blogPrecheck,
  keywordsPrecheck,
  missingHero,
  notLiveAfter,
  readTask,
  weekReport,
  weekStart,
} from "./src/blog-week.ts";
import { resolveSettings } from "./src/config.ts";
import { checkQueue, newItemFails, newItems, type QueueItem } from "./src/keywords.ts";
import type { Exec, Settings } from "./src/types.ts";
import { realExec } from "./src/util.ts";

// blog.md rule 3 (what counts as a live new post) and growth.md rule 17 (what may be written as one).
const NOW = Date.parse("2026-12-23T10:00:00Z"); // Wednesday of 2026-W52
const LAST_WEEK = NOW - 7 * 86_400_000;
const SITE = "https://acme.example";
const HERO = "/blog/fresh/fresh-hero-og.jpg";

const item = (over: Partial<QueueItem> = {}): QueueItem => ({
  id: "n1",
  keyword: "tag a photo",
  lang: "en",
  intent: "informational",
  action: "new",
  target_url: null,
  cluster: "photos",
  volume: 90,
  difficulty: 12,
  gsc_impressions: null,
  gsc_position: null,
  priority: 1,
  reason: "own screenshots",
  sources: ["data:volume"],
  status: "todo",
  used_by: null,
  used_at: null,
  market: "US",
  data_at: "2026-12-20",
  feature: "the tag editor",
  ...over,
});

const post = (slug: string, o: { date?: string; canonical?: string; head?: string; og?: string } = {}) =>
  `<html><head><link href="${o.canonical ?? `${SITE}/blog/${slug}`}" rel="canonical"/><meta property="og:type" content="article"/>
<meta content="${o.og ?? `${SITE}${HERO}?v=v1`}" property="og:image"/>${o.head ?? ""}
<script type="application/ld+json">${JSON.stringify({ "@graph": [{ "@type": "BlogPosting", datePublished: o.date ?? "2026-12-22" }] })}</script></head></html>`;

/** A product repository with an approved generated hero and a queue, and a fake live site. */
function setup(items: QueueItem[] = [], weekly: Record<string, unknown> = {}, status = "approved") {
  const dir = mkdtempSync(join(tmpdir(), "kit-blog-week-"));
  const put = (f: string, text: string) => {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  };
  put(`site/public${HERO}`, "hero-bytes");
  const hero = { kind: "hero", source: "generated", status, outputs: { og: `../../../public${HERO}` } };
  put("site/content/blog/fresh/images.json", JSON.stringify({ images: [hero] }));
  put("docs/seo/keywords.json", JSON.stringify({ week: "2026-W52", generated_at: "2026-12-21T00:00:00Z", items }));
  for (const c of ["init -q", "add -A", "-c user.name=t -c user.email=t@example.com commit -qm x"])
    Bun.spawnSync(["git", ...c.split(" ")], { cwd: dir });
  const raw = {
    autopilot: {
      product: "acme",
      stateDir: join(dir, "state"),
      jobs: [
        { id: "blog", kind: "blog", schedule: "0 4 * * 1" },
        { id: "keywords", kind: "keywords", schedule: "0 4 * * 0" },
      ],
      blog: { weekly: { maxDifficulty: 15, site: SITE, ...weekly }, imageCommand: "true" },
    },
  };
  mkdirSync(join(dir, "state"));
  const s = resolveSettings(raw as never, dir, { PATH: process.env.PATH });
  const pages: Record<string, string | Response | (() => never)> = {};
  const live = {
    s,
    dir,
    pages,
    sitemap: [] as string[],
    now: NOW,
    exec: realExec as Exec,
    env: { KIT_RUN_ID: "R1", KIT_HOST_ENV: "/nonexistent", KIT_KEYWORD_STATE: join(dir, "kw") },
    fetcher: async (url: string): Promise<Response> => {
      if (url === `${SITE}/sitemap.xml`)
        return new Response(
          `<urlset>${live.sitemap.map((u) => `<url><loc>${SITE}${u}</loc></url>`).join("")}</urlset>`,
        );
      if (url.startsWith(`${SITE}${HERO}`) || url.endsWith("/upload-1.jpg"))
        return new Response("hero-bytes", { headers: { "content-type": "image/jpeg" } });
      if (url.endsWith("/other.jpg")) return new Response("other", { headers: { "content-type": "image/jpeg" } });
      const p = pages[url.slice(SITE.length)];
      if (typeof p === "function") p();
      return p instanceof Response ? p.clone() : p ? new Response(p as string) : new Response("", { status: 404 });
    },
  };
  return live;
}

/** The product was checked before this week with only the old post live. */
async function seenLastWeek(live: ReturnType<typeof setup>) {
  live.sitemap = ["/blog/", "/blog/old"];
  live.pages["/blog/old"] = post("old", { date: "2026-12-01" });
  await weekReport(live.s, { ...live, now: LAST_WEEK });
}

test("ISO weeks start on Monday 00:00 UTC", () => {
  expect(new Date(weekStart(Date.parse("2026-12-27T23:59:59Z"))).toISOString()).toBe("2026-12-21T00:00:00.000Z");
  expect(new Date(weekStart(Date.parse("2026-12-28T00:00:00Z"))).toISOString()).toBe("2026-12-28T00:00:00.000Z");
});

test("a new post counts only when every live check holds", async () => {
  const cases: [string, Partial<Record<"page" | "status", unknown>>, string][] = [
    ["ok", { page: post("fresh") }, ""],
    ["the same image under another name", { page: post("fresh", { og: "https://cdn.example/upload-1.jpg" }) }, ""],
    ["redirect", { page: new Response(null, { status: 301, headers: { location: "/x" } }) }, "answered 301"],
    ["canonical", { page: post("fresh", { canonical: `${SITE}/blog/old` }) }, "canonical is"],
    ["meta noindex", { page: post("fresh", { head: '<meta name="robots" content="noindex"/>' }) }, "noindex"],
    ["header noindex", { page: new Response(post("fresh"), { headers: { "x-robots-tag": "noindex" } }) }, "noindex"],
    ["foreign hero", { page: post("fresh", { og: `${SITE}/other.jpg` }) }, "no approved generated image"],
    ["draft hero", { page: post("fresh"), status: "draft" }, "no approved generated image"],
  ];
  for (const [name, c, why] of cases) {
    const live = setup([], {}, (c.status as string) ?? "approved");
    await seenLastWeek(live);
    live.sitemap.push("/blog/fresh");
    live.pages["/blog/fresh"] = c.page as string;
    const r = await weekReport(live.s, live);
    expect([name, r.state, r.failed.map((f) => f.why).join()]).toEqual([
      name,
      why ? "below" : "met",
      why ? expect.stringContaining(why) : "",
    ]);
  }
});

test("old, re-dated, translated and unlisted posts are not new", async () => {
  const live = setup();
  await seenLastWeek(live);
  live.pages["/blog/old"] = post("old"); // seen last week, now dated this week
  live.pages["/blog/late"] = post("late", { date: "2026-12-18" });
  live.pages["/de/blog/fresh"] = post("x", { canonical: `${SITE}/de/blog/fresh` });
  live.pages["/blog/hidden"] = post("hidden"); // live, not in the sitemap
  live.sitemap = ["/blog/", "/blog/old", "/blog/late", "/de/blog/fresh"];
  expect(await weekReport(live.s, live)).toMatchObject({ state: "below", posts: [], failed: [] });
});

test("a site that does not answer is unknown, never met or below, and the seen list survives it", async () => {
  const live = setup([item()]);
  await seenLastWeek(live);
  const before = readFileSync(join(live.dir, "state/blog-week/acme.json"), "utf8");
  const down = { ...live, fetcher: async () => new Response("", { status: 503 }) };
  expect((await weekReport(live.s, down)).state).toBe("unknown");
  expect(await blogPrecheck(live.s, down)).toMatchObject({ code: 2, line: expect.stringContaining("answered 503") });
  expect(readFileSync(join(live.dir, "state/blog-week/acme.json"), "utf8")).toBe(before);
  live.sitemap.push("/blog/fresh");
  live.pages["/blog/fresh"] = () => {
    throw new Error("reset");
  };
  expect((await weekReport(live.s, live)).state).toBe("unknown");
});

test("the slot's task: new below the floor, then refresh, then extra, then nothing", async () => {
  const live = setup([item({ id: "a", volume: 20 }), item({ id: "b", keyword: "b", volume: 500 })], {
    refresh: 1,
    extra: 1,
  });
  await seenLastWeek(live);
  expect((await blogPrecheck(live.s, live)).code).toBe(0);
  expect(readTask(live.s, "R1")).toMatchObject({ kind: "new", live: [], items: [{ id: "b" }, { id: "a" }] });
  expect(readTask(live.s, "R2")).toBeNull();
  live.sitemap.push("/blog/fresh");
  live.pages["/blog/fresh"] = post("fresh");
  await blogPrecheck(live.s, live);
  expect(readTask(live.s, "R1")).toMatchObject({ kind: "refresh", live: [`${SITE}/blog/fresh`] });
  const noRefresh = (w: Partial<NonNullable<Settings["blogWeekly"]>>): Settings =>
    ({ ...live.s, blogWeekly: { ...live.s.blogWeekly, ...w } }) as Settings;
  await blogPrecheck(noRefresh({ refresh: 0 }), live);
  expect(readTask(live.s, "R1")?.kind).toBe("extra");
  expect((await blogPrecheck(noRefresh({ refresh: 0, extra: 0 }), live)).code).toBe(1);
});

test("merged but not live: released again once, then repaired; a used-up image quota costs no session", async () => {
  const used = item({ id: "u", status: "used", used_by: "fresh", used_at: "2026-12-22T05:00:00Z" });
  const live = setup([used, item({ id: "b", keyword: "b" })]);
  await seenLastWeek(live);
  expect((await blogPrecheck(live.s, live)).line).toStartWith("KIT_RELEASE_PENDING: blog post u (fresh)");
  const task = readTask(live.s, "R1");
  expect(task?.kind).toBe("release");
  // a job that releases nothing itself cannot release again: a session looks at once
  const noDeploy = { ...live.s, jobs: live.s.jobs.map((j) => ({ ...j, deploy: false as const })) };
  await blogPrecheck(noDeploy, live);
  expect(readTask(live.s, "R1")?.kind).toBe("repair");
  const controller = { ...live.s, jobs: live.s.jobs.map((j) => ({ ...j, merge: "controller" as const })) };
  expect((await blogPrecheck(controller, live)).line).toStartWith("blog week: repair:");
  expect(readTask(live.s, "R1")?.kind).toBe("repair");
  if (!task) return;
  expect(await notLiveAfter(live.s, task, { ...live, waitS: 0 })).toContain("no new post counts");
  await blogPrecheck(live.s, live);
  expect(readTask(live.s, "R1")?.kind).toBe("repair");
  live.sitemap.push("/blog/fresh");
  live.pages["/blog/fresh"] = post("fresh");
  expect(await notLiveAfter(live.s, task, { ...live, waitS: 0 })).toBeNull();
  expect((await blogPrecheck(live.s, live)).code).toBe(1);
  live.sitemap.pop(); // a rollback took it offline: not another new post
  live.pages["/blog/fresh"] = "";
  await blogPrecheck(live.s, live);
  expect(readTask(live.s, "R1")?.kind).toBe("repair");

  const full = setup([item()]);
  full.s.blogImageCommand = "exit 75 #";
  await seenLastWeek(full);
  expect(await blogPrecheck(full.s, full)).toMatchObject({ code: 1, line: expect.stringContaining("image quota") });
});

test("a branch in used_by cannot turn a live post into a pending deploy", async () => {
  const used = item({ status: "used", used_by: "ap/blog/run-1", used_at: "2026-12-22T05:00:00Z" });
  const live = setup([used], { extra: 1 });
  await seenLastWeek(live);
  live.sitemap.push("/blog/fresh");
  live.pages["/blog/fresh"] = post("fresh");
  expect(await blogPrecheck(live.s, live)).toEqual({
    code: 2,
    line: "blog week: n1: used_by must be the post slug, not a branch, path or URL",
  });
  expect(readTask(live.s, "R1")).toBeNull();
});

test("no usable keyword: the blog job starts the keywords job; two passing items end the keywords job", async () => {
  const live = setup([item({ volume: null })]);
  await seenLastWeek(live);
  expect(await blogPrecheck(live.s, live)).toMatchObject({
    code: 1,
    line: expect.stringContaining("keywords job starts"),
  });
  expect(JSON.parse(readFileSync(join(live.dir, "state/retry/acme.keywords.json"), "utf8")).job).toBe("keywords");
  expect((await keywordsPrecheck(live.s, live)).code).toBe(0);
  const full = setup([item(), item({ id: "n2", keyword: "b" })]);
  expect((await keywordsPrecheck(full.s, full)).code).toBe(1);
});

test("keyword rule: real evidence, the difficulty cap, intent, feature and fresh numbers", () => {
  const fails = (o: Partial<QueueItem>) => newItemFails(item(o), 15, NOW);
  expect(fails({})).toBeNull();
  expect(fails({ volume: null, gsc_impressions: 20 })).toBeNull();
  expect(fails({ volume: 10, difficulty: 15, intent: "commercial" })).toBeNull();
  expect(fails({ volume: null })).toContain("no evidence");
  expect(fails({ volume: 9, gsc_impressions: 19 })).toContain("no evidence");
  expect(fails({ difficulty: 16 })).toBe("difficulty 16 over 15");
  expect(fails({ difficulty: null })).toBe("difficulty unknown");
  expect(fails({ intent: "navigational" })).toContain("intent");
  expect(fails({ target_url: "/blog/x" })).toContain("a refresh");
  expect(fails({ feature: "" })).toContain("feature");
  expect(fails({ data_at: "2026-11-01" })).toContain("last 31 days");
  expect(fails({ data_at: undefined })).toContain("last 31 days");
});

test("order: own search evidence, then volume / (difficulty + 10); below threshold needs a real number", () => {
  const items = [
    item({ id: "big", keyword: "1", volume: 200, difficulty: 10 }),
    item({ id: "easy", keyword: "2", volume: 150, difficulty: 0 }),
    item({ id: "own", keyword: "3", volume: null, gsc_impressions: 40 }),
    item({ id: "hard", keyword: "4", difficulty: 31, below_threshold: "difficulty 31 over 15" }),
    item({ id: "guess", keyword: "5", volume: null, below_threshold: "no volume" }),
    item({ id: "stale", keyword: "6", difficulty: 31, below_threshold: "difficulty", data_at: "2026-10-01" }),
    item({ id: "seen", keyword: "7", volume: null, gsc_impressions: 6, below_threshold: "no volume" }),
  ];
  const q = { week: "2026-W52", generated_at: "2026-12-21T00:00:00Z", items };
  expect(checkQueue(q)).toEqual([]);
  const n = newItems(q, 15, NOW);
  expect(n.passing.map((i) => i.id)).toEqual(["own", "easy", "big"]);
  expect(n.below.map((i) => i.id)).toEqual(["seen", "hard"]);
  expect(n.refused.map((r) => r.id)).toEqual(["guess", "stale"]);
});

test("a new post without an approved generated hero stops before the gate; a skipped item does not", async () => {
  const { s, dir, exec } = setup();
  const git = (...a: string[]) =>
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir });
  const commit = (file: string, text: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
    git("add", file);
    git("commit", "-qm", file);
  };
  git("branch", "base");
  const check = (over: Partial<Settings> = {}) =>
    missingHero({ ...s, ...over }, exec, { dir, base: "base", head: "HEAD", boxed: false });
  commit("docs/seo/keywords.json", "{}");
  expect(await check()).toBeNull();
  commit("site/content/blog/next.md", "text");
  expect(await check()).toMatchObject({ quota: false, why: expect.stringContaining("no approved generated hero") });
  expect(await check({ blogImageCommand: "exit 75 #" })).toMatchObject({ quota: true });
  const hero = { kind: "hero", source: "generated", status: "approved", outputs: { og: "og.jpg" } };
  commit("site/content/blog/next/images.json", JSON.stringify({ images: [hero] }));
  expect(await check()).toBeNull();
  expect(await check({ blogImageCommand: "exit 1 #" })).toMatchObject({ why: expect.stringContaining("image check") });
});
