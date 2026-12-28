import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { KitConfig, ServiceRef } from "../../../config/src/index.ts";
import { spawnShell } from "../../../gates/src/index.ts";
import { str } from "../args.ts";
import { loadConfig } from "../config.ts";
import type { Ctx } from "../ctx.ts";
import { git } from "../git.ts";
import { drift, findRoot, loadManifest, type Manifest, pendingOf } from "../manifest.ts";
import { KitError, ok, type Result } from "../result.ts";
import { type FeedbackRow, FULL_KINDS, fullReports } from "./context-feedback.ts";
import { researchBrief, type SearchRow } from "./context-research.ts";

/**
 * `kit context --job <name>`: a briefing built by providers. Each provider returns data or says why it has none;
 * a missing service never fails the command. Add providers in kit.config.ts (`context.providers`: a command that
 * prints JSON) or to PROVIDERS below.
 */
export interface ProviderEnv {
  root: string;
  /** Job id as written in kit.config.ts. */
  job: string;
  /** Job kind (bugfix, release, ...); equals the id for jobs listed by kind. */
  kind: string;
  manifest: Manifest;
  config: KitConfig;
  offline: boolean;
}

export interface Provider {
  id: string;
  /** Limit to these jobs; omit for all. */
  jobs?: string[];
  /**
   * Where its data comes from, as an input channel of the autopilot's trust table (`security.md` rule 14): `repo`,
   * `ci` and `operator` are trusted; anything else (and no channel) is outsiders' text (`feedback`, `watch-errors`,
   * `web`, ...), which the runner gives a run of operator/internal trust as counts only.
   */
  channel?: string;
  run(env: ProviderEnv): Promise<unknown>;
}

/** Thrown by a provider that has nothing to offer (not configured, offline). Reported, never fatal. */
export class Unavailable extends Error {}

export interface ProviderResult {
  available: boolean;
  /** the provider's input channel (`Provider.channel`); none = outsiders' text */
  channel?: string;
  reason?: string;
  data?: unknown;
}

const FETCH_TIMEOUT_MS = 10_000;

/** First non-empty environment variable of `names` (runner env files differ in which token names they carry). */
export function firstEnv(names: (string | undefined)[]): { name: string; value: string } | undefined {
  for (const name of names) {
    const value = name ? process.env[name]?.trim() : undefined;
    if (name && value) return { name, value };
  }
  return undefined;
}

/** Watch tokens a runner may carry, read token first; a project write token reads its own project too. */
export const WATCH_TOKEN_ENVS = ["WATCH_READ_TOKEN", "WATCH_TOKEN", "WATCH_WRITE_TOKEN"];

/**
 * Reads a briefing from a company service: GET <url>/api/kit/context?kind=<kind>&project=<id>&job=<job> with a
 * bearer token taken from the environment variable named in the config (watch: else the first of WATCH_TOKEN_ENVS).
 * watch serves this path since note 0.1.0-083 (`services/watch/server/src/api.ts` `kitContext`). Without
 * `services.watch` the runner's `WATCH_URL` is used. Cashbook without a read token: see `cashbookGuardState`.
 */
