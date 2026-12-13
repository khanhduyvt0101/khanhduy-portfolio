import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GrowthResearch, KitConfig, ResearchHook } from "../../../config/src/index.ts";
import { spawnShell } from "../../../gates/src/index.ts";

/**
 * Section `research` of the `growth` job's briefing (`prompts/growth.md` step 0): the product's competitor list,
 * target queries with their search position, community sites, and the answers of the research data providers the
 * product configured (`growth.research.providers` in kit.config.ts). A provider is a command, never a vendor client
 * in the kit, and runs only after cashbook's spend guard allowed it; its cost is reported back to cashbook
 * (`growth.md` rule 9). Nothing configured: the section names the free sources and what was skipped.
 */
export const RESEARCH_KINDS = ["keywords", "communities", "competitors"] as const;
export type ResearchKind = (typeof RESEARCH_KINDS)[number];

/** Cost feature every research provider run is guarded and booked under. */
export const RESEARCH_FEATURE = "growth-research";
const HOOK_TIMEOUT_MS = 120_000;
/** Each provider's answer is cut to this many characters: the whole briefing is cut at 12 kB. */
const HOOK_CHARS = 2_500;

/** A Search Console row as the search collector writes it into watch (`search_row` events). */
export type SearchRow = { kind: string; key: string; clicks: number; impressions: number; position: number };

export interface ResearchDeps {
  root: string;
  product: string;
  config: KitConfig;
  offline: boolean;
  /** The runner's cashbook client credentials (`cashbookClientEnv`); none = no paid call. */
  creds?: { url: string; client: string; secret: string };
  /** Search Console query rows from watch (the `search_row` events the collector writes), if readable. */
  searchRows?: () => Promise<SearchRow[]>;
  now?: number;
}

/** Briefing key of each provider's answer. */
const DATA_KEY = { keywords: "keyword_data", communities: "community_data", competitors: "competitor_data" };

const FREE = {
  keywords: "free sources only: the Search Console numbers in `queries` and the `search` section",
  communities: "free sources only: the agent host's own web search, public pages, no login",
  competitors: "free sources only: the competitors' public pages (pricing, changelog, blog), no login",
};

/** One line per item, cut to `max` characters, so a provider's answer cannot crowd out the rest of the briefing. */
export function compact(value: unknown, max = HOOK_CHARS): unknown {
  const whole = JSON.stringify(value);
  if (whole === undefined || whole.length <= max) return value;
  const items = Array.isArray(value)
    ? value
    : value && typeof value === "object"
      ? Object.entries(value).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
      : [String(value)];
  const out: string[] = [];
  let used = 0;
  for (const item of items) {
    const line = (typeof item === "string" ? item : JSON.stringify(item)).slice(0, 300);
    if (used + line.length > max) break;
    out.push(line);
    used += line.length;
  }
  if (out.length < items.length) out.push(`... ${items.length - out.length} more (cut at ${max} characters)`);
  return out;
}

function cached(root: string, kind: ResearchKind, key: string, day: string): unknown {
  try {
    const c = JSON.parse(readFileSync(join(root, ".kit", "cache", "research", `${kind}.json`), "utf8"));
    return c.day === day && c.key === key ? c.data : undefined;
  } catch {
    return undefined;
  }
}

