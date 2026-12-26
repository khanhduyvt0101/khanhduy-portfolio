/**
 * The keyword queue a product's `keywords` job fills each week and its `blog` job takes from (prompt
 * `keywords.md`, standard `growth.md` rule 17): one JSON file in the product repo, default `docs/seo/keywords.json`.
 * Deterministic parts only: the file check (schema, duplicates), queue counts, how many blog runs the next days
 * hold, taking an item, and the paid keyword data command with its weekly cap and cache. Choosing keywords is
 * the agent's work.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const QUEUE_FILE = "docs/seo/keywords.json";
export const ACTIONS = ["new", "refresh"] as const;
export const STATUSES = ["todo", "used", "skipped"] as const;
export const INTENTS = ["informational", "commercial", "transactional", "navigational"] as const;
/** A todo item older than this is stale: the keywords job re-checks it or marks it skipped with a reason. */
export const STALE_DAYS = 28;
const DAY = 86_400_000;

export interface QueueItem {
  id: string;
  keyword: string;
  lang: string;
  intent: string;
  action: (typeof ACTIONS)[number];
  target_url: string | null;
  cluster: string;
  volume: number | null;
  difficulty: number | null;
  gsc_impressions: number | null;
  gsc_position: number | null;
  priority: number;
  reason: string;
  sources: string[];
  status: (typeof STATUSES)[number];
  used_by: string | null;
  used_at: string | null;
  /** Optional: when the item entered the queue (stale check), the pillar page of its cluster, why it was skipped. */
  added_at?: string;
  pillar_url?: string | null;
  skip_reason?: string;
  /** New items (`growth.md` rule 17): market and date of the numbers, and the product feature that answers the query. */
  market?: string;
  data_at?: string;
  feature?: string;
  /** Set only when nothing passed the rule: which part this item fails. Its numbers are still real. */
  below_threshold?: string | null;
}

export interface Queue {
  week: string;
  generated_at: string;
  items: QueueItem[];
  [extra: string]: unknown;
}

