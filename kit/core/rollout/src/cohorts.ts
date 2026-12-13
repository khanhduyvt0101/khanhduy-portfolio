/**
 * Gradual rollout by unit (a Discord server, a tenant, a room): the new build runs next to the old one and the units
 * move to it in cohorts. A canary set first, observed; then wider stages, observed; then the new build becomes the
 * default owner (units that appear later, everything without its own row) and the old one stops. Failed health, too
 * many new errors or a failed release check sends every moved unit back to the old build.
 *
 * One slow unit does not roll everything back: when the driver can put a unit whose hand-off did not finish back on
 * the old build (`fallback`, verified), the unit stays there while the others move and is tried again at the end
 * (`retryMs`). The release rolls back when a fallback is not verified, when `maxFallbacks` units fell back (a bad
 * build, not one slow unit) or when a unit still does not move after its last retry. When the OLD build dies
 * mid-release while the new one is healthy, the new build takes every unit (`rescue`) instead of a rollback to a
 * build that is gone.
 *
 * Same ideas as `rollout()` in `./rollout.ts` (stages, health, watch errors, automatic rollback), with units instead
 * of a traffic percentage, for runtimes that cannot split traffic (a bot gateway connection, a voice session). The host
 * is a `CohortDriver` (the Discord pack's `scripts/lib/servers.ts`; a fake in tests).
 */
import { MonitoringTimeout, monitoring, observationMs } from "./monitor.ts";
import type { ErrorCheck } from "./rollout.ts";

export interface MoveResult {
  /** True when the new build confirmed it took every unit (hand-off done where the runtime has live sessions). */
  ok: boolean;
  detail: string;
  /** Units of the call whose hand-off did not finish (default: all of them when `ok` is false). */
  failed?: string[];
}

export interface CohortDriver {
  /** Units served by the old build, in move order: canary candidates first (test server, then most active). */
  units(): string[] | Promise<string[]>;
  /** Hands these units from the old build to the new one and waits for the hand-off (bounded by the driver). */
  move(ids: string[]): MoveResult | Promise<MoveResult>;
  /** The new build becomes the default owner and the old one stops. */
  promote(): void | Promise<void>;
  /** Every moved unit goes back to the old build; the new one stops. False when that failed. */
  rollback(ids: string[]): boolean | Promise<boolean>;
  /** Units whose move failed go back to the old build. True when the old build confirmed it holds them again. */
  fallback?(ids: string[]): boolean | Promise<boolean>;
  /** False when the old build stopped answering. */
  oldAlive?(): boolean | Promise<boolean>;
  /** The old build is gone: the new build takes every unit and becomes the default owner. False when that failed. */
  rescue?(units: string[]): boolean | Promise<boolean>;
}

