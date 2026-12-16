/**
 * Funnel by first-touch channel for the `growth` job (`kit context --job growth`): paged Watch SQL reads of the
 * window's visit and stage events, then people are grouped by the first channel they carried and counted per step.
 * Deterministic, no agent. Excluded before counting: internal, test, preview and bot traffic (`REAL_USERS_SQL`), the
 * product's own QA links (`TEST`), declared bot user agents, and link checkers that open a fresh campaign link in a
 * burst right after it is published (`LINK_CHECK_MS`). Rules: `docs/standards/tracking.md`.
 */

/** Equality filters for one named growth event. All supplied fields must match. */
interface GrowthEventFilter {
  service?: string;
  /** String-valued event properties. A scoped `source` is not used as a marketing channel. */
  properties?: Record<string, string>;
  /** String-valued properties of the resolved Watch person. Unknown persons do not match. */
  personProperties?: Record<string, string>;
}

/** Steps after the visit, in order: `[label, events]`. A person reaches a step with any of its events. */
export type Stage = [label: string, events: string[]];

export interface GrowthSettings {
  /** Production site URL; referrers from its own domain are not a channel. */
  site?: string;
  /** Events that count as a visit (default: the page view). */
  visit?: string[];
  /** Funnel steps after the visit (default: signed_up, checkout_started, purchase_completed). */
  stages?: Stage[];
  eventFilters?: Record<string, GrowthEventFilter>;
  /** Window in days (default 28). */
  days?: number;
}

export const DEFAULT_VISIT = ["$pageview"];
export const DEFAULT_STAGES: Stage[] = [
  ["signup", ["signed_up"]],
  ["checkout", ["checkout_started"]],
  ["purchase", ["purchase_completed"]],
];

/** Referrer or source text -> channel name (first match wins). */
const CHANNEL_MAP: [string, string][] = [
  ["chatgpt", "chatgpt"],
  ["openai", "chatgpt"],
  ["perplexity", "perplexity"],
  ["youtu", "youtube"],
  ["facebook", "facebook"],
  ["fb.", "facebook"],
  ["instagram", "instagram"],
  ["threads", "threads"],
  ["t.co", "x"],
  ["twitter", "x"],
  ["x.com", "x"],
  ["bsky", "bluesky"],
  ["tiktok", "tiktok"],
  ["reddit", "reddit"],
  ["google", "google"],
  ["bing", "bing"],
  ["duckduckgo", "duckduckgo"],
  ["yahoo", "yahoo"],
  ["ecosia", "ecosia"],
  ["brave", "brave"],
  ["discord", "discord"],
  ["producthunt", "producthunt"],
  ["linkedin", "linkedin"],
  ["tumblr", "tumblr"],
];
/** Values that name no channel (empty, direct) or an app update channel, not a marketing one. */
const NOISE = new Set(
  "|unknown|none|null|direct|$direct|organic|undefined|stable|beta|nightly|production|prod|dev|staging|release".split(
    "|",
  ),
);
/** Our own test traffic: QA, health probes, attribution tests, smoke and e2e runs. */
const TEST = /qa|test|health|e2e|smoke/i;
const BOT_UA =
  /bot|crawl|spider|safety|preview|facebookexternalhit|slurp|headless|lighthouse|monitor|curl|python|wget|go-http|okhttp|axios|node-fetch|scanner/i;
/** Visits of a campaign link within this long of its first visit, with nothing after, are publish-time link checkers. */
export const LINK_CHECK_MS = 180_000;

/**
 * Real users only (production, not internal, not a test build or device, not a bot). `events.non_user` is set by
 * watch for runner and internal-person events; the rest are the props SDKs and products set.
 * The bot / internal-person exclusions are uncorrelated `not in (subquery)` lists, evaluated once per query: the
 * former per-row `not exists (... events bx where bx.distinct_id = events.distinct_id ...)` re-read each id's whole
 * history with json_extract for every row and took 5-6 s (over the 10 s Watch SQL budget on bigger projects) for a
 * 14-day read that this form answers in 0.1-0.7 s with the same rows. NULL ids keep the old meaning (not excluded).
 */
