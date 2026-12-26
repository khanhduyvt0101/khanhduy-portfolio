/**
 * Watch monitors of the scheduled jobs, registered without a check-in (`autopilot monitors`).
 *
 * Every start of a scheduled job sends one dead-man check-in that carries the job's monitor config (`sendCheckIn`). A
 * schedule change alone reaches watch only with the job's NEXT start, so in between watch judges slots by the old
 * schedule and reports false `missed` runs (daily -> twice a week: a miss every day until the next real slot). Whatever
 * (re)registers the jobs with the host's scheduler therefore also runs this: it puts every scheduled job's config on
 * its monitor (`PUT /v1/monitors/:slug`, write token; creates it before the first run) and disables the monitors of
 * jobs this runner started or registered before but that are no longer scheduled. A job the host's scheduler holds paused (a freeze,
 * a cut-over) keeps its config but its monitor is disabled (`paused`), or watch reports every paused slot as `missed`;
 * the next sync without it (resume) enables it again. It never records a run. Production runner only
 * (the check-ins are production-only too); a watch without the endpoint is reported, never worked around with a
 * check-in (every check-in status counts as a run).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { toCron } from "./config.ts";
import { queueWaitMs } from "./fleet/state.ts";
import type { Job, Settings } from "./types.ts";
import { writeAtomic } from "./util.ts";

export const checkInSlug = (s: Settings, job: string) => `autopilot-${s.product}-${job}`;

export type MonitorConfig = { schedule: string; timezone: "UTC"; checkin_margin: number; max_runtime: number };

/**
 * The kit schedule is UTC; a slot is missed only after the job's own hard limit plus 30 min (the check-in comes at the
 * end), plus `queueMin`: how long a fleet lane may hold the slot before it starts (`queueMin(s, job)`).
 */
export function monitorConfig(job: Job, queueMin = 0): MonitorConfig {
  const bound = job.timeoutMin + 30;
  return {
    schedule: toCron(job.schedule ?? ""),
    timezone: "UTC",
    checkin_margin: bound + queueMin,
    max_runtime: bound,
  };
}

/**
 * Minutes a fleet lane may keep a due slot of this job queued (its TTL; `fleet/state.ts` `queueWaitMs`), 0 when the
 * host's scheduler starts it on the slot. The dispatcher holds low-priority work while the agent leases are taken,
 * so without this a busy hour shows a held half-hourly job as `missed` (and opens a monitor issue) although it
 * starts within its queue time; a slot that never starts is the reaper's freshness item instead.
 */
export const queueMin = (s: Settings, job: string, now = Date.now()): number =>
  s.stateDir ? Math.ceil(queueWaitMs(s.stateDir, s.product, job, now) / 60_000) : 0;

/** Jobs this host's scheduler runs (same filter as `autopilot schedule`). */
export const scheduledJobs = (s: Settings) =>
  s.jobs.filter((j) => j.schedule && j.needs.every((n) => s.hostCaps.includes(n)));

/** Jobs of this product this runner has started (`<stateDir>/last/<product>.<job>.json`, written on every start). */
export function startedJobs(s: Settings): string[] {
  const dir = join(s.stateDir, "last");
  const pre = `${s.product}.`;
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.startsWith(pre) && f.endsWith(".json"))
        .map((f) => f.slice(pre.length, -5))
    : [];
}

const registeredFile = (s: Settings) => join(s.stateDir, "monitors", `${s.product}.json`);

/**
 * Jobs of this product whose monitor this runner put on watch (`<stateDir>/monitors/<product>.json`). A monitor exists
 * before its job's first start, so `startedJobs` alone misses a job that is dropped before it ever ran: its monitor
 * would stay enabled and report `missed` for good.
 */
export function registeredJobs(s: Settings): string[] {
  try {
    const jobs: unknown = JSON.parse(readFileSync(registeredFile(s), "utf8"));
    return Array.isArray(jobs) ? jobs.filter((j): j is string => typeof j === "string") : [];
  } catch {
    return []; // none yet, or unreadable: the next sync writes it again
  }
}

type Remote = {
  slug: string;
  schedule: string | null;
  schedule_type: string | null;
  timezone: string | null;
  checkin_margin: number;
  max_runtime: number;
  disabled: boolean | number;
  status?: string;
};
export type MonitorAction = {
  slug: string;
  /** pause: the job is paused in the host's scheduler, its monitor is disabled with the current config */
  action: "create" | "update" | "pause" | "disable" | "keep";
  from?: string | null;
  to?: string;
  status?: string;
  error?: string;
};
export type MonitorSync = {
  skipped?: string;
  unsupported?: boolean;
  actions: MonitorAction[];
  errors: number;
};

const same = (m: Remote, c: MonitorConfig, disabled: boolean) =>
  m.schedule_type === "crontab" &&
  m.schedule === c.schedule &&
  (m.timezone ?? "UTC") === c.timezone &&
  m.checkin_margin === c.checkin_margin &&
  m.max_runtime === c.max_runtime &&
  !!m.disabled === disabled;

