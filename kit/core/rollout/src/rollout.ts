/**
 * Gradual rollout of one deployable unit, independent of the host: upload a new version with no traffic, move
 * traffic through `stages` (default 10 -> 100 percent), wait for health and observe at every stage below 100, and
 * on any failure send all traffic back to the previous version. The host is a `RolloutDriver` (`./cloudflare.ts`
 * for Workers; a fake in tests).
 */
import { budgetLeft, type MonitorBudget, monitoring, observationMs } from "./monitor.ts";

export interface Split {
  id: string;
  percentage: number;
}

export interface RolloutDriver {
  /** Version serving traffic now; undefined when the unit was never deployed. */
  current(): string | undefined | Promise<string | undefined>;
  /** Uploads the new version without traffic and returns its id. */
  upload(): string | Promise<string>;
  /** Sets the traffic split; false (or `ok: false` with the host's reason in `detail`) when the host refused it. */
  split(parts: Split[], message: string): SplitAnswer | Promise<SplitAnswer>;
  /** First deploy (no previous version): everything at once. Without it a first deploy fails. */
  deployAll?(): void | Promise<void>;
}

export type SplitAnswer = boolean | { ok: boolean; detail?: string };
const refusal = (answer: SplitAnswer): string | undefined =>
  answer === true || (typeof answer === "object" && answer.ok)
    ? undefined
    : typeof answer === "object" && answer.detail
      ? `: ${answer.detail}`
      : "";

export interface ErrorCheck {
  errors: number;
  /** False when the error source is not configured or did not answer: never read that as "no errors". */
  checked: boolean;
  detail: string;
}