const J = (key: string, table = "events") => `json_extract(${table}.props,'$."${key}"')`;
const UA = `coalesce(lower(${J("$raw_user_agent")}),'')`;
export const REAL_USERS_SQL = `(events.non_user is null
 and coalesce(${J("is_internal")},${J("internal")},0) not in (1,'true')
 and coalesce(lower(events.environment),'production') in ('production','prod')
 and ${J("$watch_dev")} is null
 and coalesce(lower(${J("distribution")}),'') not in ('debug','simulator','emulator','testflight','play_internal','development','internal','dev')
 and coalesce(${J("$device_model")},'') not in ('Simulator','iPhone Simulator')
 and coalesce(${J("$device_model")},'') not like 'sdk_gphone%'
 and coalesce(lower(${J("utm_source")}),'') not in ('qa','qa-test','test')
 and ${UA} not glob '*headless*' and ${UA} not glob '*bot*' and ${UA} not glob '*crawler*'
 and ${UA} not glob '*spider*' and ${UA} not glob '*externalhit*' and ${UA} not glob '*google-safety*'
 and coalesce(${J("is_bot_suspected")},${J("automated")},${J("is_bot")},0) not in (1,'true')
 and (events.distinct_id is null or events.distinct_id not in (select bx.distinct_id from events bx
   where bx.distinct_id is not null
   and (${J("automated", "bx")} in (1,'true') or ${J("is_bot_suspected", "bx")} in (1,'true') or ${J("bot_reasons", "bx")} is not null)))
 and (events.person_id is null or events.person_id not in (select pi.id from persons pi
   where coalesce(${J("is_internal", "pi")},${J("internal", "pi")}) in (1,'true')))
 and (events.distinct_id is null or events.distinct_id not in (select mi.distinct_id from person_distinct_ids mi
   join persons pi on pi.id=mi.person_id where mi.distinct_id is not null
   and coalesce(${J("is_internal", "pi")},${J("internal", "pi")}) in (1,'true'))))`;

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function resolveGrowth(g: GrowthSettings = {}) {
  return {
    ...(g.site ? { site: g.site } : {}),
    visit: g.visit?.length ? g.visit : DEFAULT_VISIT,
    stages: g.stages?.length ? g.stages : DEFAULT_STAGES,
    eventFilters: g.eventFilters ?? {},
    days: g.days && g.days > 0 ? Math.min(g.days, 120) : 28,
  };
}

/** One page of visit and stage events, oldest first; the Watch response supplies the row cap. */
export function funnelSql(g: GrowthSettings, now = Date.now(), after?: { ts: number; uuid: string }): string {
  const r = resolveGrowth(g);
  const since = now - r.days * 86_400_000;
  const events = [...new Set([...r.visit, ...r.stages.flatMap(([, e]) => e)])].sort();
  const P = (k: string, table = "events") => `json_extract(${table}.props,${quote(`$.${JSON.stringify(k)}`)})`;
  const filters = events.flatMap((event) => {
    const f = r.eventFilters[event];
    if (!f) return [];
    const checks = [
      ...(f.service ? [`events.service = ${quote(f.service)}`] : []),
      ...Object.entries(f.properties ?? {}).map(([k, v]) => `${P(k)} = ${quote(v)}`),
      ...Object.entries(f.personProperties ?? {}).map(([k, v]) => `${P(k, "person")} = ${quote(v)}`),
    ];
    return checks.length ? [`and (events.event <> ${quote(event)} or (${checks.join(" and ")}))`] : [];
  });
  const personJoin = events.some((event) => Object.keys(r.eventFilters[event]?.personProperties ?? {}).length)
    ? "left join persons person on person.id = coalesce(events.person_id, m.person_id)"
    : "";
  const scopedSource = events.filter((event) => r.eventFilters[event]?.properties?.source !== undefined);
  const source = scopedSource.length
    ? `case when events.event not in (${scopedSource.map(quote).join(",")}) then ${P("source")} end`
    : P("source");
  const cursor = after ? `and (events.ts, events.uuid) > (${after.ts}, ${quote(after.uuid)})` : "";
  return `select coalesce(events.person_id, m.person_id, events.distinct_id) d, events.ts ts, events.uuid uuid, events.event event,
 ${P("first_touch_channel")} ftc, ${P("first_touch_campaign")} ftcamp, ${P("utm_source")} us, ${P("utm_campaign")} uc,
 ${P("utm_content")} ucont, coalesce(${P("channel")}, ${P("acq_channel")}, ${source}) ch2,
 coalesce(${P("campaign")}, ${P("acq_campaign")}) camp2, ${P("ref")} refp, ${P("$referring_domain")} ref,
 ${P("$current_url")} url, ${P("$raw_user_agent")} ua
 from events left join person_distinct_ids m on m.distinct_id = events.distinct_id ${personJoin}
 where events.ts > ${since} and events.ts <= ${now} and ${REAL_USERS_SQL} and events.distinct_id is not null
 and events.event in (${events.map(quote).join(",")}) ${filters.join(" ")} ${cursor}
 order by events.ts, events.uuid`;
}