function serviceProvider(kind: "watch" | "cashbook"): Provider {
  return {
    id: kind,
    // watch: titles and culprits of issues anyone with the public ingest key can write; cashbook: our own budgets
    channel: kind === "watch" ? "watch-errors" : "ci",
    async run(env) {
      const { config, manifest, job, kind: jobKind, offline } = env;
      const configured: ServiceRef | undefined = config.services?.[kind];
      const envUrl = kind === "watch" ? process.env.WATCH_URL?.trim() : undefined;
      const service: ServiceRef | undefined = configured?.url
        ? configured
        : envUrl
          ? { url: envUrl, ...(process.env.WATCH_PROJECT ? { project: process.env.WATCH_PROJECT } : {}) }
          : undefined;
      // A product's cashbook client credentials (spend guard, CASHBOOK_URL/CLIENT/SECRET) read its own guard state.
      const cashbookToken = kind === "cashbook" && configured?.tokenEnv ? process.env[configured.tokenEnv]?.trim() : "";
      if (kind === "cashbook" && !cashbookToken && cashbookClientEnv()) return cashbookGuardState(env);
      if (!service?.url) throw new Unavailable(`services.${kind} is not configured in kit.config.ts`);
      if (offline) throw new Unavailable("offline");
      // watch: the configured tokenEnv, else any watch token the runner env carries (WATCH_READ_TOKEN in one
      // product's env, WATCH_TOKEN in another: a configured name that is missing fell back to nothing -> 401).
      const found = kind === "watch" ? firstEnv([service.tokenEnv, ...WATCH_TOKEN_ENVS]) : firstEnv([service.tokenEnv]);
      const token = found?.value;
      if (service.tokenEnv && !token)
        throw new Unavailable(
          `environment variable ${service.tokenEnv} is not set${kind === "watch" ? ` (nor ${WATCH_TOKEN_ENVS.join(", ")})` : ""}`,
        );
      const url = new URL("/api/kit/context", service.url);
      url.searchParams.set("kind", kind);
      url.searchParams.set("project", service.project ?? manifest.product.id);
      url.searchParams.set("job", jobKind);
      url.searchParams.set("jobId", job);
      const response = await fetch(url, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new Unavailable(`${kind} answered HTTP ${response.status}`);
      return await response.json();
    },
  };
}

/** The runner's cashbook client credentials (the spend-guard ones every product's server already has). */
export function cashbookClientEnv(): { url: string; client: string; secret: string } | undefined {
  const url = firstEnv(["CASHBOOK_URL", "SPEND_URL"])?.value;
  const client = firstEnv(["CASHBOOK_CLIENT", "SPEND_CLIENT"])?.value;
  const secret = firstEnv(["CASHBOOK_SECRET", "SPEND_SECRET"])?.value;
  return url && client && secret ? { url, client, secret } : undefined;
}

/**
 * Cashbook briefing with the product's own client credentials: the signed POST /v1/guard/state the spend guard uses
 * (budgets, rules with their spent, kill switches of this product; the server refuses other projects). Needs no
 * cashbook read token, which runners do not have (`/api/kit/context` answered 401).
 */
export async function cashbookGuardState({ config, manifest, offline }: ProviderEnv): Promise<unknown> {
  const creds = cashbookClientEnv();
  if (!creds) throw new Unavailable("CASHBOOK_URL/CASHBOOK_CLIENT/CASHBOOK_SECRET are not set");
  if (offline) throw new Unavailable("offline");
  const project = config.services?.cashbook?.project ?? manifest.product.id;
  const raw = JSON.stringify({ project, env: "production" });
  const enc = new TextEncoder();
  const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomUUID();
  const digest = hex(await crypto.subtle.digest("SHA-256", enc.encode(raw)));
  const key = await crypto.subtle.importKey("raw", enc.encode(creds.secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${creds.client}.${ts}.${nonce}.${digest}`)));
  const response = await fetch(new URL("/v1/guard/state", creds.url), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-spend-client": creds.client,
      "x-spend-timestamp": ts,
      "x-spend-nonce": nonce,
      "x-spend-signature": sig,
    },
    body: raw,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Unavailable(`cashbook /v1/guard/state answered HTTP ${response.status}`);
  return { source: "guard-state", ...((await response.json()) as Record<string, unknown>) };
}

/** Feedback through the host's `feedbackctl` (it reads its admin token from the host's secret store itself). */
async function feedbackctlList(app: string): Promise<{ reports?: unknown[]; next_cursor?: string | null }> {
  const child = Bun.spawn(
    [
      feedbackctlPath() ?? "feedbackctl",
      "--env",
      "prod",
      "list",
      "--app",
      app,
      "--status",
      "open",
      "--limit",
      "50",
      "--json",
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const timer = setTimeout(() => child.kill(), 30_000);
  const out = await new Response(child.stdout).text();
  const code = await child.exited;
  clearTimeout(timer);
  if (code !== 0) throw new Unavailable(`feedbackctl exited with ${code}`);
  return JSON.parse(out) as { reports?: unknown[]; next_cursor?: string | null };
}

/** Path of `feedbackctl` on PATH (the Feedback service's admin CLI, installed on fleet hosts). */
export function feedbackctlPath(): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(":"))
    if (dir && existsSync(join(dir, "feedbackctl"))) return join(dir, "feedbackctl");
  return undefined;
}

/**
 * What a full-text section needs from the feedback module next to this one (screen, triage rules, admin client) and
 * from Watch; null when the module is not installed (then the section is counts only: no text goes out unscreened).
 */
async function feedbackModule(env: ProviderEnv, app: string, api?: { url: string; token: string }) {
  const dir = "../../../feedback/src/report";
  if (!existsSync(join(import.meta.dir, dir, "screen.ts"))) return null;
  const { screenText } = (await import(`${dir}/screen.ts`)) as typeof import("../../../feedback/src/report/screen.ts");
  const triage = (await import(`${dir}/triage.ts`)) as typeof import("../../../feedback/src/report/triage.ts");
  const admin = api
    ? triage.apiAdmin(api.url, api.token, fetch, "kit-context")
    : triage.cliAdmin(feedbackctlPath() ?? "feedbackctl", "kit-context");
  let sql: ((q: string) => Promise<Record<string, unknown>[]>) | null = null;
  try {
    const access = watchAccess(env);
    // the whole briefing has 120 s: a slow Watch costs the timeline, never the reports
    sql = async (q) => (await watchSql(access, q, 15_000)).rows;
  } catch {}
  return {
    show: (id: string) => admin.show(id) as Promise<FeedbackRow>,
    screen: (text: string) => screenText(text, process.env, app),
    classify: (r: FeedbackRow) => triage.classifyReport(r),
    sql,
  };
}

/**
 * Open user reports from the Feedback service's admin API (the API `feedbackctl list` uses): GET
 * <url>/admin/v1/feedback?app=<id>&status=open&limit=50 with the bearer token named by `tokenEnv` (default
 * `FEEDBACKCTL_TOKEN`). The service has no `/api/kit/context`. Message previews are user text: a briefing, not a log.
 * A `bugfix` or `feature` job gets the reports it owns in full instead (`context-feedback.ts`).
 */
export const feedbackProvider: Provider = {
  id: "feedback",
  channel: "feedback",
  async run(env) {
    const { config, manifest, offline, kind } = env;
    const configured: ServiceRef | undefined = config.services?.feedback;
    const envUrl = process.env.FEEDBACKCTL_URL?.trim();
    const service: ServiceRef | undefined = configured?.url ? configured : envUrl ? { url: envUrl } : undefined;
    const tokenEnv = service?.tokenEnv ?? "FEEDBACKCTL_TOKEN";
    const token = process.env[tokenEnv]?.trim();
    const app = service?.project ?? manifest.product.id;
    // Neither a configured service with its token nor FEEDBACKCTL_URL/TOKEN in the runner env (no runner has the
    // admin token): the host's feedbackctl reads it from the secret store itself and the token never enters here.
    const viaCli = (!service?.url || !token) && feedbackctlPath() !== undefined;
    if (!service?.url && !viaCli) throw new Unavailable("services.feedback is not configured in kit.config.ts");
    if (offline) throw new Unavailable("offline");
    if (!token && !viaCli) throw new Unavailable(`environment variable ${tokenEnv} is not set`);
    let fetched: { reports?: unknown[]; next_cursor?: string | null };
    if (viaCli) fetched = await feedbackctlList(app);
    else {
      const url = new URL("/admin/v1/feedback", service?.url);
      url.searchParams.set("app", app);
      url.searchParams.set("status", "open");
      url.searchParams.set("limit", "50");
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${token}`, "x-actor": "kit-context" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new Unavailable(`feedback answered HTTP ${response.status}`);
      fetched = (await response.json()) as typeof fetched;
    }
    type Summary = {
      id: string;
      kind: string;
      platform: string;
      status: string;
      internal: boolean;
      app_version: string;
      bug_id: string | null;
      message_preview: string;
      created_at: number;
      deleted?: boolean;
    };
    const body = fetched as { reports?: Summary[]; next_cursor?: string | null };
    const reports = (body.reports ?? []).filter((r) => !r.deleted);
    const byStatus: Record<string, number> = {};
    for (const r of reports) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    const counts = { open: reports.length, more: Boolean(body.next_cursor), byStatus };
    if (FULL_KINDS.includes(kind)) {
      const full = await feedbackModule(env, app, viaCli ? undefined : { url: service?.url ?? "", token: token ?? "" });
      if (!full)
        return { ...counts, reports: [], withheld: "the feedback module (guard screen) is not installed: counts only" };
      return { ...counts, ...(await fullReports(reports as FeedbackRow[], kind, full)) };
    }
    return {
      ...counts,
      reports: reports.slice(0, 20).map((r) => ({
        id: r.id,
        kind: r.kind,
        platform: r.platform,
        status: r.status,
        internal: r.internal,
        version: r.app_version,
        bug: r.bug_id,
        created: new Date(r.created_at).toISOString(),
        preview: r.message_preview.slice(0, 200),
      })),
      read: "feedbackctl show <id> (FEEDBACKCTL_URL/FEEDBACKCTL_TOKEN)",
    };
  },
};

const kitProvider: Provider = {
  id: "kit",
  channel: "repo",
  async run({ root, manifest }) {
    const modules = Object.values(drift(root, manifest));
    const pending = pendingOf(root, manifest);
    return {
      version: manifest.kit.version,
      platforms: Object.keys(manifest.platforms).sort(),
      customized: modules.reduce((sum, m) => sum + m.customized.length, 0),
      deleted: modules.reduce((sum, m) => sum + m.deleted.length, 0),
      pendingChanges: pending?.changes.map((c) => c.id) ?? [],
      map: existsSync(join(root, ".kit", "map.md")) ? ".kit/map.md" : null,
    };
  },
};

const repoProvider: Provider = {
  id: "repo",
  channel: "repo",
  async run({ root }) {
    const head = git(["rev-parse", "--short", "HEAD"], root);
    if (!head.ok) throw new Unavailable("not a git repository or no commits yet");
    const deploy = git(["describe", "--tags", "--abbrev=0", "--match", "deploy-*"], root);
    return {
      branch: git(["rev-parse", "--abbrev-ref", "HEAD"], root).out,
      head: head.out,
      dirtyFiles: git(["status", "--porcelain"], root).out.split("\n").filter(Boolean).length,
      lastDeploy: deploy.ok ? deploy.out : null,
    };
  },
};

/**
 * The newest commit subjects: words an agent fed by outsiders' text may have written (squash titles of its PRs), so
 * not `repo` text: a run of operator/internal trust gets their count only (`security.md` rule 14).
 */
const commitsProvider: Provider = {
  id: "commits",
  channel: "commit-log",
  async run({ root }) {
    const log = git(["log", "-5", "--format=%h %s"], root);
    if (!log.ok) throw new Unavailable("not a git repository or no commits yet");
    return { recentCommits: log.out.split("\n").filter(Boolean) };
  },
};

/** watch URL, project and read token as the watch provider resolves them; throws `Unavailable` when missing. */
export function watchAccess({ config, manifest, offline }: ProviderEnv): {
  url: string;
  project: string;
  token: string;
} {
  const configured = config.services?.watch;
  const url = configured?.url ?? process.env.WATCH_URL?.trim();
  if (!url) throw new Unavailable("services.watch is not configured in kit.config.ts");
  if (offline) throw new Unavailable("offline");
  const token = firstEnv([configured?.tokenEnv, ...WATCH_TOKEN_ENVS])?.value;
  if (!token) throw new Unavailable(`no watch read token (${WATCH_TOKEN_ENVS.join(", ")})`);
  const project = configured?.project ?? process.env.WATCH_PROJECT ?? manifest.product.id;
  return { url, project, token };
}

/** POST <watch>/v1/sql (read scope): rows as objects. */
export async function watchSql(
  access: { url: string; project: string; token: string },
  query: string,
  timeoutMs = 60_000,
): Promise<{ rows: Record<string, unknown>[]; truncated: boolean }> {
  const response = await fetch(new URL("/v1/sql", access.url), {
    method: "POST",
    headers: { authorization: `Bearer ${access.token}`, "content-type": "application/json" },
    body: JSON.stringify({ project: access.project, query }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Unavailable(`watch /v1/sql answered HTTP ${response.status}`);
  const body = (await response.json()) as { columns?: string[]; rows?: unknown[][]; truncated?: boolean };
  const columns = body.columns ?? [];
  return {
    rows: (body.rows ?? []).map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i]]))),
    truncated: Boolean(body.truncated),
  };
}

