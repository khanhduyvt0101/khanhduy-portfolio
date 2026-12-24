import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveJob } from "./src/config.ts";
import {
  addSpend,
  checkQueue,
  checkTools,
  dataBrief,
  isoWeek,
  itemsNeeded,
  type KeywordRow,
  keywordData,
  keywordSearchBrief,
  nextItems,
  nextTool,
  type Queue,
  type QueueItem,
  queueStatus,
  runsWithin,
  useItem,
  weekSpend,
} from "./src/keywords.ts";

const here = import.meta.dir;
const NOW = Date.parse("2026-12-11T05:00:00Z");

const item = (over: Partial<QueueItem> = {}): QueueItem => ({
  id: "2026-W51-1",
  keyword: "how to tag a photo",
  lang: "en",
  intent: "informational",
  action: "new",
  target_url: null,
  cluster: "photos",
  volume: 90,
  difficulty: 12,
  gsc_impressions: null,
  gsc_position: null,
  priority: 60,
  reason: "our own screenshots of the tagging flow; top results show an old UI",
  sources: ["suggest"],
  status: "todo",
  used_by: null,
  used_at: null,
  ...over,
});
const queue = (items: QueueItem[]): Queue => ({ week: "2026-W51", generated_at: "2026-12-11T05:00:00Z", items });

test("keywords job: weekly on Sunday, merges its data, never deploys; prompt under 6 kB", () => {
  expect(resolveJob("keywords")).toMatchObject({
    timeoutMin: 150,
    kind: "keywords",
    merge: "auto",
    deploy: false,
    schedule: "weekly sun 06:00",
  });
  const prompt = readFileSync(join(here, "prompts", "keywords.md"), "utf8");
  expect(prompt.length).toBeLessThan(6 * 1024);
  for (const part of [
    "docs/seo/keywords.json",
    "New items first",
    "below_threshold",
    "position 8-30",
    "Cannibalisation (blocking)",
    "Honesty (blocking)",
    "keywords.ts check",
    "Never call a data vendor another way",
    "keywords.ts spend --add",
    "never estimate them",
    "`skipped:` line",
  ])
    expect(prompt).toContain(part);
});

test("queue check: a valid file passes; schema problems and duplicates are named", () => {
  const ok = queue([
    item(),
    item({
      id: "2026-W51-2",
      keyword: "fix blurry photo",
      action: "refresh",
      target_url: "/blog/blurry",
      priority: 80,
    }),
    item({ id: "2026-W50-1", keyword: "old", status: "used", used_by: "run-1", used_at: "2026-12-09T01:00:00Z" }),
    item({ id: "2026-W50-2", keyword: "gone", status: "skipped", skip_reason: "page now serves it" }),
  ]);
  expect(checkQueue(ok)).toEqual([]);

  expect(checkQueue({ week: "2026-51", generated_at: "x", items: [] }).length).toBe(2);
  const bad = checkQueue(
    queue([
      item(),
      item({ id: "2026-W51-1", keyword: "How  to TAG a photo" }), // same id, same keyword
      item({ id: "b", action: "refresh", target_url: null, keyword: "b" }),
      item({ id: "c", intent: "guess", sources: [], volume: Number.NaN, keyword: "c", difficulty: 140 }),
      item({ id: "d", status: "used", keyword: "d" }),
      item({ id: "e", status: "skipped", keyword: "e", skip_reason: "" }),
    ]),
  ).join("\n");
  for (const part of [
    "duplicate id",
    "is already todo item 2026-W51-1",
    "a refresh item names the page",
    "intent",
    "sources",
    "volume",
    "difficulty: not 0-100",
    "a used item names its run",
    "skip_reason: empty",
  ])
    expect(bad).toContain(part);

  // a new post never repeats a keyword used for a new post; a refresh of that page later is fine
  const used = item({ id: "u", status: "used", used_by: "r", used_at: "2026-12-01T00:00:00Z" });
  expect(checkQueue(queue([used, item({ id: "n" })])).join()).toContain("was already a new post");
  expect(checkQueue(queue([used, item({ id: "r", action: "refresh", target_url: "/blog/tag" })]))).toEqual([]);
  // one open refresh per page
  const twice = checkQueue(
    queue([
      item({ id: "r1", keyword: "a", action: "refresh", target_url: "https://x.example/blog/a/" }),
      item({ id: "r2", keyword: "b", action: "refresh", target_url: "/blog/a" }),
    ]),
  );
  expect(twice.join()).toContain("already has open refresh item r1");
});