/** One row of `funnelSql`. */
export interface FunnelRow {
  d: string;
  ts: number;
  event: string;
  ftc?: string | null;
  ftcamp?: string | null;
  us?: string | null;
  uc?: string | null;
  ucont?: string | null;
  ch2?: string | null;
  camp2?: string | null;
  refp?: string | null;
  ref?: string | null;
  url?: string | null;
  ua?: string | null;
}

export function normChannel(v: unknown): string | null {
  const s = String(v ?? "")
    .trim()
    .toLowerCase();
  if (NOISE.has(s)) return null;
  for (const [needle, name] of CHANNEL_MAP) if (s.includes(needle)) return name;
  return s.slice(0, 30);
}

const hostOf = (url?: string) => {
  try {
    return url ? new URL(url).host.toLowerCase().replace(/^www\./, "") : "";
  } catch {
    return url?.toLowerCase().replace(/^www\./, "") ?? "";
  }
};

interface Touch {
  channel: string | null;
  campaign: string | null;
  content: string | null;
}

/**
 * Payment, checkout and sign-in hosts a visitor comes back from: never a channel (a person who bought after a direct
 * visit stays direct). Same list as `RETURN_HOSTS` of core `attribution` (not imported: the platform repo installs
 * `autopilot` without `attribution`); `core/attribution/contract.test.ts` keeps the two equal.
 */
export const RETURN_REFERRER_HOSTS: readonly string[] = [
  "checkout.stripe.com",
  "billing.stripe.com",
  "buy.stripe.com",
  "invoice.stripe.com",
  "pay.stripe.com",
  "hooks.stripe.com",
  "paddle.com",
  "paddle.io",
  "lemonsqueezy.com",
  "pay.rev.cat",
  "paypal.com",
  "pay.google.com",
  "accounts.google.com",
  "appleid.apple.com",
];
const returnHost = (ref: string) => RETURN_REFERRER_HOSTS.some((d) => ref === d || ref.endsWith(`.${d}`));