/**
 * `growth` job: distinct real people per first-touch channel and funnel step (`autopilot/src/growth.ts`, settings
 * `growth` in kit.config.ts), and search clicks/impressions from the collector's `metric` events, this window and the
 * one before. Spend comes from the cashbook provider.
 */
export const growthProvider: Provider = {
  id: "growth",
  channel: "watch-events",
  jobs: ["growth", "keywords"],
  async run(env) {
    const access = watchAccess(env);
    // Loaded here: the counting rules belong to the autopilot module, which a CLI-only checkout may not have.
    const growth = "../../../autopilot/src/growth.ts";
    const reader = "../../../autopilot/src/growth-funnel-read.ts";
    const [{ channelFunnel, resolveGrowth, searchSql }, { readFunnelRows }] = await Promise.all([
      import(growth) as Promise<typeof import("../../../autopilot/src/growth.ts")>,
      import(reader) as Promise<typeof import("../../../autopilot/src/growth-funnel-read.ts")>,
    ]).catch(() => {
      throw new Unavailable("kit/core/autopilot is not installed");
    });
    const domain = env.manifest.product.domain;
    const settings = { ...(domain ? { site: `https://${domain}` } : {}), ...env.config.growth };
    const days = resolveGrowth(settings).days;
    const now = Date.now();
    const [funnel, search] = await Promise.all([
      readFunnelRows(settings, now, (query) => watchSql(access, query)),
      watchSql(access, searchSql(days, now)).catch((e: Error) => ({ rows: [], truncated: false, error: e.message })),
    ]);
    const totals: Record<string, Record<string, number>> = {};
    for (const row of search.rows) {
      const k = String(row.k);
      totals[k] = { ...totals[k], [String(row.win)]: Number(row.total) };
    }
    const f = channelFunnel(funnel, settings);
    // One line per row keeps the briefing small (it is cut at 12 kB): "<name>: <step> <n> · ...".
    const line = (name: string, c: Record<string, unknown>) =>
      `${name}: ${f.steps.map((s) => `${s} ${c[s] ?? 0}`).join(" · ")}`;
    return {
      funnel: {
        window_days: f.window_days,
        stages: f.stages.map(([label, events]) => `${label} = ${events.join("|")}`),
        people: f.people,
        excluded: f.excluded,
        totals: Object.fromEntries(f.steps.map((s) => [s, f.channels.reduce((n, c) => n + Number(c[s]), 0)])),
        channels: f.channels.slice(0, 20).map((c) => line(c.channel, c)),
        campaigns: f.campaigns.slice(0, 8).map((c) => line(c.campaign, c)),
      },
      search: Object.keys(totals).length
        ? { window_days: days, totals }
        : "no search metrics in watch: the host runs no `bun kit/core/autopilot/scripts/search.ts collect` timer (tracking.md rule 12)",
      read: "docs/growth.md (the previous table), docs/growth-decisions.md (the decision log)",
    };
  },
};