test("blog side: new first by evidence, then refresh by priority; use marks the item with run and date", () => {
  const q = queue([
    item({ id: "n-high", keyword: "n1", priority: 95 }),
    item({ id: "r-low", keyword: "r1", action: "refresh", target_url: "/blog/r1", priority: 10 }),
    item({ id: "r-high", keyword: "r2", action: "refresh", target_url: "/blog/r2", priority: 70 }),
  ]);
  expect(nextItems(q).map((i) => i.id)).toEqual(["n-high", "r-high", "r-low"]);
  const after = useItem(q, "r-high", "run-7", new Date(NOW));
  expect(after.items.find((i) => i.id === "r-high")).toMatchObject({
    status: "used",
    used_by: "run-7",
    used_at: "2026-12-11T05:00:00.000Z",
  });
  expect(checkQueue(after)).toEqual([]);
  expect(() => useItem(after, "r-high", "run-8")).toThrow("not todo");
  const s = queueStatus(
    queue([...after.items, item({ id: "old", keyword: "old", added_at: "2026-10-01T00:00:00Z" })]),
    NOW,
  );
  expect(s).toMatchObject({ todo: 3, todo_refresh: 1, todo_new: 2, used_28d: 1, stale: ["old"] });
});

test("weeks and cadence: ISO weeks; blog runs in the next 7 days; need = runs + half", () => {
  expect(isoWeek(Date.parse("2026-12-11T00:00:00Z"))).toBe("2026-W50");
  expect(isoWeek(Date.parse("2027-01-01T00:00:00Z"))).toBe("2026-W53");
  expect(isoWeek(Date.parse("2025-12-29T00:00:00Z"))).toBe("2026-W01");
  expect(runsWithin("0 0 * * 1,3,5", 7, NOW)).toBe(3);
  expect(runsWithin("30 1 * * 2,4,5", 7, NOW)).toBe(3);
  expect(runsWithin("0 23 1,15 * *", 7, NOW)).toBe(1);
  expect(runsWithin("17 */6 * * *", 1, NOW)).toBe(4);
  expect(itemsNeeded(3)).toBe(5);
  expect(itemsNeeded(0)).toBe(0);
});

test("keyword data: host command under a weekly cap, cached, refusals are skips", async () => {
  const state = mkdtempSync(join(tmpdir(), "kw-"));
  const hostEnv = join(state, "host.env");
  writeFileSync(hostEnv, "KIT_KEYWORD_DATA=fake-data\nKIT_KEYWORD_DATA_CAP_USD=0.05\n");
  const env = { KIT_KEYWORD_STATE: state, KIT_HOST_ENV: hostEnv };
  const calls: Record<string, string>[] = [];
  const exec = async (_cmd: string, e: Record<string, string>) => {
    calls.push(e);
    return { code: 0, stdout: JSON.stringify({ cost_usd: 0.03, items: [{ keyword: "a", volume: 10 }] }), stderr: "" };
  };
  const d = { product: "acme", env, now: NOW, exec };
  const first = await keywordData({ op: "volume", keywords: ["a", "a ", "b"], lang: "en", market: "US" }, d);
  expect(first).toMatchObject({ ok: true, cached: false, cost_usd: 0.03, spent_week_usd: 0.03, cap_usd: 0.05 });
  expect(JSON.parse(calls[0]?.KIT_KEYWORD_INPUT ?? "{}")).toMatchObject({
    keywords: ["a", "b"],
    max_usd: 0.05,
    op: "volume",
  });
  expect(calls[0]?.KIT_KEYWORD_PRODUCT).toBe("acme");
  // same request again: from the cache, nothing paid
  expect(await keywordData({ op: "volume", keywords: ["a", "b"], lang: "en", market: "US" }, d)).toMatchObject({
    cached: true,
    cost_usd: 0,
  });
  expect(calls.length).toBe(1);
  await keywordData({ op: "serp", keywords: ["c"], lang: "en" }, d);
  expect(weekSpend(d)).toMatchObject({ usd: 0.06, left: 0 });
  // over the cap: refused before the command runs
  const capped = await keywordData({ op: "ideas", keywords: ["d"], lang: "en" }, d);
  expect(capped).toMatchObject({ ok: false });
  expect(JSON.stringify(capped)).toContain("weekly keyword data cap reached");
  expect(calls.length).toBe(2);
  // next week: a fresh budget
  expect(weekSpend({ ...d, now: NOW + 7 * 86_400_000 })).toMatchObject({ usd: 0, left: 0.05 });
  // spend guard refusal (exit 75) and no command
  const refused = await keywordData(
    { op: "ideas", keywords: ["e"], lang: "en" },
    {
      ...d,
      now: NOW + 7 * 86_400_000,
      exec: async () => ({ code: 75, stdout: "", stderr: "paused by Spend Guard: budget" }),
    },
  );
  expect(JSON.stringify(refused)).toContain("paused by Spend Guard");
  const none = await keywordData(
    { op: "ideas", keywords: ["e"], lang: "en" },
    { ...d, env: { KIT_KEYWORD_STATE: state, KIT_HOST_ENV: join(state, "missing") } },
  );
  expect(JSON.stringify(none)).toContain("no keyword data command");
  expect(existsSync(join(state, "acme.spend.json"))).toBe(true);
});