export interface RolloutOptions {
  /** Name used in log lines and split messages. */
  name: string;
  release: string;
  driver: RolloutDriver;
  /**
   * Health of one version (pinned when `version` is set): `checkHealth` from `./health.ts` bound to a URL. A pinned
   * answer that carries `otherVersion` (the old version answered: the pin has not reached that location yet) is
   * asked again, `pinnedAttempts` times at most, `pinnedRetryMs` apart; any other failure counts at once.
   */
  health: (version?: string) => Promise<{ ok: boolean; detail: string; otherVersion?: string }>;
  /**
   * Release smoke hook "credential check": can the new version use its paid provider credentials (AI model, data API)?
   * Asked once, pinned, when the version first answers healthy at the first stage (with `stages: [100]` before
   * `promoted`); a no rolls back. Point it at a product URL that asks the provider something free (README "Credential
   * check"), e.g. `(version) => checkHealth(`${api}/healthz?credentials=1`, { version, worker, release })`. Health
   * itself stays cheap: uptime probes ask it every minute.
   */
  credentials?: (version?: string) => Promise<{ ok: boolean; detail: string; otherVersion?: string }>;
  /** Error events for the release since `sinceMs`; omitted = decide on health alone. */
  errors?: (sinceMs: number) => Promise<ErrorCheck>;
  maxErrors?: number;
  /**
   * Incumbent code and HTML with the union of immutable assets. Verify before any candidate HTML is exposed. Uploaded
   * before the candidate, so the newest upload is the version that serves 100 % after a promotion.
   */
  compatiblePrevious?: {
    upload: () => string | Promise<string>;
    verify: (bridge: string) => Promise<{ ok: boolean; detail: string }>;
  };
  /** Unpinned post-promotion smoke. A mismatch, timeout or exception rolls back. */
  promoted?: (next: string) => Promise<{ ok: boolean; detail: string }>;
  /** Traffic percentages in order; the last must be 100. Default `[10, 100]`. */
  stages?: number[];
  /** Observation per stage below 100 (default 120 s), checked every `pollMs` (default 15 s). */
  observeMs?: number;
  pollMs?: number;
  /** How long a new version may take to answer healthy (default 120 s, within the shared deadline). */
  waitMs?: number;
  /** Pinned probes answered by another version: asked this many times in a row before it counts (default 8). */
  pinnedAttempts?: number;
  /** Pause between those probes (default 1500 ms). */
  pinnedRetryMs?: number;
  /** An earlier absolute deadline (same clock as `now`) shared with other components and post-release checks. */
  deadlineMs?: number;
  /**
   * Monitoring time shared with the release's other components (`monitorBudget()` from `./monitor.ts`, one per
   * release): this rollout may spend only what is left and charges what it used, from its first traffic move to its
   * last proof. Uploads before and between components are not charged. Nothing is uploaded when it is used up.
   */
  budget?: MonitorBudget;
  /**
   * A stop request (the release's timeout or a person stopping it) while traffic may be split: `watch(stop)` calls
   * `stop(signal)` and returns its unsubscribe. The rollout sends all traffic back to the previous version, then
   * `exit(result)` ends the process. Default: SIGTERM, SIGINT and SIGHUP of this process, exit 5 (1 when the restore
   * failed). A killed rollout must never leave a canary split behind (it served 10/90 until a person noticed).
   */
  stopSignals?: {
    watch: (stop: (signal: string) => void) => () => void;
    exit: (result: RolloutResult) => void;
  };
  /** Print the plan, set splits through the driver, skip health and errors. */
  dryRun?: boolean;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface RolloutResult {
  outcome: "deployed" | "rolled-back" | "failed";
  previous?: string;
  next?: string;
  /** Percentages the new version reached, in order. */
  reached: number[];
  detail: string;
  rollbackFailed?: boolean;
}

// Parallel rollouts of one release (one per Worker) all hear the signal in the same tick: the process ends after the
// last of them restored its traffic, with 1 when any restore failed.
let stopsPending = 0;
let stopsExit = 5;
const processSignals: NonNullable<RolloutOptions["stopSignals"]> = {
  watch: (stop) => {
    const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
    let fired = false;
    const handlers = signals.map(
      (sig) =>
        [
          sig,
          () => {
            if (fired) return; // a second signal changes nothing: the restore is under way
            fired = true;
            stopsPending++;
            stop(sig);
          },
        ] as const,
    );
    for (const [sig, h] of handlers) process.on(sig, h);
    return () => {
      for (const [sig, h] of handlers) process.off(sig, h);
    };
  },
  exit: (result) => {
    if (result.rollbackFailed) stopsExit = 1;
    if (--stopsPending <= 0) process.exit(stopsExit);
  },
};

export async function rollout(options: RolloutOptions): Promise<RolloutResult> {
  const now = options.now ?? Date.now;
  const clock: { started?: number } = {};
  try {
    return await rolloutOnce(options, clock);
  } finally {
    if (options.budget && clock.started !== undefined) options.budget.spentMs += Math.max(0, now() - clock.started);
  }
}

async function rolloutOnce(options: RolloutOptions, clock: { started?: number }): Promise<RolloutResult> {
  const { name, release, driver } = options;
  const log = options.log ?? ((line: string) => console.log(line));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  // The monitoring clock starts at the first traffic move; a shared budget gives only what earlier components left.
  const startMonitoring = () => {
    clock.started ??= now();
    const left = options.budget ? clock.started + budgetLeft(options.budget) : Infinity;
    return monitoring(now, sleep, Math.min(options.deadlineMs ?? Infinity, left));
  };
  const stages = options.stages ?? [10, 100];
  if (stages.at(-1) !== 100 || stages.some((p, i) => p <= 0 || p > 100 || (i > 0 && p <= (stages[i - 1] ?? 0))))
    throw new Error(`stages ${stages.join(",")}: increasing percentages ending at 100`);
  const observeMs = observationMs(options.observeMs ?? 120_000, stages.length - 1);
  const pollMs = options.pollMs ?? 15_000;
  const maxErrors = options.maxErrors ?? 3;
  const pinnedAttempts = Math.max(1, options.pinnedAttempts ?? 8);

  // A pinned probe answered by another version is "try again", not a failed canary: the new split reaches the
  // host's locations one by one, and a location without it ignores the pin. Bounded; a real failure returns at once.
  const pinned = async (monitor: ReturnType<typeof monitoring>, version: string) => {
    let health = await monitor.check(() => options.health(version));
    for (let attempt = 1; attempt < pinnedAttempts && !health.ok && health.otherVersion; attempt++) {
      await monitor.pause(options.pinnedRetryMs ?? 1500);
      health = await monitor.check(() => options.health(version));
    }
    return !health.ok && health.otherVersion
      ? { ...health, detail: `${health.detail}; the pin was ignored ${pinnedAttempts} times in a row` }
      : health;
  };

  const waitHealthy = async (monitor: ReturnType<typeof monitoring>, version: string | undefined) => {
    const deadline = now() + (options.waitMs ?? 120_000);
    for (;;) {
      const health = await monitor.check(() => options.health(version));
      if (health.ok || now() >= deadline) return health;
      await monitor.pause(Math.min(2000, pollMs, deadline - now()));
    }
  };

  // A blip (timeout, 5xx) is asked again twice; a wrong key gives the same answer each time.
  const credentialProblem = async (monitor: ReturnType<typeof monitoring>, version?: string) => {
    const check = options.credentials;
    if (!check) return undefined;
    let answer = { ok: false, detail: "not asked" } as Awaited<ReturnType<typeof check>>;
    for (let attempt = 1, others = 0; attempt <= 3; attempt++) {
      if (attempt > 1 || others) await monitor.pause(options.pinnedRetryMs ?? 1500);
      answer = await monitor.check(() => check(version));
      if (answer.ok) {
        log(`  ${name}: provider credentials work (${answer.detail})`);
        return undefined;
      }
      if (answer.otherVersion && ++others < pinnedAttempts) attempt--;
    }
    return `credential check failed: ${answer.detail}`;
  };

  const incumbent = await driver.current();
  if (!incumbent) {
    if (!driver.deployAll)
      return { outcome: "failed", reached: [], detail: `${name}: no live version to roll out from` };
    log(`> ${name}: first deploy, all traffic at once`);
    await driver.deployAll();
    if (options.dryRun) return { outcome: "deployed", reached: [100], detail: "dry run" };
    const monitor = startMonitoring();
    const health = await waitHealthy(monitor, undefined).catch((error) => ({
      ok: false,
      detail: String(error),
    }));
    if (!health.ok)
      return { outcome: "failed", reached: [100], detail: `unhealthy after first deploy: ${health.detail}` };
    const problem = await credentialProblem(monitor).catch((error) => `credential check threw: ${String(error)}`);
    return problem
      ? { outcome: "failed", reached: [100], detail: `after first deploy: ${problem}` }
      : { outcome: "deployed", reached: [100], detail: health.detail };
  }

  if (options.budget && !options.dryRun && budgetLeft(options.budget) <= 0)
    return {
      outcome: "failed",
      reached: [],
      detail: `${name}: release monitoring budget used up by earlier components`,
    };
  let previous = incumbent;
  // The asset bridge is uploaded BEFORE the candidate so that the newest uploaded version is the one that ends at 100 %:
  // a host such as Workers refuses secret writes while its latest upload is not the deployed version.
  let bridge: string | undefined;
  if (options.compatiblePrevious) {
    log(`> ${name}: upload incumbent asset bridge`);
    try {
      bridge = await options.compatiblePrevious.upload();
    } catch (error) {
      return { outcome: "failed", reached: [], detail: `asset bridge upload threw: ${String(error)}` };
    }
  }
  log(`> ${name}: upload version`);
  const next = await driver.upload();
  const reached: number[] = [];
  if (bridge !== undefined) {
    if (bridge === previous || bridge === next)
      return { outcome: "failed", reached, detail: "bridge must be a distinct version" };
    // Nothing has moved; a failed reread must not roll another deployment back to the stale incumbent.
    try {
      if ((await driver.current()) !== previous)
        return { outcome: "failed", reached, detail: "live version changed during preparation" };
    } catch (error) {
      return { outcome: "failed", reached, detail: `could not recheck the live version: ${String(error)}` };
    }
  }
  // Every traffic move goes through `move`: a stop waits for the one in flight, and no move starts after a stop.
  let inflight: Promise<unknown> = Promise.resolve();
  let stopping: string | undefined;
  const move = (parts: Split[], message: string): Promise<SplitAnswer> => {
    if (stopping !== undefined) return new Promise<never>(() => {}); // the stop owns the traffic now
    const p = Promise.resolve(driver.split(parts, message));
    inflight = p.catch(() => {});
    return p;
  };
  let restoring: Promise<RolloutResult> | undefined;
  const back = async (problem: string): Promise<RolloutResult> => {
    log(`${name}: ${problem}. Rolling back to ${previous}.`);
    let ok = false;
    try {
      ok = refusal(await driver.split([{ id: previous, percentage: 100 }], `auto-rollback ${release}`)) === undefined;
    } catch (error) {
      log(`rollback error: ${String(error)}`);
    }
    if (!ok) log(`ROLLBACK FAILED for ${name}: send all traffic to ${previous} now.`);
    return {
      outcome: "rolled-back",
      previous,
      next,
      reached,
      detail: problem,
      ...(ok ? {} : { rollbackFailed: true }),
    };
  };

  let monitor: ReturnType<typeof monitoring> | undefined;
  const stops = options.dryRun ? undefined : (options.stopSignals ?? processSignals);
  const unwatch = stops?.watch((signal) => {
    if (stopping !== undefined) return;
    stopping = signal;
    restoring = inflight.then(() => back(`stopped by ${signal} during the rollout`));
    void restoring.then((r) => stops.exit(r));
  });
  try {
    if (options.compatiblePrevious && bridge !== undefined) {
      log(`> ${name}: warm immutable assets on incumbent bridge ${bridge}`);
      const bridged = refusal(await move([{ id: bridge, percentage: 100 }], `asset bridge ${release}`));
      if (bridged !== undefined) return back(`asset bridge deployment refused${bridged}`);
      if (!options.dryRun) {
        monitor = startMonitoring();
        const verify = options.compatiblePrevious.verify;
        const proof = await monitor.check(() => verify(bridge));
        if (!proof.ok) return back(`asset bridge not ready: ${proof.detail}`);
      }
      previous = bridge;
    }
    for (const percentage of stages) {
      monitor?.assertTime();
      const parts =
        percentage === 100
          ? [{ id: next, percentage: 100 }]
          : [
              { id: next, percentage },
              { id: previous, percentage: 100 - percentage },
            ];
      log(`> ${name}: ${percentage}% on ${next}${percentage < 100 ? `, ${100 - percentage}% on ${previous}` : ""}`);
      const refused = refusal(
        await move(parts, `${percentage === 100 ? "release" : `stage ${percentage}%`} ${release}`),
      );
      if (refused !== undefined) return back(`traffic split to ${percentage}% was refused${refused}`);
      reached.push(percentage);
      if (!options.dryRun) {
        monitor ??= startMonitoring();
        monitor.assertTime();
      }
      if (percentage === 100) break;
      if (options.dryRun) {
        log(
          `  [dry-run] poll health pinned to ${next}, observe ${observeMs / 1000} s, allow ${maxErrors} error events`,
        );
        continue;
      }
      const started = now();
      if (!monitor) throw new Error("missing monitoring deadline");
      const first = await waitHealthy(monitor, next);
      if (!first.ok) return back(`new version never answered healthy: ${first.detail}`);
      if (percentage === stages[0]) {
        const problem = await credentialProblem(monitor, next);
        if (problem) return back(problem);
      }
      let warned = false;
      do {
        const remaining = started + observeMs - now();
        if (remaining > 0) await monitor.pause(Math.min(pollMs, remaining));
        const health = await pinned(monitor, next);
        if (!health.ok) return back(`health check failed at ${percentage}%: ${health.detail}`);
        const errors = await monitor.check(() => options.errors?.(started));
        if (errors && !errors.checked && !warned) {
          warned = true;
          log(`  warning: error check skipped (${errors.detail}); deciding on health alone`);
        }
        if (errors?.checked && errors.errors > maxErrors)
          return back(`${errors.errors} error events for ${release} (limit ${maxErrors})`);
      } while (now() - started < observeMs);
    }
    if (!options.dryRun && monitor && stages.length === 1 && options.credentials) {
      const healthy = await waitHealthy(monitor, undefined);
      const problem = healthy.ok
        ? await credentialProblem(monitor)
        : `new version never answered healthy: ${healthy.detail}`;
      if (problem) return back(problem);
    }
    if (!options.dryRun && monitor && options.promoted) {
      const promoted = options.promoted;
      const proof = await monitor.check(() => promoted(next));
      if (!proof.ok) return back(`post-promotion smoke failed: ${proof.detail}`);
    }
  } catch (error) {
    if (restoring) return restoring;
    return back(`rollout check threw: ${String(error)}`);
  } finally {
    unwatch?.();
  }
  if (restoring) return restoring;
  return { outcome: "deployed", previous, next, reached, detail: `${next} serves 100%` };
}
