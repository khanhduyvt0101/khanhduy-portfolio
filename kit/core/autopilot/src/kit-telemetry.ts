import { sendTelemetry } from "../../cli/src/telemetry.ts";
import type { RunRecord, Settings } from "./types.ts";

/**
 * The first finished autopilot run of this install, as an opt-in usage event of the kit CLI (`kit telemetry`):
 * `autopilot_first_run_completed` once, after the first ok run; `autopilot_first_run_failed` once, for the first
 * failed or abandoned run before that. Skipped runs (paused, nothing to do, dry run) count as neither. Only the job
 * kind, result, duration and the outcome's leading code word leave the machine, and only when the person opted in.
 */
export function noteFirstRun(s: Pick<Settings, "repoDir">, run: RunRecord): void {
  const duration_s = Math.round(((run.ended_at ?? Date.now()) - run.started_at) / 1000);
  if (run.status === "ok")
    sendTelemetry(
      "autopilot_first_run_completed",
      { job: run.kind, result: "ok", duration_s },
      { root: s.repoDir, once: true },
    );
  else if (run.status === "failed" || run.status === "abandoned")
    sendTelemetry(
      "autopilot_first_run_failed",
      { job: run.kind, step: run.status, error_code: /^[a-z_]{1,30}/.exec(run.outcome)?.[0] ?? "unknown" },
      { root: s.repoDir, once: true },
    );
}
