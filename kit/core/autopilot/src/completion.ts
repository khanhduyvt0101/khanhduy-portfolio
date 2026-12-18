import { driverLimits, type Usage } from "./agent.ts";
import { askOf, handoffOf, NEXT_RUN } from "./asks.ts";
import { actorOf, watchClient } from "./issues.ts";
import type { Ledger } from "./ledger.ts";
import { queueRunCost, queueRunEvent } from "./outbox.ts";
import { stageRunReport, type UrgentRun } from "./report.ts";
import { acquireLock } from "./trigger.ts";
import type { Job, RunRecord, Settings } from "./types.ts";

export function blankRun(s: Settings, job: Job, runId: string, now: number): RunRecord {
  const limits = driverLimits(s.agent.command ?? "");
  return {
    limits: ["time", limits.turns && "turns", limits.usd && "usd"].filter(Boolean).join(","),
    cost_known: false,
    run_id: runId,
    product: s.product,
    job: job.id,
    kind: job.kind,
    host: s.host,
    model: job.model,
    status: "running",
    outcome: "",
    detail: "",
    started_at: now,
    ended_at: null,
    timeout_s: job.timeoutMin * 60,
    sessions: 0,
    turns: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
    pr_url: null,
    issues: [],
    phases: {},
    summary: "",
    action: "",
  };
}

export function addUsage(rec: RunRecord, u: Usage | null): void {
  if (!u) return;
  rec.turns += u.turns;
  rec.input_tokens += u.input_tokens;
  rec.output_tokens += u.output_tokens;
  rec.cache_read_tokens += u.cache_read_tokens;
  rec.cache_write_tokens += u.cache_write_tokens;
  rec.cost_usd += u.cost_usd;
  rec.cost_known ||= u.cost_known;
  rec.model = u.model ?? rec.model;
}

/** Commit the terminal row only after its detail report exists and deliveries are queued. A hard kill before
 * commit leaves a running row for recovery; one after commit cannot lose the report to a slow sink. */
export function finishRun(ledger: Ledger, s: Settings, run: RunRecord, output = "", urgent: UrgentRun | null = null) {
  return ledger.db
    .transaction(() => {
      // Self-handling: decided once, before the event leaves, so the hub never shows a failure the follow-up job
      // re-runs or fixes first (`asks.ts`).
      if (s.followup && !run.handoff)
        run.handoff =
          run.kind === "followup"
            ? askOf(run) === "operator"
              ? "left"
              : ""
            : handoffOf(run, ledger.previousRun(run.product, run.job, run.started_at));
      // Self-handling off: an untagged ask of an ok run is the job's next run's (`openAsk`), never a wait for the owner.
      else if (
        !s.followup &&
        !run.handoff &&
        run.kind !== "followup" &&
        run.status === "ok" &&
        askOf(run) === "operator"
      )
        run.handoff = NEXT_RUN;
      queueRunCost(ledger, s, run);
      queueRunEvent(ledger, s, run);
      const report = stageRunReport(ledger, s, run, output, Date.now(), urgent);
      ledger.upsertRun(run);
      return report;
    })
    .immediate();
}

/** A live job lock, not age alone, protects another run from recovery. Read its rows only after acquiring it. */
export async function recoverRuns(ledger: Ledger, s: Settings, env: Record<string, string | undefined>, held?: string) {
  const watch = watchClient(s, env);
  let recovered = false;
  for (const job of ledger.runningJobs(s.product)) {
    const release = job === held ? () => {} : acquireLock(s, job);
    if (!release) continue;
    try {
      for (const row of ledger.running(s.product, job)) {
        const dead = {
          ...row,
          status: "abandoned",
          outcome: "abandoned",
          ended_at: Date.now(),
          detail: "runner exited without recording a result",
        } as const;
        finishRun(ledger, s, dead);
        recovered = true;
        if (!dead.pr_url && watch)
          for (const id of dead.issues)
            await watch.release(actorOf(s, dead.job), id, `run ${dead.run_id} died: abandoned`).catch(() => false);
      }
    } finally {
      release();
    }
  }
  return recovered;
}