/** `growth` job: due usage rechecks of the feature list, read here because its session has no Watch (`rechecks.ts`). */
export const rechecksProvider: Provider = {
  id: "rechecks",
  channel: "watch-events",
  jobs: ["growth"],
  async run(env) {
    const mod = "../../../autopilot/src/rechecks.ts";
    const { FEATURE_LIST, recheckBrief } = (await import(mod).catch(() => {
      throw new Unavailable("kit/core/autopilot is not installed");
    })) as typeof import("../../../autopilot/src/rechecks.ts");
    const file = join(env.root, FEATURE_LIST);
    if (!existsSync(file)) return { due: [] };
    const access = watchAccess(env);
    return recheckBrief(readFileSync(file, "utf8"), (sql) => watchSql(access, sql));
  },
};

/**
 * `blog` job: the newest 28-day window of the search collector's page and query rows (`search_row` events), cut to
 * what the prompt picks from: low-CTR pages, queries at rank 5-20, sitemap pages without impressions.
 */
export const searchProvider: Provider = {
  id: "search",
  channel: "watch-events",
  jobs: ["blog", "growth"],
  async run(env) {
    const access = watchAccess(env);
    const growth = "../../../autopilot/src/growth.ts";
    const { searchBrief, searchRowsSql } = (await import(growth).catch(() => {
      throw new Unavailable("kit/core/autopilot is not installed");
    })) as typeof import("../../../autopilot/src/growth.ts");
    const { rows } = await watchSql(access, searchRowsSql());
    if (!rows.length)
      throw new Unavailable(
        "no search rows in watch (no `search.ts collect` run in 14 days): do the queue task (prompt blog.md step 1)",
      );
    const domain = env.manifest.product.domain;
    const site = env.config.growth?.site ?? (domain ? `https://${domain}` : undefined);
    const read = rows as unknown as import("../../../autopilot/src/growth.ts").SearchRowRead[];
    // growth: a shorter list (page ideas for the blog job), so the briefing keeps room for the research section
    return env.kind === "growth" || env.job === "growth"
      ? searchBrief(read, site, { ctr: 5, rank: 8, unseen: 5 })
      : searchBrief(read, site);
  },
};