export interface CohortOptions {
  name: string;
  release: string;
  driver: CohortDriver;
  /** Health of the new build. */
  health: () => Promise<{ ok: boolean; detail: string }>;
  /** Error events of the release since `sinceMs`; omitted = decide on health and moves alone. */
  errors?: (sinceMs: number) => Promise<ErrorCheck>;
  maxErrors?: number;
  /** Product check after each cohort's observation (an observer probe): any problem returned rolls back. */
  check?: (moved: string[], sinceMs: number) => Promise<string[]>;
  /** Units in the canary cohort (default 3; 0 = no canary stage). */
  canary?: number;
  /** Share of all units moved after each later stage, in percent, increasing, ending at 100. Default `[50, 100]`. */
  stages?: number[];
  /** Units handed over per `move` call inside a stage (default 25): paces the gateway and hand-off work. */
  batch?: number;
  /** Pauses before each retry of units that fell back (default none: a failed move rolls back). Needs `fallback`. */
  retryMs?: number[];
  /** This many units falling back rolls back at once (default max(2, 5% of the units)). */
  maxFallbacks?: number;
  /** Observation after each cohort (default 60 s), capped across stages; poll defaults to 15 s. */
  observeMs?: number;
  pollMs?: number;
  /** How long the new build may take to answer healthy before the first move (default 120 s). */
  waitMs?: number;
  /** An earlier absolute deadline (same clock as `now`) shared with other components and post-release checks. */
  deadlineMs?: number;
  dryRun?: boolean;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface CohortResult {
  outcome: "deployed" | "rolled-back";
  units: number;
  /** Units moved to the new build before the end (all of them when deployed). */
  moved: string[];
  /** Stage labels reached, in order (`canary`, `50%`, `100%`, `retry`). */
  reached: string[];
  /** Units that fell back to the old build at least once (moved later by a retry when deployed). */
  fellBack: string[];
  detail: string;
  /** The old build died mid-release and the new one took every unit. */
  rescued?: boolean;
  rollbackFailed?: boolean;
}

export async function cohortRollout(options: CohortOptions): Promise<CohortResult> {
  const { name, release, driver } = options;
  const log = options.log ?? ((line: string) => console.log(line));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const stages = options.stages ?? [50, 100];
  if (stages.at(-1) !== 100 || stages.some((p, i) => p <= 0 || p > 100 || (i > 0 && p <= (stages[i - 1] ?? 0))))
    throw new Error(`stages ${stages.join(",")}: increasing percentages ending at 100`);
  const canary = Math.max(0, options.canary ?? 3);
  const batch = Math.max(1, options.batch ?? 25);
  const observeMs = observationMs(options.observeMs ?? 60_000, stages.length + Number(canary > 0));
  const pollMs = options.pollMs ?? 15_000;
  const maxErrors = options.maxErrors ?? 3;
  const retryMs = driver.fallback ? (options.retryMs ?? []) : [];

  const units = [...new Set(await driver.units())];
  const maxFallbacks = Math.max(1, options.maxFallbacks ?? Math.max(2, Math.ceil(units.length * 0.05)));
  const moved: string[] = [];
  const reached: string[] = [];
  const fellBack = new Set<string>();
  const waiting: string[] = []; // fell back, not moved yet
  const monitor = monitoring(now, sleep, options.deadlineMs);
  const result = (outcome: CohortResult["outcome"], detail: string): CohortResult => ({
    outcome,
    units: units.length,
    moved,
    reached,
    fellBack: [...fellBack],
    detail,
  });

  const back = async (problem: string): Promise<CohortResult> => {
    log(`${name}: ${problem}. Moving ${moved.length} server(s) back to the old build.`);
    const ok = options.dryRun ? true : await driver.rollback([...moved]);
    if (!ok) log(`ROLLBACK FAILED for ${name}: hand every server back to the old build now.`);
    return ok ? result("rolled-back", problem) : { ...result("rolled-back", problem), rollbackFailed: true };
  };
  // A failure while the old build is gone: a rollback has nowhere to go, so the healthy new build takes everything.
  const fail = async (problem: string): Promise<CohortResult> => {
    if (options.dryRun || !driver.oldAlive || !driver.rescue) return back(problem);
    const [oldAlive, health] = await monitor
      .check(() => Promise.all([driver.oldAlive?.(), options.health()]))
      .catch(() => [true, { ok: false, detail: "rescue health not verified" }] as const);
    if (oldAlive) return back(problem);
    if (!health.ok) return back(`${problem}; the old build is gone and the new one is unhealthy (${health.detail})`);
    log(`${name}: OLD BUILD GONE (${problem}): the new build takes every server.`);
    const ok = await driver.rescue(units);
    moved.splice(0, moved.length, ...units);
    const rescued = {
      ...result("deployed", `old build gone, new build took ${units.length} server(s)`),
      rescued: true,
    };
    if (!ok) log(`RESCUE INCOMPLETE for ${name}: some servers did not confirm the new build; check it now.`);
    return ok ? rescued : { ...rescued, rollbackFailed: true };
  };

  /** Moves `ids` in batches. Returns a problem that ends the release, or null (fallen-back units wait for a retry). */
  const moveAll = async (ids: string[]): Promise<string | null> => {
    for (let i = 0; i < ids.length; i += batch) {
      const part = ids.slice(i, i + batch);
      const move = options.dryRun ? { ok: true, detail: "dry run" } : await driver.move(part);
      const failed = move.ok ? [] : (move.failed ?? part);
      moved.push(...part.filter((id) => !failed.includes(id)));
      if (!failed.length) continue;
      const problem = `hand-off of ${failed.join(",")} failed: ${move.detail}`;
      // Units of a failed move may be half handed over: the rollback covers them too.
      if (!retryMs.length || !driver.fallback) {
        moved.push(...failed);
        return problem;
      }
      if (!(await driver.fallback(failed))) {
        moved.push(...failed);
        return `${problem}; the old build did not take them back`;
      }
      for (const id of failed) fellBack.add(id);
      if (fellBack.size >= maxFallbacks)
        return `${fellBack.size} servers fell back (limit ${maxFallbacks}); last: ${problem}`;
      waiting.push(...failed);
      log(`  FALLBACK ${failed.join(",")}: back on the old build, tried again at the end (${move.detail})`);
    }
    return null;
  };

  /** Observes the new build for `observeMs` after a cohort, then runs the product check. */
  const observe = async (label: string, started: number): Promise<string | null> => {
    if (options.dryRun) {
      log(`  [dry-run] observe ${observeMs / 1000} s: health of the new build, allow ${maxErrors} error events`);
      return null;
    }
    let warned = false;
    do {
      const remaining = started + observeMs - now();
      if (remaining > 0) await monitor.pause(Math.min(pollMs, remaining));
      if ((await monitor.check(() => driver.oldAlive?.())) === false) return `old build stopped answering at ${label}`;
      const health = await monitor.check(options.health);
      if (!health.ok) return `health failed at ${label}: ${health.detail}`;
      const errors = await monitor.check(() => options.errors?.(started));
      if (errors && !errors.checked && !warned) {
        warned = true;
        log(`  warning: error check skipped (${errors.detail}); deciding on health alone`);
      }
      if (errors?.checked && errors.errors > maxErrors)
        return `${errors.errors} error events for ${release} at ${label} (limit ${maxErrors})`;
    } while (now() - started < observeMs);
    const problems = await monitor.check(() => options.check?.([...moved], started));
    return problems?.length ? `release check failed at ${label}: ${problems.join("; ")}` : null;
  };

  if (!options.dryRun) {
    try {
      const deadline = now() + (options.waitMs ?? 120_000);
      for (;;) {
        const health = await monitor.check(options.health);
        if (health.ok) break;
        if (now() >= deadline) return back(`new build never answered healthy: ${health.detail}`);
        await monitor.pause(Math.min(2000, pollMs, deadline - now()));
      }
    } catch (error) {
      return back(String(error));
    }
  }

  // Cohorts: the canary set, then each stage up to its share of all units (at least one more unit per stage).
  const plan: { label: string; ids: string[] }[] = [];
  let next = Math.min(canary, units.length);
  if (next > 0) plan.push({ label: "canary", ids: units.slice(0, next) });
  for (const percentage of stages) {
    const target = percentage === 100 ? units.length : Math.max(next + 1, Math.ceil((units.length * percentage) / 100));
    const ids = units.slice(next, Math.min(target, units.length));
    next += ids.length;
    if (ids.length || percentage === 100) plan.push({ label: `${percentage}%`, ids });
  }

  for (const cohort of plan) {
    log(`> ${name}: ${cohort.label}: ${cohort.ids.length} server(s) to ${release} (${moved.length} moved before)`);
    const started = now();
    const problem = await moveAll(cohort.ids);
    if (problem) return fail(problem);
    // A canary whose every unit fell back proved nothing: never widen on it.
    if (cohort.label === "canary" && cohort.ids.every((id) => waiting.includes(id)))
      return fail(`no canary server moved (${cohort.ids.join(",")} fell back)`);
    reached.push(cohort.label);
    // Every stage is observed, the last one too: the old build still runs, so a rollback is still a hand-off.
    try {
      const observed = await observe(cohort.label, started);
      if (observed) return fail(observed);
    } catch (error) {
      if (error instanceof MonitoringTimeout) return back(error.message);
      return fail(String(error));
    }
  }

  // Units that fell back: tried again after each pause while the old build still holds them.
  for (const [attempt, pause] of retryMs.entries()) {
    if (!waiting.length) break;
    const ids = waiting.splice(0);
    log(
      `> ${name}: retry ${attempt + 1}: ${ids.length} server(s) kept on the old build, moving again in ${pause / 1000} s`,
    );
    if (!options.dryRun) {
      try {
        await monitor.pause(pause);
        monitor.assertTime();
      } catch (error) {
        return back(String(error));
      }
    }
    const started = now();
    const problem = await moveAll(ids);
    if (problem) return fail(problem);
    if (ids.some((id) => moved.includes(id))) {
      reached.push("retry");
      try {
        const observed = await observe(`retry ${attempt + 1}`, started);
        if (observed) return fail(observed);
      } catch (error) {
        if (error instanceof MonitoringTimeout) return back(error.message);
        return fail(String(error));
      }
    }
  }
  if (waiting.length)
    return fail(
      `${waiting.join(",")} still not moved after ${retryMs.length} retr${retryMs.length === 1 ? "y" : "ies"}`,
    );

  log(`> ${name}: every server moved; the new build becomes the default owner, the old one stops`);
  if (!options.dryRun) await driver.promote();
  return result(
    "deployed",
    `${moved.length} server(s) moved${fellBack.size ? `, ${fellBack.size} after a retry` : ""}`,
  );
}
