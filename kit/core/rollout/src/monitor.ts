export const MAX_MONITOR_MS = 300_000;

export class MonitoringTimeout extends Error {
  constructor() {
    super("release monitoring deadline exceeded");
  }
}

/**
 * Monitoring time shared by several components of one release (e.g. API, website, app Workers): each `rollout`
 * given the same budget charges only the time from its first traffic move to its last proof, so uploads and builds
 * between components never eat the canary and proof time. Total at most `MAX_MONITOR_MS`.
 */
export interface MonitorBudget {
  readonly totalMs: number;
  spentMs: number;
}

export function monitorBudget(totalMs = MAX_MONITOR_MS): MonitorBudget {
  if (!Number.isFinite(totalMs) || totalMs <= 0) throw new Error("monitor budget must be positive");
  return { totalMs: Math.min(totalMs, MAX_MONITOR_MS), spentMs: 0 };
}

export const budgetLeft = (budget: MonitorBudget) => Math.max(0, budget.totalMs - budget.spentMs);

/** A rollout's checks share a deadline. Never race traffic mutations against a timer. */
export function monitoring(now: () => number, sleep: (ms: number) => Promise<void>, deadlineMs = Infinity) {
  const deadline = Math.min(deadlineMs, now() + MAX_MONITOR_MS);
  const remaining = () => Math.max(0, deadline - now());
  const assertTime = () => {
    if (!remaining()) throw new MonitoringTimeout();
  };
  return {
    assertTime,
    async pause(ms: number) {
      assertTime();
      await sleep(Math.min(ms, remaining()));
    },
    async check<T>(probe: () => T | Promise<T>): Promise<T> {
      assertTime();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const value = await Promise.race([
          Promise.resolve().then(probe),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new MonitoringTimeout()), remaining());
          }),
        ]);
        assertTime();
        return value;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Reserve the final minute for identity/smoke checks; distribute the observation allowance across stages. */
export function observationMs(requested: number, stages = 1): number {
  if (!Number.isFinite(requested) || requested <= 0) throw new Error("observation interval must be positive");
  return Math.min(requested, 240_000 / Math.max(1, stages));
}