/**
 * `growth` job: competitors, target queries with their Search Console position, community sites and the answers of
 * the research providers the product configured, each behind cashbook's spend guard (`context-research.ts`).
 */
export const researchProvider: Provider = {
  id: "research",
  channel: "web",
  jobs: ["growth"],
  async run(env) {
    const creds = cashbookClientEnv();
    return researchBrief({
      root: env.root,
      product: env.config.services?.cashbook?.project ?? env.manifest.product.id,
      config: env.config,
      offline: env.offline,
      ...(creds ? { creds } : {}),
      searchRows: async () => {
        const access = watchAccess(env);
        const growth = "../../../autopilot/src/growth.ts";
        const { searchRowsSql } = (await import(growth)) as typeof import("../../../autopilot/src/growth.ts");
        const { rows } = await watchSql(access, searchRowsSql());
        return rows as unknown as SearchRow[];
      },
    });
  },
};

/**
 * `growth` job: what the product's posting job did with each play (status file `KIT_PLAYS_STATUS`, `{product}`
 * replaced; `autopilot/src/plays.ts`), so the review copies each status into its line and never queues it again.
 */
export const playsProvider: Provider = {
  id: "plays",
  channel: "web",
  jobs: ["growth"],
  async run(env) {
    const mod = "../../../autopilot/src/plays.ts";
    const { playsStatusBrief } = (await import(mod).catch(() => {
      throw new Unavailable("kit/core/autopilot is not installed");
    })) as typeof import("../../../autopilot/src/plays.ts");
    try {
      return playsStatusBrief(env.manifest.product.id);
    } catch (e) {
      throw new Unavailable(e instanceof Error ? e.message : String(e));
    }
  },
};