test("autocomplete is free and cached", async () => {
  const state = mkdtempSync(join(tmpdir(), "kw-"));
  let hits = 0;
  const fetcher = (async (url: URL) => {
    hits++;
    expect(String(url)).toContain("hl=vi");
    expect(String(url)).toContain("gl=vn");
    return new Response(JSON.stringify(["bot discord", ["bot discord nhạc", "bot discord tts"]]));
  }) as unknown as typeof fetch;
  const d = {
    product: "acme",
    env: { KIT_KEYWORD_STATE: state, KIT_HOST_ENV: join(state, "none") },
    now: NOW,
    fetcher,
  };
  const a = await keywordData({ op: "suggest", keywords: ["bot discord"], lang: "vi", market: "VN" }, d);
  expect(a).toMatchObject({
    ok: true,
    cost_usd: 0,
    items: [{ keyword: "bot discord", suggestions: ["bot discord nhạc", "bot discord tts"] }],
  });
  await keywordData({ op: "suggest", keywords: ["bot discord"], lang: "vi", market: "VN" }, d);
  expect(hits).toBe(1);
});

test("search lines: position 8-30, top queries, rising against the week before, low CTR, unseen pages", () => {
  const r = (
    kind: string,
    key: string,
    impressions: number,
    clicks: number,
    position: number,
    end: string,
  ): KeywordRow => ({
    kind,
    key,
    impressions,
    clicks,
    position,
    win_end: end,
    days: 28,
  });
  const rows = [
    r("query", "striking", 300, 2, 12.4, "2026-12-10"),
    r("query", "deep", 5, 0, 25, "2026-12-10"),
    r("query", "brand", 900, 200, 1.2, "2026-12-10"),
    r("query", "rising", 120, 1, 9, "2026-12-10"),
    r("query", "rising", 30, 0, 14, "2026-12-03"),
    r("query", "flat", 100, 1, 40, "2026-12-10"),
    r("query", "flat", 95, 1, 40, "2026-12-03"),
    r("query", "brand", 880, 190, 1.3, "2026-12-03"),
    r("query", "striking", 280, 2, 13, "2026-12-03"),
    r("query", "new-one", 40, 0, 20, "2026-12-10"),
    r("page", "https://x.example/", 1000, 200, 2, "2026-12-10"),
    r("page", "https://x.example/blog/low", 500, 0, 9, "2026-12-10"),
    { ...r("page", "https://x.example/blog/new", 0, 0, 0, "2026-12-10"), lastmod: "2026-11-01" },
  ];
  const b = keywordSearchBrief(rows, "https://x.example");
  expect(b.window).toBe("28 days to 2026-12-10");
  expect(String(b.queries_pos_8_30)).toContain('"striking"');
  expect(String(b.queries_pos_8_30)).not.toContain('"deep"'); // under 10 impressions
  expect(String(b.queries_top_7)).toContain('"brand"');
  expect(b.rising_queries).toEqual([
    '"rising" · 120 impr · 1 clicks · CTR 0.8% · pos 9.0 · was 30',
    '"new-one" · 40 impr · 0 clicks · CTR 0.0% · pos 20.0 · was absent',
  ]);
  expect(String(b.low_ctr_pages)).toContain("/blog/low");
  expect(b.pages_without_impressions).toEqual(["/blog/new (lastmod 2026-11-01)"]);
});