/** ISO 8601 week of a date, `YYYY-Www`. */
export function isoWeek(at: Date | number = Date.now()): string {
  const src = new Date(typeof at === "number" ? at : at.getTime());
  // The week belongs to the year of its Thursday.
  const d = new Date(Date.UTC(src.getUTCFullYear(), src.getUTCMonth(), src.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const week = Math.ceil(((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** Same keyword for the duplicate check: case, Unicode form and spacing do not count; accents do. */
export const normKeyword = (k: string): string => k.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const numOrNull = (v: unknown) => v === null || isNum(v);
const text = (v: unknown) => typeof v === "string" && v.trim() !== "";
const isDate = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v));
const urlish = (v: unknown) => typeof v === "string" && (/^https?:\/\/\S+$/.test(v) || /^\/\S*$/.test(v));

/** Every problem of a queue file: schema, values, duplicates. Empty = valid. */
export function checkQueue(data: unknown): string[] {
  const errors: string[] = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) return ["the file is not a JSON object"];
  const q = data as Record<string, unknown>;
  if (typeof q.week !== "string" || !/^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(q.week))
    errors.push(`week: "${String(q.week)}" is not YYYY-Www`);
  if (!isDate(q.generated_at)) errors.push("generated_at: not an ISO date");
  if (!Array.isArray(q.items)) return [...errors, "items: not an array"];
  const ids = new Set<string>();
  const live = new Map<string, string>();
  const newKeys = new Map<string, { id: string; todo: boolean }>();
  const pages = new Map<string, string>();
  q.items.forEach((raw, i) => {
    const at = `items[${i}]`;
    if (!raw || typeof raw !== "object") {
      errors.push(`${at}: not an object`);
      return;
    }
    const it = raw as Record<string, unknown>;
    const name = `${at} (${typeof it.id === "string" ? it.id : "?"})`;
    const bad = (field: string, why: string) => errors.push(`${name} ${field}: ${why}`);
    if (!text(it.id)) bad("id", "missing");
    else if (ids.has(it.id as string)) bad("id", "duplicate id");
    else ids.add(it.id as string);
    if (!text(it.keyword)) bad("keyword", "missing");
    if (typeof it.lang !== "string" || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(it.lang))
      bad("lang", "not a language code");
    if (!INTENTS.includes(it.intent as (typeof INTENTS)[number])) bad("intent", `not one of ${INTENTS.join("|")}`);
    if (!ACTIONS.includes(it.action as (typeof ACTIONS)[number])) bad("action", "not new|refresh");
    if (it.target_url !== null && !urlish(it.target_url)) bad("target_url", "not null, a URL or a site path");
    if (it.action === "refresh" && !urlish(it.target_url))
      bad("target_url", "a refresh item names the page it refreshes");
    if (!text(it.cluster)) bad("cluster", "missing");
    for (const f of ["volume", "difficulty", "gsc_impressions", "gsc_position"])
      if (!numOrNull(it[f])) bad(f, "not a number or null");
    if (isNum(it.difficulty) && ((it.difficulty as number) < 0 || (it.difficulty as number) > 100))
      bad("difficulty", "not 0-100");
    if (!isNum(it.priority)) bad("priority", "not a number");
    if (!text(it.reason)) bad("reason", "missing");
    if (!Array.isArray(it.sources) || !it.sources.length || !it.sources.every(text))
      bad("sources", "needs at least one source");
    if (!STATUSES.includes(it.status as (typeof STATUSES)[number])) bad("status", "not todo|used|skipped");
    if (it.status === "used" && (!text(it.used_by) || !isDate(it.used_at)))
      bad("used_by/used_at", "a used item names its run and date");
    if (it.status === "todo" && (it.used_by != null || it.used_at != null))
      bad("used_by/used_at", "a todo item was not used yet");
    if (it.added_at !== undefined && !isDate(it.added_at)) bad("added_at", "not an ISO date");
    if (it.skip_reason !== undefined && !text(it.skip_reason)) bad("skip_reason", "empty");
    if (it.status === "skipped" || !text(it.keyword) || typeof it.lang !== "string") return;
    // One open item per keyword and language; a new post never repeats a keyword already used for a new post (a
    // later refresh of the page that used it is fine); one open refresh per page.
    const key = `${it.lang}|${normKeyword(it.keyword as string)}`;
    if (it.status === "todo") {
      const seen = live.get(key);
      if (seen) bad("keyword", `"${it.keyword}" (${it.lang}) is already todo item ${seen}`);
      else live.set(key, String(it.id));
    }
    if (it.action === "new") {
      const prev = newKeys.get(key);
      if (prev && (it.status === "todo" || prev.todo))
        bad("keyword", `"${it.keyword}" (${it.lang}) was already a new post (item ${prev.id})`);
      if (!prev || it.status === "used") newKeys.set(key, { id: String(it.id), todo: it.status === "todo" });
    }
    if (it.status === "todo" && it.action === "refresh" && typeof it.target_url === "string") {
      const page = it.target_url.replace(/^https?:\/\/[^/]+/, "").replace(/\/+$/, "") || "/";
      const other = pages.get(page);
      if (other) bad("target_url", `page ${page} already has open refresh item ${other}: merge them`);
      else pages.set(page, String(it.id));
    }
  });
  if (q.tools !== undefined) errors.push(...checkTools(q.tools));
  return errors;
}

/**
 * Free tool candidates (`growth.md` rule 21, skill `kit-growth` `references/plays.md`): optional `tools` list of the
 * queue file. Value = CPC x monthly volume from the paid keyword data source. A `todo` or `used` candidate must
 * pass the selection rule: CPC >= 3 and volume >= 300, or volume < 300 with CPC >= 15, or CPC 0.5-3 when its result
 * feeds the product's core action (`core: true`); CPC under 0.5 never. 3+ of the top 5 results are tools.
 */
export interface ToolCandidate {
  keyword: string;
  lang: string;
  volume: number;
  cpc: number;
  value: number;
  serp_tools: number;
  core: boolean;
  reason: string;
  sources: string[];
  status: (typeof STATUSES)[number];
  skip_reason?: string;
}

export const TOOL_RULE = { minCpc: 0.5, cpc: 3, volume: 300, rareCpc: 15, serpTools: 3 } as const;

/** Why a candidate fails the selection rule, or null when it passes. */
export function toolRuleFails(t: { volume: number; cpc: number; serp_tools: number; core?: boolean }): string | null {
  const r = TOOL_RULE;
  if (t.serp_tools < r.serpTools)
    return `only ${t.serp_tools} of the top 5 are tools (needs ${r.serpTools}): write a guide`;
  if (t.cpc < r.minCpc) return `CPC ${t.cpc} under ${r.minCpc}: traffic that does not buy`;
  if (t.volume < r.volume)
    return t.cpc >= r.rareCpc ? null : `volume ${t.volume} under ${r.volume} needs CPC ${r.rareCpc}+`;
  if (t.cpc >= r.cpc || t.core) return null;
  return `CPC ${t.cpc} under ${r.cpc} and the tool does not feed the core action`;
}

export function checkTools(raw: unknown): string[] {
  if (!Array.isArray(raw)) return ["tools: not an array"];
  const errors: string[] = [];
  const open = new Map<string, number>();
  raw.forEach((t, i) => {
    const at = `tools[${i}]`;
    if (!t || typeof t !== "object") {
      errors.push(`${at}: not an object`);
      return;
    }
    const c = t as Record<string, unknown>;
    const bad = (field: string, why: string) => errors.push(`${at} (${String(c.keyword ?? "?")}) ${field}: ${why}`);
    if (!text(c.keyword)) bad("keyword", "missing");
    if (typeof c.lang !== "string" || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(c.lang))
      bad("lang", "not a language code");
    for (const n of ["volume", "cpc", "value", "serp_tools"])
      if (!isNum(c[n]) || (c[n] as number) < 0) bad(n, "not a number from the data source");
    if (typeof c.core !== "boolean") bad("core", "not true or false");
    if (!text(c.reason)) bad("reason", "missing");
    if (!Array.isArray(c.sources) || !c.sources.length || !c.sources.every(text))
      bad("sources", "needs at least one source");
    if (!STATUSES.includes(c.status as (typeof STATUSES)[number])) bad("status", "not todo|used|skipped");
    if (c.status === "skipped" && !text(c.skip_reason)) bad("skip_reason", "a skipped candidate says why");
    if (![c.volume, c.cpc, c.value, c.serp_tools].every(isNum)) return;
    const v = c as unknown as ToolCandidate;
    if (Math.abs(v.value - v.cpc * v.volume) > Math.max(1, v.cpc * v.volume * 0.01))
      bad("value", "is not cpc x volume");
    if (v.status === "skipped") return;
    const fails = toolRuleFails(v);
    if (fails) bad("rule", `${fails}; mark it skipped`);
    if (v.status === "todo" && typeof v.keyword === "string" && typeof v.lang === "string") {
      const key = `${v.lang}|${normKeyword(v.keyword)}`;
      if (open.has(key)) bad("keyword", `already todo at tools[${open.get(key)}]`);
      else open.set(key, i);
    }
  });
  return errors;
}

/** The free tool the growth job proposes next: the highest-value `todo` candidate that passes the rule. */
export function nextTool(q: Queue): ToolCandidate | null {
  const tools = Array.isArray(q.tools) ? (q.tools as ToolCandidate[]) : [];
  return tools.filter((t) => t.status === "todo" && !toolRuleFails(t)).sort((a, b) => b.value - a.value)[0] ?? null;
}

export function readQueue(file: string): { queue?: Queue; errors: string[] } {
  if (!existsSync(file)) return { errors: [`${file} does not exist`] };
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return { errors: [`${file} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const errors = checkQueue(data);
  return errors.length ? { errors } : { queue: data as Queue, errors };
}

/** The keyword rule of a new post (`growth.md` rule 17); the difficulty cap is the product's `blog.weekly.maxDifficulty`. */
export const NEW_RULE = { volume: 10, impressions: 20, fallbackImpressions: 5, dataDays: 31 } as const;

/** Why a `new` item may not be written as a normal new post, or null when every rule the file can show holds. */
export function newItemFails(it: QueueItem, maxDifficulty: number, now = Date.now()): string | null {
  const volume = it.volume ?? 0;
  const impressions = it.gsc_impressions ?? 0;
  if (volume < NEW_RULE.volume && impressions < NEW_RULE.impressions)
    return `no evidence: volume ${it.volume} under ${NEW_RULE.volume} and ${it.gsc_impressions} search impressions under ${NEW_RULE.impressions}`;
  if (it.difficulty === null) return "difficulty unknown";
  if (it.difficulty > maxDifficulty) return `difficulty ${it.difficulty} over ${maxDifficulty}`;
  if (it.intent !== "informational" && it.intent !== "commercial") return `intent ${it.intent}`;
  if (it.target_url) return `${it.target_url} already serves it: a refresh`;
  if (!text(it.feature)) return "no `feature`: which real product feature answers the query";
  if (!freshData(it, now)) return `numbers not from the last ${NEW_RULE.dataDays} days`;
  return null;
}

const freshData = (it: QueueItem, now: number): boolean => {
  const age = now - Date.parse(it.data_at ?? "");
  return age <= NEW_RULE.dataDays * DAY && age > -2 * DAY;
};

/** An item that fails the rule is still usable when it says so and has a real number, a feature and no page of ours. */
const belowOk = (it: QueueItem, now: number) =>
  text(it.below_threshold) &&
  ((it.volume ?? 0) > 0 || (it.gsc_impressions ?? 0) >= NEW_RULE.fallbackImpressions) &&
  text(it.feature) &&
  freshData(it, now) &&
  !it.target_url;

/** Open `new` items in the order they are written: own search evidence first, then volume / (difficulty + 10). */
export function newItems(
  q: Queue,
  maxDifficulty: number,
  now = Date.now(),
): { passing: QueueItem[]; below: QueueItem[]; refused: { id: string; why: string }[] } {
  const passing: QueueItem[] = [];
  const below: QueueItem[] = [];
  const refused: { id: string; why: string }[] = [];
  for (const it of q.items) {
    if (it.status !== "todo" || it.action !== "new") continue;
    const why = newItemFails(it, maxDifficulty, now);
    if (!why) passing.push(it);
    else if (belowOk(it, now)) below.push(it);
    else refused.push({ id: it.id, why });
  }
  return { passing: passing.sort(byEvidence()), below: below.sort(byEvidence(NEW_RULE.fallbackImpressions)), refused };
}

const byEvidence =
  (impressions: number = NEW_RULE.impressions) =>
  (a: QueueItem, b: QueueItem) => {
    const own = (i: QueueItem) => ((i.gsc_impressions ?? 0) >= impressions ? 1 : 0);
    const score = (i: QueueItem) => (i.volume ?? 0) / ((i.difficulty ?? 100) + 10);
    return own(b) - own(a) || score(b) - score(a);
  };

/**
 * Order the blog job takes items in: new before refresh; new by evidence, refresh by priority. With the product's
 * difficulty cap only new items the keyword rule allows are listed, `below_threshold` ones only when none passes.
 */
export function nextItems(q: Queue, maxDifficulty?: number, now = Date.now()): QueueItem[] {
  const todo = q.items.filter((it) => it.status === "todo");
  const refresh = todo.filter((it) => it.action === "refresh").sort((a, b) => b.priority - a.priority);
  if (maxDifficulty === undefined) return [...todo.filter((it) => it.action === "new").sort(byEvidence()), ...refresh];
  const n = newItems(q, maxDifficulty, now);
  return [...(n.passing.length ? n.passing : n.below), ...refresh];
}

/** Weekly new-post accounting matches one sitemap path segment, not a branch, path or URL. */
export function usedPostSlugProblem(it: QueueItem): string | null {
  if (it.status !== "used" || it.action !== "new") return null;
  const slug = it.used_by ?? "";
  return !slug || /[\s/?#\\]/u.test(slug) || slug === "." || slug === ".."
    ? `${it.id}: used_by must be the post slug, not a branch, path or URL`
    : null;
}

/** Marks item `id` used by `by` and returns the new queue; throws when it is not a todo item. */
export function useItem(q: Queue, id: string, by: string, now = new Date()): Queue {
  const it = q.items.find((x) => x.id === id);
  if (!it) throw new Error(`no item ${id}`);
  if (it.status !== "todo") throw new Error(`item ${id} is ${it.status}, not todo`);
  return {
    ...q,
    items: q.items.map((x) => (x.id === id ? { ...x, status: "used", used_by: by, used_at: now.toISOString() } : x)),
  };
}

export interface QueueStatus {
  week: string;
  todo: number;
  todo_refresh: number;
  todo_new: number;
  stale: string[];
  used_28d: number;
  new_used_28d: number;
  skipped: number;
}

export function queueStatus(q: Queue, now = Date.now()): QueueStatus {
  const todo = q.items.filter((i) => i.status === "todo");
  const recent = (i: QueueItem) => i.status === "used" && !!i.used_at && now - Date.parse(i.used_at) <= 28 * DAY;
  const since = (i: QueueItem) => Date.parse(i.added_at ?? q.generated_at);
  return {
    week: q.week,
    todo: todo.length,
    todo_refresh: todo.filter((i) => i.action === "refresh").length,
    todo_new: todo.filter((i) => i.action === "new").length,
    stale: todo.filter((i) => now - since(i) > STALE_DAYS * DAY).map((i) => i.id),
    used_28d: q.items.filter(recent).length,
    new_used_28d: q.items.filter((i) => recent(i) && i.action === "new").length,
    skipped: q.items.filter((i) => i.status === "skipped").length,
  };
}

// ---------------------------------------------------------------- cadence

const range = (field: string, lo: number, hi: number): Set<number> | null => {
  if (field === "*") return null;
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [body = "*", stepText] = part.split("/");
    const step = stepText ? Number(stepText) : 1;
    let [a, b] = body === "*" ? [lo, hi] : body.split("-").map(Number);
    if (a === undefined || Number.isNaN(a)) continue;
    if (b === undefined || Number.isNaN(b)) b = stepText ? hi : a;
    for (let v = a; v <= b; v += step) out.add(hi === 7 && v === 7 ? 0 : v);
  }
  return out;
};

/** How many times a 5-field UTC cron expression fires in the `days` days after `from`. */
export function runsWithin(cron: string, days = 7, from = Date.now()): number {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return 0;
  const [mi, ho, dom, mon, dow] = [
    range(f[0] ?? "*", 0, 59),
    range(f[1] ?? "*", 0, 23),
    range(f[2] ?? "*", 1, 31),
    range(f[3] ?? "*", 1, 12),
    range(f[4] ?? "*", 0, 7),
  ];
  let n = 0;
  const start = Math.ceil(from / 60_000) * 60_000;
  for (let t = start; t < from + days * DAY; t += 60_000) {
    const d = new Date(t);
    if (mi && !mi.has(d.getUTCMinutes())) continue;
    if (ho && !ho.has(d.getUTCHours())) continue;
    if (mon && !mon.has(d.getUTCMonth() + 1)) continue;
    // cron: when both day fields are set, either one matching is enough
    const domOk = !dom || dom.has(d.getUTCDate());
    const dowOk = !dow || dow.has(d.getUTCDay());
    if (dom && dow ? !(domOk || dowOk) : !(domOk && dowOk)) continue;
    n++;
  }
  return n;
}

/** Items the next week needs: blog runs in 7 days plus half again as buffer. */
export const itemsNeeded = (runs: number): number => Math.ceil(runs * 1.5);

// ---------------------------------------------------------------- keyword data command

/** Host settings: the environment, else `KIT_HOST_ENV` (default /etc/kit/host.env, KEY=VALUE lines). */
export function hostSetting(name: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const own = env[name]?.trim();
  if (own) return own;
  const file = env.KIT_HOST_ENV ?? "/etc/kit/host.env";
  if (!hostFile(file)) return undefined;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m?.[1] === name && m[2]) return m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return undefined;
}

/**
 * The vendor-neutral part of paid keyword data use, sent with the host's notes: how a boxed run uses a keyword-data
 * service through the runner's relay (security.md rule 22) and the limits that hold either way. The host's notes keep
 * only its own choices (vendor endpoints, its agent tool, its cost books, cache paths).
 */
export const KEYWORD_DATA_RULES =
  "Boxed run (your prompt lists a keyword-data service with its `$KIT_SERVICE_<NAME>_URL`): call only the endpoints " +
  "the prompt lists, with no auth header and no query string. The runner adds the login, caps the run (USD in the " +
  "prompt) and books every cost: do not call the vendor's balance endpoint, a cost tool, `keywords.ts spend` or a " +
  "cache folder; a 403 = cap reached or not allowed: stop paid calls. Otherwise follow `guide`. Always: small fixed " +
  "limits (20-50 rows, one seed per suggestions call, every shortlisted keyword in one overview call), no pagination; " +
  "an empty answer is missing data (null), not zero volume; report the total cost in the summary; never print " +
  "credentials.";

export const DATA_OPS = ["ideas", "volume", "serp"] as const;
export type DataOp = (typeof DATA_OPS)[number] | "suggest";
/**
 * What the briefing says about paid keyword data: the host's data command (`KIT_KEYWORD_DATA`), else the host's
 * notes on its data tool (`KIT_KEYWORD_DATA_GUIDE`, a file: e.g. which agent tool to call and how to book its cost),
 * else none; with this week's spend and cap either way.
 */
export function dataBrief(d: DataDeps): Record<string, unknown> {
  const env = d.env ?? process.env;
  const spend = weekSpend(d);
  const budget = `${spend.usd.toFixed(3)} of ${spend.cap} USD spent this week (${spend.left.toFixed(3)} left)`;
  if (hostSetting("KIT_KEYWORD_DATA", env))
    return { source: "command: bun kit/core/autopilot/scripts/keywords.ts data ideas|volume|serp ...", budget };
  const guide = hostSetting("KIT_KEYWORD_DATA_GUIDE", env);
  if (guide && existsSync(guide))
    return {
      source: "host data tool: follow `guide`; after each paid call run `keywords.ts spend --add <usd> --op <what>`",
      budget,
      rules: KEYWORD_DATA_RULES,
      guide: readFileSync(guide, "utf8").slice(0, 3000),
    };
  return { source: "none on this host: search numbers and `keywords.ts suggest` only", budget };
}

/** Days a cached answer is reused: volumes and ideas are monthly data, result pages move faster. */
const TTL_DAYS: Record<DataOp, number> = { ideas: 30, volume: 30, serp: 7, suggest: 7 };
export const DEFAULT_CAP_USD = 1;

export interface DataRequest {
  op: DataOp;
  keywords: string[];
  lang: string;
  market?: string;
  limit?: number;
}

export interface DataDeps {
  product: string;
  /** Directory for the weekly spend tally and the answer cache. */
  stateDir?: string;
  env?: Record<string, string | undefined>;
  now?: number;
  /** Runs the data command; injected in tests. */
  exec?: (cmd: string, env: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string }>;
  fetcher?: typeof fetch;
}

export const stateDirOf = (env: Record<string, string | undefined> = process.env): string =>
  env.KIT_KEYWORD_STATE ?? join(env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "kit-keywords");

interface Tally {
  week: string;
  usd: number;
  calls: { at: string; op: string; usd: number }[];
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeJson(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data)}\n`);
}

/** This week's paid keyword data spend of a product (USD) and the cap. */
export function weekSpend(d: DataDeps): { week: string; usd: number; cap: number; left: number } {
  const env = d.env ?? process.env;
  const week = isoWeek(d.now ?? Date.now());
  const t = readJson<Tally>(join(stateDirOf(env), `${d.product}.spend.json`));
  const usd = t?.week === week ? t.usd : 0;
  const cap = Number(hostSetting("KIT_KEYWORD_DATA_CAP_USD", env) ?? DEFAULT_CAP_USD);
  const capUsd = Number.isFinite(cap) && cap >= 0 ? cap : DEFAULT_CAP_USD;
  return { week, usd, cap: capUsd, left: Math.max(0, capUsd - usd) };
}

/** Adds a paid keyword data call (USD) to this week's tally of the product (the data command, or the agent after a
 * call through the host's data tool: `keywords.ts spend --add`). */
export function addSpend(d: DataDeps, op: string, usd: number) {
  const env = d.env ?? process.env;
  const file = join(stateDirOf(env), `${d.product}.spend.json`);
  const week = isoWeek(d.now ?? Date.now());
  const t = readJson<Tally>(file);
  const cur: Tally = t?.week === week ? t : { week, usd: 0, calls: [] };
  cur.usd = Math.round((cur.usd + usd) * 1e6) / 1e6;
  cur.calls.push({ at: new Date(d.now ?? Date.now()).toISOString(), op, usd });
  writeJson(file, cur);
}

const defaultExec: NonNullable<DataDeps["exec"]> = async (cmd, env) => {
  const child = Bun.spawn(["sh", "-c", cmd], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 180_000);
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const code = await child.exited;
  clearTimeout(timer);
  return { code, stdout, stderr };
};

export type DataAnswer =
  | {
      ok: true;
      op: DataOp;
      cached: boolean;
      cost_usd: number;
      spent_week_usd: number;
      cap_usd: number;
      items: unknown[];
    }
  | { ok: false; op: DataOp; skipped: string };

/**
 * One keyword data request. `suggest` is the search engine's free autocomplete. `ideas`, `volume`, `serp` run the
 * host's keyword data command (`KIT_KEYWORD_DATA`), which calls the paid vendor behind the spend guard and books its
 * own cost (`growth.md` rule 9). Its protocol: env `KIT_KEYWORD_PRODUCT`, `KIT_KEYWORD_OP`, `KIT_KEYWORD_INPUT`
 * (JSON request plus `max_usd`, the cap left this week); it prints `{"cost_usd": n, "items": [...]}`; exit 75 =
 * refused (guard or estimate over `max_usd`). The runner keeps a weekly tally per product and refuses a call once
 * the cap (`KIT_KEYWORD_DATA_CAP_USD`, default 1 USD) is spent; answers are cached (30 days, result pages 7).
 */
export async function keywordData(req: DataRequest, d: DataDeps): Promise<DataAnswer> {
  const env = d.env ?? process.env;
  const now = d.now ?? Date.now();
  const keywords = [...new Set(req.keywords.map((k) => k.trim()).filter(Boolean))];
  if (!keywords.length) return { ok: false, op: req.op, skipped: "no keyword given" };
  const input = { ...req, keywords };
  const key = createHash("sha256")
    .update(JSON.stringify([d.product, input]))
    .digest("hex")
    .slice(0, 20);
  const cacheFile = join(stateDirOf(env), "cache", d.product, `${req.op}-${key}.json`);
  const hit = readJson<{ at: number; items: unknown[] }>(cacheFile);
  const spend = weekSpend(d);
  if (hit && now - hit.at < TTL_DAYS[req.op] * DAY)
    return {
      ok: true,
      op: req.op,
      cached: true,
      cost_usd: 0,
      spent_week_usd: spend.usd,
      cap_usd: spend.cap,
      items: hit.items,
    };
  let items: unknown[];
  let cost = 0;
  if (req.op === "suggest") {
    items = await suggest(keywords, req.lang, req.market, d.fetcher ?? fetch);
  } else {
    const cmd = hostSetting("KIT_KEYWORD_DATA", env);
    if (!cmd)
      return {
        ok: false,
        op: req.op,
        skipped: "no keyword data command on this host (KIT_KEYWORD_DATA): use the search numbers and `suggest`",
      };
    if (spend.left <= 0)
      return {
        ok: false,
        op: req.op,
        skipped: `weekly keyword data cap reached (${spend.usd.toFixed(3)} of ${spend.cap} USD this week): use the search numbers and \`suggest\``,
      };
    const r = await (d.exec ?? defaultExec)(cmd, {
      KIT_KEYWORD_PRODUCT: d.product,
      KIT_KEYWORD_OP: req.op,
      KIT_KEYWORD_INPUT: JSON.stringify({ ...input, max_usd: Math.round(spend.left * 1e4) / 1e4 }),
    });
    if (r.code === 75)
      return {
        ok: false,
        op: req.op,
        skipped: `refused by the data command: ${r.stderr.trim().split("\n").pop() ?? "spend guard"}`,
      };
    let out: { cost_usd?: unknown; items?: unknown };
    try {
      out = JSON.parse(r.stdout);
    } catch {
      out = {};
    }
    cost = Number(out.cost_usd) || 0;
    if (cost > 0) addSpend(d, req.op, cost);
    if (r.code !== 0 || !Array.isArray(out.items))
      return {
        ok: false,
        op: req.op,
        skipped: `data command failed (exit ${r.code}): ${r.stderr.trim().split("\n").pop() ?? ""}`,
      };
    items = out.items;
  }
  writeJson(cacheFile, { at: now, items });
  const after = weekSpend(d);
  return { ok: true, op: req.op, cached: false, cost_usd: cost, spent_week_usd: after.usd, cap_usd: after.cap, items };
}

/** The search engine's public autocomplete for each keyword (free, no key). */
async function suggest(
  keywords: string[],
  lang: string,
  market: string | undefined,
  fetcher: typeof fetch,
): Promise<unknown[]> {
  const out: { keyword: string; suggestions: string[] }[] = [];
  for (const k of keywords.slice(0, 30)) {
    const url = new URL("https://suggestqueries.google.com/complete/search");
    url.searchParams.set("client", "firefox");
    url.searchParams.set("hl", lang);
    if (market) url.searchParams.set("gl", market.toLowerCase());
    url.searchParams.set("q", k);
    try {
      const res = await fetcher(url, { signal: AbortSignal.timeout(10_000) });
      const body = res.ok ? ((await res.json()) as [string, string[]]) : null;
      out.push({ keyword: k, suggestions: Array.isArray(body?.[1]) ? body[1].slice(0, 10) : [] });
    } catch {
      out.push({ keyword: k, suggestions: [] });
    }
  }
  return out;
}

// ---------------------------------------------------------------- search numbers for the briefing

/** The search collector's rows (`search_row` events) of the newest 28-day window and of the window 7 days before. */
export function keywordRowsSql(now = Date.now()): string {
  const end = "json_extract(props,'$.end')";
  const newest = `(select max(${end}) from events where event = 'search_row' and ts > ${now - 14 * DAY})`;
  return `select json_extract(props,'$.kind') kind, json_extract(props,'$.key') key,
   json_extract(props,'$.clicks') clicks, json_extract(props,'$.impressions') impressions,
   json_extract(props,'$.position') position, json_extract(props,'$.lastmod') lastmod, ${end} win_end,
   json_extract(props,'$.days') days
 from events where event = 'search_row' and ts > ${now - 24 * DAY}
   and ${end} in (${newest}, (select date(max(${end}), '-7 day') from events where event = 'search_row' and ts > ${now - 14 * DAY}))
 limit 4000`;
}

export interface KeywordRow {
  kind: string;
  key: string;
  clicks: number;
  impressions: number;
  position: number;
  lastmod?: string | null;
  win_end?: string;
  days?: number;
}

const num = (v: unknown) => Number(v) || 0;
const pct = (n: number) => `${(n * 100).toFixed(n < 0.1 ? 1 : 0)}%`;

/**
 * The `keywords` job's search lines: queries at position 8-30 (refresh the page that ranks, or a new page when none
 * serves the intent), the queries the site already ranks for (cannibalisation), rising queries against the window
 * 7 days earlier, pages by impressions, low-CTR pages and sitemap pages without impressions.
 */
export function keywordSearchBrief(rows: KeywordRow[], site?: string) {
  const newestEnd = rows.reduce((m, r) => (String(r.win_end ?? "") > m ? String(r.win_end) : m), "");
  const cur = rows.filter((r) => String(r.win_end ?? "") === newestEnd);
  const prev = new Map(
    rows.filter((r) => r.kind === "query" && String(r.win_end ?? "") !== newestEnd).map((r) => [r.key, r]),
  );
  const path = (u: string) => (site && u.startsWith(site) ? u.slice(site.replace(/\/+$/, "").length) || "/" : u);
  const line = (r: KeywordRow, key: string) =>
    `${key} · ${num(r.impressions)} impr · ${num(r.clicks)} clicks · CTR ${pct(num(r.impressions) ? num(r.clicks) / num(r.impressions) : 0)} · pos ${num(r.position).toFixed(1)}`;
  const pages = cur
    .filter((r) => r.kind === "page" && num(r.impressions) > 0)
    .sort((a, b) => num(b.impressions) - num(a.impressions));
  const queries = cur.filter((r) => r.kind === "query").sort((a, b) => num(b.impressions) - num(a.impressions));
  const clicks = pages.reduce((s, r) => s + num(r.clicks), 0);
  const impressions = pages.reduce((s, r) => s + num(r.impressions), 0);
  const avg = impressions ? clicks / impressions : 0;
  const rising = queries
    .filter((r) => num(r.impressions) >= 20)
    .map((r) => ({ r, before: num(prev.get(r.key)?.impressions) }))
    .filter(({ r, before }) => num(r.impressions) >= 1.5 * before + 10)
    .sort((a, b) => num(b.r.impressions) - b.before - (num(a.r.impressions) - a.before))
    .slice(0, 15)
    .map(({ r, before }) => `${line(r, `"${r.key}"`)} · was ${before || "absent"}`);
  const unseen = cur.filter((r) => r.kind === "page" && num(r.impressions) === 0);
  const none = (a: string[], why: string) => (a.length ? a : why);
  return {
    window: `${cur[0]?.days ?? 28} days to ${newestEnd || "?"}`,
    site_ctr: `${pct(avg)} (${clicks} clicks / ${impressions} impressions on the top ${pages.length} pages)`,
    queries_pos_8_30: none(
      queries
        .filter((r) => num(r.position) >= 8 && num(r.position) <= 30 && num(r.impressions) >= 10)
        .slice(0, 30)
        .map((r) => line(r, `"${r.key}"`)),
      "none with 10+ impressions",
    ),
    queries_top_7: none(
      queries
        .filter((r) => num(r.position) < 8)
        .slice(0, 15)
        .map((r) => line(r, `"${r.key}"`)),
      "none",
    ),
    rising_queries: none(rising, prev.size ? "none" : "no window 7 days earlier to compare"),
    pages: none(
      pages.slice(0, 25).map((r) => line(r, path(r.key))),
      "none with impressions",
    ),
    low_ctr_pages: none(
      pages
        .filter((r) => num(r.impressions) >= 50 && num(r.clicks) / num(r.impressions) < avg / 2)
        .slice(0, 10)
        .map((r) => line(r, path(r.key))),
      "none",
    ),
    pages_without_impressions: none(
      [
        ...unseen.slice(0, 20).map((r) => `${path(r.key)}${r.lastmod ? ` (lastmod ${r.lastmod})` : ""}`),
        ...(unseen.length > 20 ? [`... ${unseen.length - 20} more`] : []),
      ],
      "none",
    ),
  };
}

/** The host settings file is read only when it is a regular file: a directory or an unreadable path (a test's
 * "/nonexistent" that a stray `HOME=/nonexistent` run created) means "no host settings", never a throw. */
function hostFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