/**
 * `keywords` job: the queue file's state, how many items the next 7 days of the blog need, the product's languages,
 * seeds and competitors, the keyword data command's weekly budget, and search lines for keyword choice
 * (`autopilot/src/keywords.ts`, prompt `keywords.md`).
 */
export const keywordsProvider: Provider = {
  id: "keywords",
  channel: "watch-events",
  jobs: ["keywords"],
  async run(env) {
    const mod = "../../../autopilot/src/keywords.ts";
    const k = (await import(mod).catch(() => {
      throw new Unavailable("kit/core/autopilot is not installed");
    })) as typeof import("../../../autopilot/src/keywords.ts");
    const { toCron } = (await import(
      "../../../autopilot/src/config.ts"
    )) as typeof import("../../../autopilot/src/config.ts");
    const s = env.config.keywords ?? {};
    const file = s.file ?? k.QUEUE_FILE;
    const { queue, errors } = k.readQueue(join(env.root, file));
    const blogJobs = (env.config.autopilot?.jobs ?? []).filter(
      (j): j is Exclude<typeof j, string> => typeof j !== "string" && j.kind === "blog" && !!j.schedule,
    );
    const runs = blogJobs.map((j) => {
      let n = 0;
      try {
        n = k.runsWithin(toCron(j.schedule as string), 7);
      } catch {}
      return { id: j.id, schedule: j.schedule, runs_next_7_days: n };
    });
    const perWeek = s.perWeek ?? runs.reduce((sum, r) => sum + r.runs_next_7_days, 0);
    const need = k.itemsNeeded(perWeek);
    const status = queue ? k.queueStatus(queue) : undefined;
    const fresh = status ? status.todo - status.stale.length : 0;
    // `blog.weekly`: two new items that pass the keyword rule always wait, plus refreshes for the next two weeks
    const weekly = env.config.autopilot?.blog?.weekly;
    const open = weekly && queue ? k.newItems(queue, weekly.maxDifficulty) : null;
    const rule = weekly && {
      max_difficulty: weekly.maxDifficulty,
      min_volume: k.NEW_RULE.volume,
      or_min_gsc_impressions: k.NEW_RULE.impressions,
      new_passing: open?.passing.map((i) => i.id) ?? [],
      new_refused: open?.refused ?? [],
      add_new: Math.max(0, 2 - (open?.passing.length ?? 0)),
      add_refresh: Math.max(0, 2 * (weekly.refresh ?? 0) - (status?.todo_refresh ?? 0)),
    };
    const data = k.dataBrief({ product: env.manifest.product.id });
    let search: unknown = "no watch read access";
    try {
      const access = watchAccess(env);
      const { rows } = await watchSql(access, k.keywordRowsSql());
      const domain = env.manifest.product.domain;
      const site = env.config.growth?.site ?? (domain ? `https://${domain}` : undefined);
      search = rows.length
        ? k.keywordSearchBrief(rows as unknown as import("../../../autopilot/src/keywords.ts").KeywordRow[], site)
        : "no search rows in watch (no search collect run in 14 days)";
    } catch (e) {
      search = e instanceof Error ? e.message : String(e);
    }
    return {
      file,
      queue: queue
        ? { ...status, stale: status?.stale.slice(0, 20) }
        : errors.length && errors[0]?.endsWith("does not exist")
          ? "no queue yet: create it"
          : { invalid: errors.slice(0, 10) },
      blog: rule
        ? { jobs: runs, new_item_rule: rule, add: rule.add_new + rule.add_refresh }
        : { jobs: runs, items_per_week: perWeek, need_todo: need, fresh_todo: fresh, add: Math.max(0, need - fresh) },
      new_per_week: weekly?.new ?? s.newPerWeek ?? 1,
      langs: s.langs?.length ? s.langs : ["en"],
      markets: s.markets ?? {},
      seeds: s.seeds ?? env.config.growth?.research?.queries ?? [],
      competitors: env.config.growth?.research?.competitors ?? [],
      data,
      search,
    };
  },
};