test("data source in the briefing: command, else host notes for an agent tool, else none; spend --add counts", () => {
  const state = mkdtempSync(join(tmpdir(), "kw-"));
  const guide = join(state, "guide.md");
  writeFileSync(guide, "Use the data tool; book each cost.\n");
  const hostEnv = join(state, "host.env");
  writeFileSync(hostEnv, `KIT_KEYWORD_DATA_GUIDE=${guide}\n`);
  const d = { product: "acme", env: { KIT_KEYWORD_STATE: state, KIT_HOST_ENV: hostEnv }, now: NOW };
  addSpend(d, "volume", 0.25);
  const b = dataBrief(d);
  expect(b).toMatchObject({
    guide: "Use the data tool; book each cost.\n",
    budget: "0.250 of 1 USD spent this week (0.750 left)",
  });
  expect(String(b.source)).toContain("keywords.ts spend --add");
  expect(String(b.rules)).toContain("no auth header"); // the boxed-run relay rules come from the Kit, not the host
  writeFileSync(hostEnv, `KIT_KEYWORD_DATA=x\nKIT_KEYWORD_DATA_GUIDE=${guide}\n`);
  expect(String(dataBrief(d).source)).toContain("command");
  expect(
    String(dataBrief({ ...d, env: { KIT_KEYWORD_STATE: state, KIT_HOST_ENV: join(state, "no") } }).source),
  ).toContain("none");
});

// Free tools play (growth.md rule 21): value = CPC x volume, the selection rule is in the check, no estimates.
test("tools: value rule enforced, skipped needs a reason, next tool is the highest value", () => {
  const tool = (o: Record<string, unknown> = {}) => {
    const t = {
      keyword: "invoice number generator",
      lang: "en",
      volume: 1900,
      cpc: 4.1,
      serp_tools: 4,
      core: false,
      reason: "the product makes invoices",
      sources: ["data:volume"],
      status: "todo",
      ...o,
    } as Record<string, unknown>;
    return { value: (t.cpc as number) * (t.volume as number), ...t, ...("value" in o ? { value: o.value } : {}) };
  };
  expect(checkTools([tool()])).toEqual([]);
  expect(checkTools([tool({ keyword: "rare", volume: 120, cpc: 18 })])).toEqual([]);
  expect(checkTools([tool({ keyword: "core", cpc: 1.2, core: true })])).toEqual([]);
  const bad = checkTools([
    tool({ keyword: "cheap", cpc: 0.3 }),
    tool({ keyword: "small", volume: 120, cpc: 5 }),
    tool({ keyword: "mid", cpc: 1.2 }),
    tool({ keyword: "guide", serp_tools: 2 }),
    tool({ keyword: "wrong", value: 99 }),
    tool({ keyword: "guess", volume: null }),
    tool({ keyword: "s", status: "skipped" }),
    tool(),
    tool(),
  ]).join("\n");
  for (const part of [
    "CPC 0.3 under 0.5",
    "volume 120 under 300 needs CPC 15+",
    "does not feed the core action",
    "write a guide",
    "is not cpc x volume",
    "volume: not a number from the data source",
    "a skipped candidate says why",
    "already todo",
  ])
    expect(bad).toContain(part);
  // a failing candidate marked skipped with a reason passes; the queue check runs the tools check
  expect(checkTools([tool({ cpc: 0.2, status: "skipped", skip_reason: "cheap traffic" })])).toEqual([]);
  const q = queue([item()]);
  expect(checkQueue({ ...q, tools: "x" })).toContain("tools: not an array");
  const best = nextTool({
    ...q,
    tools: [
      tool({ keyword: "a" }),
      tool({ keyword: "b", volume: 5000 }),
      tool({ keyword: "c", volume: 9000, status: "used" }),
    ],
  });
  expect(best?.keyword).toBe("b");
  expect(nextTool(q)).toBeNull();
});
