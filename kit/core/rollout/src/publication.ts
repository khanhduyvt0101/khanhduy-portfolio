import { monitoring, observationMs } from "./monitor.ts";

export interface PublicationOptions {
  /** Publish already-verified artifacts after saving a known-good rollback target. */
  publish: () => Promise<void>;
  /** Return a failure reason if either the publication or its telemetry cannot be verified. */
  check: () => Promise<string | undefined>;
  /** Restore and verify the previous public state; throw if either operation fails. */
  restore: () => Promise<void>;
  observeMs: number;
  /** An earlier absolute deadline (same clock as `now`) shared with other components and post-release checks. */
  deadlineMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type PublicationResult =
  | { status: "ok" }
  | { status: "rolled-back"; problem: string }
  | { status: "rollback-failed"; problem: string; rollbackProblem: string };

/** Observe a phased feed; withdrawing it stops future updates, not clients that already installed it. */
export async function observePublication(options: PublicationOptions): Promise<PublicationResult> {
  const { publish, check, restore, observeMs, pollMs = 15_000, now = Date.now } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  if (!Number.isSafeInteger(observeMs) || observeMs <= 0 || !Number.isSafeInteger(pollMs) || pollMs <= 0)
    throw new Error("publication observation requires positive integer intervals");
  const windowMs = observationMs(observeMs);
  try {
    await publish();
    const monitor = monitoring(now, sleep, options.deadlineMs);
    const deadline = now() + windowMs;
    for (;;) {
      const problem = await monitor.check(check);
      if (problem !== undefined) throw new Error(problem);
      const remaining = deadline - now();
      if (remaining <= 0) return { status: "ok" };
      await monitor.pause(Math.min(pollMs, remaining));
    }
  } catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    try {
      await restore();
      return { status: "rolled-back", problem };
    } catch (error) {
      const rollbackProblem = error instanceof Error ? error.message : String(error);
      return { status: "rollback-failed", problem, rollbackProblem };
    }
  }
}