export const PROVIDERS: Provider[] = [
  kitProvider,
  repoProvider,
  commitsProvider,
  growthProvider,
  rechecksProvider,
  researchProvider,
  playsProvider,
  searchProvider,
  keywordsProvider,
  serviceProvider("watch"),
  feedbackProvider,
  serviceProvider("cashbook"),
];

function commandProvider(ref: { id: string; run: string; jobs?: string[]; channel?: string }): Provider {
  return {
    id: ref.id,
    ...(ref.jobs ? { jobs: ref.jobs } : {}),
    ...(ref.channel ? { channel: ref.channel } : {}),
    async run({ root, job, kind }) {
      const child = spawnShell(ref.run, {
        cwd: root,
        env: { ...process.env, KIT_JOB: job, KIT_JOB_KIND: kind },
        timeout: 30_000,
      });
      const output = await new Response(child.stdout).text();
      if ((await child.exited) !== 0) throw new Unavailable(`"${ref.run}" exited with ${child.exitCode}`);
      try {
        return JSON.parse(output);
      } catch {
        throw new Unavailable(`"${ref.run}" did not print JSON`);
      }
    },
  };
}

function briefing(job: string, manifest: Manifest, results: Record<string, ProviderResult>): string {
  const lines = [`# Briefing: ${job} for ${manifest.product.name} (${manifest.product.id})`];
  for (const [id, result] of Object.entries(results)) {
    lines.push("", `## ${id}`);
    lines.push(result.available ? JSON.stringify(result.data, null, 1) : `not available: ${result.reason}`);
  }
  return lines.join("\n");
}