function remember(root: string, kind: ResearchKind, key: string, day: string, data: unknown) {
  try {
    const dir = join(root, ".kit", "cache", "research");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${kind}.json`), JSON.stringify({ day, key, data }));
  } catch {
    // a read-only checkout only loses the same-day reuse
  }
}

/**
 * Runs one configured provider: spend guard first (deny, degrade or no guard = skipped, the free sources stay), then
 * the command, then its cost reported to cashbook. A second call on the same day with the same input (the agent's
 * re-read of a cut briefing) reuses the answer from `.kit/cache/research/` and pays nothing.
 */
export async function runHook(
  kind: ResearchKind,
  hook: ResearchHook,
  input: Record<string, unknown>,
  d: ResearchDeps,
): Promise<unknown> {
  const tag = `${kind} provider (vendor ${hook.vendor})`;
  if (!hook.run || !hook.vendor || !(Number(hook.usd) >= 0))
    return `skipped: ${tag} needs run, vendor and usd (growth.research.providers.${kind})`;
  if (d.offline) return `skipped: ${tag}: offline`;
  const day = new Date(d.now ?? Date.now()).toISOString().slice(0, 10);
  const key = createHash("sha256")
    .update(JSON.stringify([hook, input]))
    .digest("hex")
    .slice(0, 16);
  const hit = cached(d.root, kind, key, day);
  if (hit !== undefined) return { source: `${hook.vendor} (today's answer, not paid again)`, data: hit };
  if (!d.creds)
    return `skipped: ${tag}: paid calls run only through cashbook's spend guard and CASHBOOK_URL/CASHBOOK_CLIENT/CASHBOOK_SECRET are not set (growth.md rule 9); ${FREE[kind]}`;
  const sdk = "../../../cashbook/src/spend-guard.ts";
  const mod = (await import(sdk).catch(() => null)) as typeof import("../../../cashbook/src/spend-guard.ts") | null;
  if (!mod) return `skipped: ${tag}: kit/core/cashbook is not installed, so no spend guard; ${FREE[kind]}`;
  const guard = mod.createSpendGuard({ ...d.creds, project: d.product, env: "prod", failOpen: false });
  const call = { vendor: hook.vendor, feature: RESEARCH_FEATURE, usd: Number(hook.usd) };
  try {
    const decision = await guard.checkRemote(call, 5_000);
    if (decision.decision !== "allow") {
      guard.report({ ...call, usd: 0, outcome: "denied" });
      return `skipped: ${tag}: spend guard said ${decision.decision} (${decision.reason || decision.status}); ${FREE[kind]}`;
    }
    const child = spawnShell(hook.run, {
      cwd: d.root,
      env: { ...process.env, KIT_RESEARCH_KIND: kind, KIT_RESEARCH_INPUT: JSON.stringify(input) },
      timeout: HOOK_TIMEOUT_MS,
    });
    const output = await new Response(child.stdout).text();
    const code = await child.exited;
    if (code !== 0) {
      guard.report({ ...call, outcome: "failed" }); // a failed paid call usually still costs: count the estimate
      return `failed: ${tag}: "${hook.run}" exited with ${code}; ${FREE[kind]}`;
    }
    guard.report({ ...call, outcome: "ok" });
    let data: unknown;
    try {
      data = JSON.parse(output);
    } catch {
      return `failed: ${tag}: "${hook.run}" did not print JSON; ${FREE[kind]}`;
    }
    const kept = compact(data);
    remember(d.root, kind, key, day, kept);
    return { source: hook.vendor, data: kept };
  } finally {
    await guard.close(3_000);
  }
}

const list = (v: unknown, cap: number) =>
  (Array.isArray(v) ? v : [])
    .map((x) => String(x).trim())
    .filter(Boolean)
    .slice(0, cap);

/** The `research` briefing section. Never throws for a missing provider: it says what it skipped instead. */
export async function researchBrief(d: ResearchDeps): Promise<Record<string, unknown>> {
  const r: GrowthResearch = d.config.growth?.research ?? {};
  const competitors = list(r.competitors, 8);
  const queries = list(r.queries, 20);
  const communities = list(r.communities, 10);
  const threads = Math.min(Math.max(Math.round(Number(r.threads) || 5), 1), 10);
  const out: Record<string, unknown> = {
    competitors: competitors.length
      ? competitors
      : "none set (growth.research.competitors): keep the list in docs/market.md; find up to 3 by web search if you have one",
    communities: communities.length ? communities : "none set (growth.research.communities): search the public web",
    threads,
  };
  // Target queries with this window's Search Console numbers (free; the collector writes them into watch).
  let rows: SearchRow[] = [];
  let rowsNote = "no watch read access";
  if (d.searchRows)
    try {
      rows = await d.searchRows();
      rowsNote = "none collected";
    } catch (e) {
      rowsNote = e instanceof Error ? e.message : String(e);
    }
  const byQuery = new Map(rows.filter((x) => x.kind === "query").map((x) => [x.key.toLowerCase(), x]));
  out.queries = queries.length
    ? queries.map((q) => {
        const row = byQuery.get(q.toLowerCase());
        return row
          ? `"${q}": pos ${Number(row.position)} · ${Number(row.impressions)} impr · ${Number(row.clicks)} clicks`
          : `"${q}": not in the Search Console rows${rows.length ? "" : ` (${rowsNote})`}`;
      })
    : "none set (growth.research.queries): track the top queries of the `search` section";
  const input = { product: d.product, site: d.config.growth?.site, competitors, queries, communities, threads };
  const providers = r.providers ?? {};
  const skipped: string[] = [];
  for (const kind of RESEARCH_KINDS) {
    const hook = providers[kind];
    if (!hook) {
      skipped.push(`${kind}: no provider configured (${FREE[kind]})`);
      continue;
    }
    out[DATA_KEY[kind]] = await runHook(kind, hook, input, d);
  }
  if (skipped.length) out.skipped = skipped;
  return out;
}