/** `/go/<channel>/<campaign>/<content>` path or utm_source / ref / click ids of a landing URL. */
export function touchFromUrl(url?: string | null): Touch {
  const none = { channel: null, campaign: null, content: null };
  if (!url) return none;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return none;
  }
  const go = /^\/go\/([^/]+)(?:\/([^/]+))?(?:\/([^/?#]+))?/.exec(u.pathname);
  if (go) return { channel: normChannel(go[1]), campaign: go[2] ?? null, content: go[3] ?? null };
  const q = (k: string) => u.searchParams.get(k);
  let ch = q("utm_source") ?? q("ref") ?? q("source");
  if (!ch && q("fbclid")) ch = "facebook";
  if (!ch && q("gclid")) ch = "google-ads";
  return { channel: normChannel(ch), campaign: q("utm_campaign"), content: q("utm_content") };
}

/** The channel one event carries: stored first touch, then UTM props, landing URL, other channel props, referrer. */
export function eventTouch(r: FunnelRow, ownHost: string): Touch {
  let channel = normChannel(r.ftc) ?? normChannel(r.us);
  let campaign = r.ftcamp ?? r.uc ?? null;
  let content = r.ucont ?? null;
  if (!channel) {
    const t = touchFromUrl(r.url);
    if (t.channel) [channel, campaign, content] = [t.channel, campaign ?? t.campaign, content ?? t.content];
  }
  if (!channel) {
    channel = normChannel(r.refp) ?? normChannel(r.ch2);
    campaign = campaign ?? r.camp2 ?? null;
  }
  if (!channel) {
    const ref = (r.ref ?? "").toLowerCase().replace(/^www\./, "");
    if (ref && ref !== "$direct" && !(ownHost && ref.includes(ownHost)) && !returnHost(ref)) {
      channel = normChannel(ref) ?? ref.slice(0, 30);
      campaign = campaign ?? "referral";
    }
  }
  return { channel, campaign, content };
}

export interface ChannelFunnel {
  window_days: number;
  /** Column order: visit, engaged (2+ visits or any later step), then the stage labels. */
  steps: string[];
  stages: Stage[];
  /** Distinct people per first-touch channel and step, best channels first. */
  channels: ({ channel: string } & Record<string, number | string>)[];
  /** Top channel/campaign pairs by visitors. */
  campaigns: ({ campaign: string } & Record<string, number | string>)[];
  people: number;
  excluded: { total: number; test_or_bot: number; link_checkers: number };
  rows: number;
  truncated: boolean;
}

/** Counts people per first-touch channel and funnel step. Port of a fleet report that was checked by hand. */
export function channelFunnel(rows: FunnelRow[], g: GrowthSettings, truncated = false): ChannelFunnel {
  const r = resolveGrowth(g);
  const own = hostOf(r.site);
  const visit = new Set(r.visit);
  const stageEv = new Set(r.stages.flatMap(([, e]) => e));
  const deepEv = new Set(r.stages.slice(1).flatMap(([, e]) => e));
  const people = new Map<string, FunnelRow[]>();
  for (const row of rows) {
    const list = people.get(row.d);
    if (list) list.push(row);
    else people.set(row.d, [row]);
  }
  const first = new Map<string, { ch: string; camp: string; content: string | null; ts: number | null }>();
  const skip = new Set<string>();
  for (const [d, rs] of people) {
    let found = false;
    for (const row of rs) {
      const t = eventTouch(row, own);
      if ((t.channel && (TEST.test(t.channel) || TEST.test(t.campaign ?? ""))) || BOT_UA.test(row.ua ?? "")) {
        skip.add(d);
        found = true;
        break;
      }
      if (t.channel) {
        first.set(d, { ch: t.channel, camp: t.campaign ?? "-", content: t.content, ts: row.ts });
        found = true;
        break;
      }
    }
    if (!found) first.set(d, { ch: "direct/unknown", camp: "-", content: null, ts: null });
  }
  const testOrBot = skip.size;
  // Link checkers: a burst on a fresh post link (channel/campaign/content) right after its first visit.
  const key = (f: { ch: string; camp: string; content: string | null }) => `${f.ch}\u0000${f.camp}\u0000${f.content}`;
  const t0 = new Map<string, number>();
  for (const [d, f] of first)
    if (f.content && f.ts && !skip.has(d)) t0.set(key(f), Math.min(f.ts, t0.get(key(f)) ?? f.ts));
  let checkers = 0;
  for (const [d, f] of first) {
    if (!f.content || !f.ts || skip.has(d)) continue;
    const start = t0.get(key(f)) ?? f.ts;
    if (f.ts - start > LINK_CHECK_MS) continue;
    const rs = people.get(d) ?? [];
    const single = rs.filter((x) => visit.has(x.event)).length <= 1 && !rs.some((x) => stageEv.has(x.event));
    const burst = Math.max(...rs.map((x) => x.ts)) - start <= LINK_CHECK_MS && !rs.some((x) => deepEv.has(x.event));
    if (single || burst) {
      skip.add(d);
      checkers++;
    }
  }
  // The same checkers' server-side hits carry channel and campaign but no post id.
  const bursts = new Map<string, number[]>();
  for (const [k, t] of t0) {
    const [ch, camp] = k.split("\u0000");
    const bk = `${ch}\u0000${camp}`;
    bursts.set(bk, [...(bursts.get(bk) ?? []), t]);
  }
  for (const [d, f] of first) {
    if (skip.has(d) || f.content || !f.ts) continue;
    const bs = bursts.get(`${f.ch}\u0000${f.camp}`);
    if (!bs) continue;
    const rs = people.get(d) ?? [];
    if (rs.some((x) => visit.has(x.event) || deepEv.has(x.event))) continue;
    const hi = Math.max(...rs.map((x) => x.ts));
    if (bs.some((b) => b <= (f.ts as number) && hi - b <= LINK_CHECK_MS)) {
      skip.add(d);
      checkers++;
    }
  }
  const steps = ["visit", "engaged", ...r.stages.map(([label]) => label)];
  const byCh = new Map<string, Record<string, number>>();
  const byCamp = new Map<string, Record<string, number>>();
  const bump = (m: Map<string, Record<string, number>>, k: string, step: string) => {
    const c = m.get(k) ?? {};
    c[step] = (c[step] ?? 0) + 1;
    m.set(k, c);
  };
  for (const [d, rs] of people) {
    if (skip.has(d)) continue;
    const f = first.get(d);
    if (!f) continue;
    const got = new Set<string>();
    const visits = rs.filter((x) => visit.has(x.event)).length;
    if (visits) got.add("visit");
    for (const [label, evs] of r.stages) if (rs.some((x) => evs.includes(x.event))) got.add(label);
    if (visits >= 2 || [...got].some((s) => s !== "visit")) got.add("engaged");
    for (const s of got) {
      bump(byCh, f.ch, s);
      if (f.camp !== "-") bump(byCamp, `${f.ch}/${f.camp}`, s);
    }
  }
  const later = steps.slice(2);
  const rank = (c: Record<string, number>) => [Math.max(0, ...later.map((s) => c[s] ?? 0)), c.visit ?? 0];
  const full = (c: Record<string, number>) => Object.fromEntries(steps.map((s) => [s, c[s] ?? 0]));
  const channels = [...byCh]
    .sort(([, a], [, b]) => {
      const [x, y] = [rank(a), rank(b)];
      return (y[0] ?? 0) - (x[0] ?? 0) || (y[1] ?? 0) - (x[1] ?? 0);
    })
    .map(([channel, c]) => ({ channel, ...full(c) }));
  const campaigns = [...byCamp]
    .sort(([, a], [, b]) => (b.visit ?? 0) - (a.visit ?? 0))
    .slice(0, 10)
    .map(([campaign, c]) => ({ campaign, ...full(c) }));
  return {
    window_days: r.days,
    steps,
    stages: r.stages,
    channels,
    campaigns,
    people: people.size - skip.size,
    excluded: { total: skip.size, test_or_bot: testOrBot, link_checkers: checkers },
    rows: rows.length,
    truncated,
  };
}

/**
 * Search totals from `metric` events (props `key`, `value`, `day`, `source`) a search collector writes, last value per
 * key and day: this window and the one before.
 */
export function searchSql(days: number, now = Date.now()): string {
  const span = days * 86_400_000;
  return `select k, case when ts > ${now - span} then 'current' else 'previous' end win, sum(v) total, count(*) days
 from (select json_extract(props,'$.key') k, json_extract(props,'$.value') v, ts,
   row_number() over (partition by json_extract(props,'$.key'), json_extract(props,'$.day') order by ts desc) rn
   from events where event = 'metric' and ts > ${now - 2 * span} and ts <= ${now}
   and json_extract(props,'$.key') in ('gsc_clicks','gsc_impressions','bing_clicks','bing_impressions'))
 where rn = 1 group by k, win`;
}

/** Newest window of the collector's `search_row` events (page and query rows of 28 days) within the last 14 days. */
export function searchRowsSql(now = Date.now()): string {
  const since = now - 14 * 86_400_000;
  const end = "json_extract(props,'$.end')";
  return `select json_extract(props,'$.kind') kind, json_extract(props,'$.key') key,
   json_extract(props,'$.clicks') clicks, json_extract(props,'$.impressions') impressions,
   json_extract(props,'$.position') position, json_extract(props,'$.lastmod') lastmod, ${end} win_end,
   json_extract(props,'$.days') days
 from events where event = 'search_row' and ts > ${since}
   and ${end} = (select max(${end}) from events where event = 'search_row' and ts > ${since})
 limit 5000`;
}

export interface SearchRowRead {
  kind: string;
  key: string;
  clicks: number;
  impressions: number;
  position: number;
  lastmod?: string | null;
  win_end?: string;
  days?: number;
}

const pct = (n: number) => `${(n * 100).toFixed(n < 0.1 ? 1 : 0)}%`;

/**
 * The `blog` job's search lines (prompt `blog.md` step 2) from one window of rows: pages losing the most clicks to a
 * CTR below half the site's, queries at position 5-20 by impressions, and sitemap pages without impressions.
 */
export function searchBrief(rows: SearchRowRead[], site?: string, limits = { ctr: 10, rank: 15, unseen: 15 }) {
  const num = (v: unknown) => Number(v) || 0;
  const path = (u: string) => (site && u.startsWith(site) ? u.slice(site.replace(/\/+$/, "").length) || "/" : u);
  const pages = rows.filter((r) => r.kind === "page" && num(r.impressions) > 0);
  const queries = rows.filter((r) => r.kind === "query");
  const clicks = pages.reduce((s, r) => s + num(r.clicks), 0);
  const impressions = pages.reduce((s, r) => s + num(r.impressions), 0);
  const avg = impressions ? clicks / impressions : 0;
  const line = (r: SearchRowRead, key: string) =>
    `${key} · ${num(r.impressions)} impr · ${num(r.clicks)} clicks · CTR ${pct(num(r.impressions) ? num(r.clicks) / num(r.impressions) : 0)} · pos ${num(r.position)}`;
  const lost = (r: SearchRowRead) => num(r.impressions) * avg - num(r.clicks);
  const ctrGap = pages
    .filter((r) => num(r.impressions) >= 50 && num(r.clicks) / num(r.impressions) < avg / 2)
    .sort((a, b) => lost(b) - lost(a))
    .slice(0, limits.ctr)
    .map((r) => line(r, path(r.key)));
  const rank = queries
    .filter((r) => num(r.position) >= 5 && num(r.position) <= 20)
    .sort((a, b) => num(b.impressions) - num(a.impressions))
    .slice(0, limits.rank)
    .map((r) => line(r, `"${r.key}"`));
  const unseen = rows.filter((r) => r.kind === "page" && num(r.impressions) === 0);
  return {
    window: `${rows[0]?.days ?? 28} days to ${rows[0]?.win_end ?? "?"}`,
    site_ctr: `${pct(avg)} (${clicks} clicks / ${impressions} impressions on the top ${pages.length} pages)`,
    low_ctr_pages: ctrGap.length ? ctrGap : "none (no page with 50+ impressions under half the site CTR)",
    rank_5_20_queries: rank.length ? rank : "none",
    pages_without_impressions: unseen.length
      ? [
          ...unseen
            .slice(0, limits.unseen)
            .map((r) => `${path(r.key)}${r.lastmod ? ` (lastmod ${r.lastmod})` : " (no lastmod)"}`),
          ...(unseen.length > limits.unseen ? [`... ${unseen.length - limits.unseen} more`] : []),
        ]
      : "none",
  };
}