export async function context(ctx: Ctx): Promise<Result> {
  const job = str(ctx.args, "job");
  if (!job) throw new KitError("usage: kit context --job <job id>");
  const root = findRoot(ctx.args);
  const manifest = loadManifest(root);
  const { config, error } = await loadConfig(root);
  const entry = (config.autopilot?.jobs ?? []).find((j) => (typeof j === "string" ? j : j.id) === job);
  const kind = entry && typeof entry !== "string" ? entry.kind : job;
  const env: ProviderEnv = { root, job, kind, manifest, config, offline: ctx.offline };
  const providers = [...PROVIDERS, ...(config.context?.providers ?? []).map(commandProvider)].filter(
    (p) => !p.jobs || p.jobs.includes(job) || p.jobs.includes(kind),
  );

  const settled = await Promise.all(
    providers.map(async (provider): Promise<[string, ProviderResult]> => {
      try {
        const data = await provider.run(env);
        return [provider.id, { available: true, ...(provider.channel ? { channel: provider.channel } : {}), data }];
      } catch (failure) {
        const reason = failure instanceof Error ? failure.message : String(failure);
        return [provider.id, { available: false, ...(provider.channel ? { channel: provider.channel } : {}), reason }];
      }
    }),
  );
  const results = Object.fromEntries(settled);
  if (error) results.config = { available: false, reason: error };
  const missing = settled.filter(([, result]) => !result.available).map(([id]) => id);
  const text = briefing(job, manifest, results);
  return ok(
    { job, kind, product: manifest.product, providers: results, unavailable: missing, briefing: text },
    ctx.json ? "" : text,
  );
}