/**
 * Put every scheduled job's config on its watch monitor; `prune` also disables the monitors of jobs this runner
 * started or registered before that are no longer scheduled anywhere (a job still in kit.config but not runnable on
 * this host is left alone: another host may run it). Monitors this runner neither started nor registered are never
 * touched (another runner may use a slug with this product's prefix).
 */
export async function syncMonitors(
  s: Settings,
  env: Record<string, string | undefined>,
  o: {
    dryRun?: boolean;
    prune?: boolean;
    off?: boolean;
    /** job ids the host's scheduler holds paused now: their monitors are disabled until a sync without them */
    paused?: string[];
    fetch?: typeof fetch;
    retryMs?: number;
  } = {},
): Promise<MonitorSync> {
  const out: MonitorSync = { actions: [], errors: 0 };
  if (s.environment !== "production") return { ...out, skipped: `environment ${s.environment} (production only)` };
  const token = env[s.watch.tokenEnv]?.trim();
  if (!s.watch.url || !token) return { ...out, skipped: `watch url or ${s.watch.tokenEnv} not set` };
  const f = o.fetch ?? fetch;
  const base = s.watch.url.replace(/\/+$/, "");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  // each job's monitor lives in its check-in project: the product's, or the job's own (`job.watch.project`)
  const projectOf = (j: Job) => j.watch?.project ?? s.watch.project;
  const jobs = o.off ? [] : scheduledJobs(s);
  // every configured job's project, so --off and --prune reach a moved job's monitor too
  const projects = [...new Set([s.watch.project, ...s.jobs.filter((j) => j.schedule).map(projectOf)])];
  const paused = new Set((o.paused ?? []).map((j) => checkInSlug(s, j)));
  const known = registeredJobs(s);
  const own = [...new Set([...startedJobs(s), ...known])];
  // written before the first PUT: a sync that dies half way leaves no monitor this runner does not know
  const next = [...new Set([...known, ...jobs.map((j) => j.id)])].sort();
  if (!o.dryRun && next.length > known.length) writeAtomic(registeredFile(s), `${JSON.stringify(next)}\n`);
  for (const project of projects) {
    const q = `project=${encodeURIComponent(project)}`;
    const res = await f(`${base}/v1/monitors?${q}`, { headers, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`watch GET /v1/monitors: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const remote = new Map(((await res.json()) as Remote[]).map((m) => [m.slug, m]));
    // `off`: this host stops scheduling the product (kit-fleet remove): every monitor it started or registered is disabled
    const want = new Map(
      jobs
        .filter((j) => projectOf(j) === project)
        .map((j) => [checkInSlug(s, j.id), monitorConfig(j, queueMin(s, j.id))]),
    );
    const put = async (slug: string, body: Record<string, unknown>): Promise<{ status?: string; error?: string }> => {
      if (o.dryRun) return {};
      if (out.unsupported) return { error: "watch has no PUT /v1/monitors" };
      const send = () =>
        f(`${base}/v1/monitors/${encodeURIComponent(slug)}?${q}`, {
          method: "PUT",
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
      let r = await send();
      // 503 = watch's storage busy (a backup checkpoint): one retry after a short pause, the PUT is idempotent
      if (r.status === 503) {
        await r.text();
        await Bun.sleep(o.retryMs ?? 3000);
        r = await send();
      }
      // 404/405 (the project was just read, and PUT creates a missing monitor): a watch from before the endpoint.
      // Never fall back to a check-in.
      const text = await r.text();
      if (r.status === 404 || r.status === 405) {
        out.unsupported = true;
        return {
          error: "watch has no PUT /v1/monitors (update the watch server); the monitor follows at the next run",
        };
      }
      if (!r.ok) return { error: `HTTP ${r.status} ${text.slice(0, 200)}` };
      return { status: (JSON.parse(text) as { status?: string }).status };
    };
    for (const [slug, cfg] of want) {
      const cur = remote.get(slug);
      const off = paused.has(slug);
      if (cur && same(cur, cfg, off)) {
        out.actions.push({ slug, action: "keep", to: cfg.schedule, status: cur.status });
        continue;
      }
      const r = await put(slug, {
        ...cfg,
        environment: "production",
        ...(off ? { disabled: true } : cur?.disabled ? { disabled: false } : {}),
      });
      const action = off ? "pause" : cur ? "update" : "create";
      out.actions.push({ slug, action, from: cur?.schedule ?? null, to: cfg.schedule, ...r });
      if (r.error) out.errors++;
    }
    if (o.prune || o.off) {
      const configured = new Set(o.off ? [] : s.jobs.filter((j) => j.schedule).map((j) => j.id));
      for (const job of own) {
        const slug = checkInSlug(s, job);
        const cur = remote.get(slug);
        if (configured.has(job) || !cur || cur.disabled || !cur.schedule) continue;
        const schedule =
          cur.schedule_type === "interval"
            ? { interval: Number(cur.schedule.split(" ")[0]), unit: cur.schedule.split(" ")[1] ?? "minute" }
            : cur.schedule;
        const r = await put(slug, { schedule, disabled: true });
        out.actions.push({ slug, action: "disable", from: cur.schedule, ...r });
        if (r.error) out.errors++;
      }
    }
  }
  return out;
}
