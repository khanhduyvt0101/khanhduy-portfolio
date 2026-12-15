import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  agentCommand,
  awaitLostTurn,
  LOST_RETRY_NOTE,
  leanProfileGap,
  readAnswer,
  readFollowup,
  readResolve,
  readResult,
  runAgent,
} from "./agent.ts";
import { askOf, environmentalText } from "./asks.ts";
import {
  clearBusy,
  clearInfra,
  clearInterrupted,
  clearParked,
  dueRetries,
  INFRA_GRACE_MS,
  INTERRUPT_MAX,
  noteBusy,
  noteInfra,
  noteInterrupted,
  noteParked,
  RETRY_EVERY_MS,
  RETRY_FOR_MS,
} from "./busy-retry.ts";
import { addUsage, blankRun, finishRun, recoverRuns } from "./completion.ts";
import { findJob } from "./config.ts";
import {
  handOff,
  markUnsettled,
  openTasks,
  prOf,
  releaseJobFor,
  rerunJob,
  rerunProves,
  rerunText,
  resolveJobId,
  settle,
  shippedProof,
  type Task,
  toDigest,
  UNMERGED_FAILURES,
} from "./followup.ts";
import {
  addWorktree,
  collectWork,
  confirmControllerMerge,
  handOverTree,
  MergeQueued,
  mergePr,
  onNewestBase,
  openPr,
  pushBudgetS,
  pushResumed,
  sweepLeftovers,
  type Work,
  type Worktree,
} from "./git.ts";
import { actorOf, queueResolve, queueTransition, watchClient } from "./issues.ts";
import { briefing, gate, gateStatus, postGateStatus, releasePreflight, runPageUrl } from "./kit.ts";
import { Ledger } from "./ledger.ts";
import {
  closeDecision,
  type FlushResult,
  flushOutbox,
  openAsks,
  sendCheckIn,
  sendJobsInventory,
  settlePrecheckFailures,
} from "./outbox.ts";
import { buildPrompt, fixPrompt, rebasePrompt, researchPrompt } from "./prompt.ts";
import { runReleaseHooks } from "./release-hooks.ts";
import { sweepReleased } from "./release-sweep.ts";
import { flushReports, type Lane, reportUrgent, type UrgentRun } from "./report.ts";
import {
  acquireLease,
  acquireLock,
  acquireReleaseLock,
  pausedBy,
  productLeases,
  quotaPausedUntil,
  releaseWaitS,
} from "./trigger.ts";
import { EXIT, type Exec, type Job, type RunRecord, type RunStatus, type Settings } from "./types.ts";
import { flaggedInput, reviewReason } from "./untrusted.ts";
import { onInterrupt, realExec, scrub, shell, ulid, writeAtomic } from "./util.ts";

/**
 * One run, always the same steps:
 * worktree -> prompt + `kit context` briefing -> agent host (one command) -> gate (max 2 fix rounds) ->
 * PR / merge by policy -> deploy gate -> verify -> ledger + outbox (cost, issue states, `autopilot.run`) -> report.
 * The runner writes every record and every message; the agent writes code and one small result file.
 * Scheduling, sessions, accounts, rate limits and concurrency belong to the agent host.
 */
export interface RunOptions {
  dryRun?: boolean;
  /** Urgent issue named by the event that started the run (`autopilot trigger --issue`): claimed first. */
  issue?: string | null;
  exec?: Exec;
  env?: Record<string, string | undefined>;
  leaseClock?: { now: () => number; sleep: (ms: number) => Promise<void> };
  /**
   * Run id of an earlier run of this job whose change is still unmerged on its branch/PR (`RESUMABLE` outcomes): no
   * agent session and no precheck; its branch is brought onto the newest base, gated, merged and deployed like the
   * tail of a normal run, so its PR is not stranded when a re-run finds nothing new to do.
   */
  resume?: string | null;
  /**
   * `support-research` runs (the live-chat responder): the question file (JSON, user data), where the answer file goes,
   * and the released commit the worktree is put on (default: the base branch).
   */
  research?: { input: string; out: string; at?: string | null } | null;
}

export interface RunResult {
  runId: string;
  status: RunStatus;
  outcome: string;
  exit: number;
  detail: string;
  record: RunRecord | null;
  delivery: FlushResult | null;
  report: { lane: Lane; text: string } | null;
  prompt?: string;
  command?: string;
  /** Dry run only: the zero-token precheck and the release step the run would use (neither is run). */
  steps?: { precheck: string | null; deploy: string | null; verify: string | null };
}

const MAX_FIX_ROUNDS = 2;
/** How long a start waits for a free agent-session lease before it ends `skipped / busy`. */
const leaseWaitS = () => Number(process.env.KIT_AUTOPILOT_LEASE_WAIT_S ?? 60);
const realLeaseClock = { now: Date.now, sleep: (ms: number) => Bun.sleep(ms) };
/** Outcomes after which an unworked urgent claim is given back to watch instead of marked `blocked`. */
const GIVE_BACK = new Set(["quota", "paused", "timeout", "killed", "interrupted"]);

/** What a dry run shows besides the prompt: the precheck, deploy and verify a real run would use. */
function dryRunSteps(job: Job): NonNullable<RunResult["steps"]> {
  const d = job.deploy;
  const deploy =
    d === false
      ? null
      : typeof d === "object" && "run" in d
        ? d.run
        : `kit gate deploy --strict${typeof d === "object" && d.platforms.length ? ` --platform ${d.platforms.join(",")}` : ""}`;
  const v = job.verify;
  const verify = v ? [v.run, v.url ? `poll ${v.url}` : null].filter(Boolean).join("; ") || null : null;
  return {
    precheck: job.precheck,
    deploy: job.merge === "auto" || job.merge === "controller" ? deploy : null,
    verify: job.merge === "auto" || job.merge === "controller" ? verify : null,
  };
}

class Stop extends Error {
  constructor(
    readonly status: RunStatus,
    readonly outcome: string,
    detail = "",
  ) {
    super(detail || outcome);
  }
}

/**
 * A precheck that failed because of the machine around it, not its own answer: its time limit (exec 124), network
 * words, or a service that answered 429/5xx (`watch answered 503`). Exit 2 with any other text is a real failure.
 */
export const infraPrecheck = (code: number, said: string): boolean =>
  code === 124 || environmentalText(said) || /\banswered (429|5\d\d)\b|\bHTTP (429|5\d\d)\b/i.test(said);

/** The gate gave no verdict within the run's gate budget (remote lanes still queued): the change is parked. */
class GateQueued extends Error {
  constructor(
    readonly work: Work,
    reason: string,
  ) {
    super(reason);
  }
}

/** Time kept after the gate for push, PR and merge. */
const LAND_RESERVE_S = 600;
/** A gate always gets at least this long, however little of the run is left. */
const GATE_FLOOR_S = 600;

/**
 * Seconds the gate of a run may take: what is left of the run's limit minus the time landing needs (push + merge,
 * plus deploy and verify when the job deploys), at least `GATE_FLOOR_S`. A gate still waiting on remote lanes after
 * that is stopped and the run parked (`gate_queue`), instead of the unit's time limit killing a finished change.
 */
export function gateBudgetS(job: Job, deadline: number, now = Date.now()): number {
  const deploy =
    job.deploy && typeof job.deploy === "object" && "run" in job.deploy
      ? (job.deploy.timeoutS ?? 1800)
      : job.deploy
        ? 1800
        : 0;
  const verify = job.deploy ? (job.verify?.timeoutS ?? 300) : 0;
  const left = Math.floor((deadline - now) / 1000);
  return Math.max(GATE_FLOOR_S, left - LAND_RESERVE_S - deploy - verify);
}

/**
 * The agent host itself went down under a session (a gateway restart): exit 130 (SIGINT) or its shutdown notice in
 * the output. Transient (`interrupted`): retried, never counted as the job's failure.
 */
export function interruptedByHost(code: number, output: string): boolean {
  return (
    code === 130 || (code !== 0 && /gateway shutting down|turn was interrupted and will not be run again/i.test(output))
  );
}

const exitOf = (status: RunStatus, outcome: string): number => {
  if (status === "ok") return EXIT.ok;
  // Held on purpose (quota, kill switch, spend cap): not an error for the scheduler.
  if (status === "skipped") return EXIT.ok;
  // Busy for the whole retry window: the ledger row says it (hub, self-handling); the scheduler's unit stays green.
  if (outcome === "busy") return EXIT.ok;
  if (outcome === "human_needed") return EXIT.human;
  return ["gate_failed", "deploy_failed", "verify_failed"].includes(outcome) ? EXIT.checks : EXIT.error;
};

/**
 * What a release command's exit code says (docs/standards/release-contract.md): ` (env: ...)` for the machine,
 * ` (transient: ...)` for a busy resource worth one plain retry, ` (rolled back)` for a release that went out and was
 * undone; other codes are the release's own failure and get no tag.
 */
export function exitClass(code: number): string {
  if (code === 3) return " (env: a release precondition is not met - checkout, lock or input)";
  if (code === 75) return " (transient: a resource was busy, retry later)";
  if (code === 76 || code === 78) return " (env: impossible needs or configuration)";
  if (code === 77) return " (env: permission denied)";
  if (code === 126) return " (env: a command is not executable)";
  if (code === 127) return " (env: a command was not found on PATH)";
  if (code === 5) return " (rolled back)";
  return "";
}

/** Poll the health URL until it answers 2xx. */
async function healthy(url: string, timeoutS: number, interrupt: AbortSignal): Promise<boolean> {
  for (const end = Date.now() + timeoutS * 1000; ; ) {
    const status = await fetch(url, { signal: AbortSignal.any([interrupt, AbortSignal.timeout(10_000)]) }).then(
      (r) => r.status,
      () => 0,
    );
    interrupt.throwIfAborted();
    if (status >= 200 && status < 300) return true;
    if (Date.now() >= end) return false;
    await Bun.sleep(Math.min(5000, timeoutS * 100));
  }
}

/**
 * `autopilot retry`: start again each scheduled job of this product whose start ended `busy` and whose 30 min wait is
 * over (`busy-retry.ts`), one after the other. A job no longer scheduled is dropped. No session when nothing is due.
 */
export async function retryBusy(
  s: Settings,
  o: RunOptions = {},
  now = Date.now(),
): Promise<{ job: string; run_id?: string; run_status?: RunStatus; outcome: string; detail?: string }[]> {
  const out: Awaited<ReturnType<typeof retryBusy>> = [];
  for (const m of dueRetries(s, now)) {
    if (!s.jobs.some((j) => j.id === m.job && (j.schedule || m.resume))) {
      if (m.resume) clearParked(s, m.job);
      else clearBusy(s, m.job);
      out.push({ job: m.job, outcome: "dropped: no longer a scheduled job" });
      continue;
    }
    const r = await runJob(s, m.job, { ...o, resume: m.resume ?? null });
    out.push({ job: m.job, run_id: r.runId, run_status: r.status, outcome: r.outcome, detail: r.detail });
  }
  return out;
}

export async function runJob(s: Settings, jobId: string, o: RunOptions = {}): Promise<RunResult> {
  const controller = new AbortController();
  const unlisten = o.dryRun
    ? () => {}
    : onInterrupt((sig) => controller.abort(new Stop("failed", "killed", `runner received ${sig}`)));
  try {
    return await runAndCheckIn(s, jobId, o, controller.signal);
  } finally {
    unlisten();
  }
}

async function runAndCheckIn(s: Settings, jobId: string, o: RunOptions, interrupt: AbortSignal): Promise<RunResult> {
  const r = await startJob(s, jobId, o, interrupt);
  // any end but another interruption closes an interruption streak (busy-retry.ts noteInterrupted)
  if (r.outcome !== "interrupted") clearInterrupted(s, jobId);
  // One place that says why the last start of each job did what it did, skips included (`autopilot status`).
  if (r.outcome !== "dry_run") {
    const last = {
      at: new Date().toISOString(),
      run_id: r.runId,
      status: r.status,
      outcome: r.outcome,
      detail: r.detail,
    };
    writeAtomic(join(s.stateDir, "last", `${s.product}.${jobId}.json`), JSON.stringify(last));
    if (interrupt.aborted) return r;
    // Dead-man check-in: the scheduler fired this job (held and skipped starts too), so watch sees no missed slot.
    await sendCheckIn(s, findJob(s, jobId), r, o.env ?? process.env).catch(() => false);
    // Job inventory for the hub (only when it changed, or daily): the hub never asks the runner machine.
    await sendJobsInventory(s, !!pausedBy(s), o.env ?? process.env).catch(() => false);
  }
  return r;
}

async function startJob(s: Settings, jobId: string, o: RunOptions, interrupt: AbortSignal): Promise<RunResult> {
  const job = findJob(s, jobId);
  const rawExec = o.exec ?? realExec;
  const exec: Exec = async (cmd, opts) => {
    interrupt.throwIfAborted();
    const result = await rawExec(cmd, opts);
    interrupt.throwIfAborted();
    return result;
  };
  const env = o.env ?? process.env;
  const runId = ulid();
  const t0 = Date.now();
  const deadline = t0 + job.timeoutMin * 60_000;
  const base = { runId, record: null, delivery: null, report: null };

  const missing = job.needs.filter((n) => !s.hostCaps.includes(n));
  if (missing.length) {
    const detail = `this host lacks: ${missing.join(", ")}`;
    return { ...base, status: "skipped", outcome: "host_lacks_capability", exit: EXIT.skipped, detail };
  }
  if (o.dryRun) {
    // a follow-up dry run lists the open tasks a real run would take (read only: nothing is closed or re-run)
    let tasks: Task[] | null = null;
    if (job.kind === "followup") {
      const ledger = Ledger.open(s.stateDir);
      try {
        tasks = openTasks(ledger, s).tasks;
      } finally {
        ledger.close();
      }
    }
    const prompt =
      job.kind === "support-research"
        ? researchPrompt(s, job, {
            runId,
            deadline,
            question: o.research?.input ? readFileSync(o.research.input, "utf8") : "{}",
            at: o.research?.at ?? "",
          })
        : buildPrompt(s, job, { runId, briefing: await briefing(s, exec, s.repoDir, job.id), deadline, tasks });
    const call = { dir: s.repoDir, runId, job, prompt, maxTurns: job.maxTurns, timeoutS: job.timeoutMin * 60 };
    const command = agentCommand(s, call, { prompt: "<prompt-file>", usage: "<usage-file>" });
    const lean = leanProfileGap(s);
    const tools = `profile ${s.agent.profile ?? "(host default)"}, toolsets ${job.toolsets.join(",") || "(none)"}`;
    const issue = o.issue ? `; issue ${o.issue}` : "";
    const open = tasks ? `; ${tasks.length} open tasks (${tasks.map((t) => `${t.run.job}:${t.type}`).join(", ")})` : "";
    const detail = `prompt ${prompt.length} chars; ${tools}${issue}${open}${lean ? `; warning: ${lean}` : ""}`;
    return {
      ...base,
      status: "ok",
      outcome: "dry_run",
      exit: EXIT.ok,
      detail,
      prompt,
      command,
      steps: dryRunSteps(job),
    };
  }

  // Kill switch for every start path (scheduler, event trigger, by hand): a paused machine or product starts nothing.
  const paused = pausedBy(s);
  if (paused) return { ...base, status: "skipped", outcome: "paused", exit: EXIT.ok, detail: paused };
  // Model quota ran out on this machine: every job would fail the same way, so none starts until the pause ends.
  const quota = quotaPausedUntil(s);
  if (quota) {
    const detail = `model quota: no agent session until ${new Date(quota).toISOString()}`;
    return { ...base, status: "skipped", outcome: "quota_wait", exit: EXIT.ok, detail };
  }
  // One run per product job at a time, whoever started it (scheduler or event trigger): the second ends silently.
  // A lock older than the job's hard limit belongs to a hung run or a reused pid and is taken over.
  const release = acquireLock(s, job.id, process.pid, (job.timeoutMin + 15) * 60_000);
  if (!release) {
    const detail = "another run of this job is still going";
    return { ...base, status: "skipped", outcome: "already_running", exit: EXIT.ok, detail };
  }
  try {
    const ledger = Ledger.open(s.stateDir);
    try {
      // a resume that cannot be done is refused before any run row (a mistyped id is not a failure of the job)
      const why = o.resume ? resumeProblem(ledger, s, job, o.resume) : "";
      if (why) return { ...base, status: "failed", outcome: "runner_error", exit: EXIT.error, detail: why };
      const recovered = await recoverRuns(ledger, s, env, job.id);
      let tasks: Task[] | null = null;
      if (job.kind === "followup") {
        tasks = await followupPrep(s, ledger, exec, deadline, () => flushOutbox(ledger, s, env).catch(() => null));
        if (!tasks.length) {
          await flushOutbox(ledger, s, env).catch(() => null);
          return { ...base, status: "skipped", outcome: "nothing_to_do", exit: EXIT.ok, detail: "no open task" };
        }
      }
      const result = await locked(s, job, ledger, {
        exec,
        env,
        runId,
        t0,
        deadline,
        interrupt,
        recovered,
        leaseClock: o.leaseClock ?? realLeaseClock,
        issue: o.issue ?? null,
        tasks,
        resume: o.resume ?? null,
        research: o.research ?? null,
      });
      if (tasks) await followupSettle(s, job.id, ledger, exec, env, tasks, result, deadline);
      return result;
    } finally {
      ledger.close();
    }
  } finally {
    release();
  }
}

/**
 * How long a run waits for the product's release lock and how long it holds it once taken: a running release is
 * waited for as long as the run's own time allows (a Mac app release holds it for an hour).
 */
function releaseLockMs(job: Job, deadline: number): [waitMs: number, holdMs: number] {
  const deployS = typeof job.deploy === "object" && "run" in job.deploy ? (job.deploy.timeoutS ?? 1800) : 1800;
  const holdMs = (job.deploy ? deployS + (job.verify?.timeoutS ?? 300) + 1200 : 900) * 1000;
  const waitMs = process.env.KIT_AUTOPILOT_RELEASE_WAIT_S
    ? releaseWaitS() * 1000
    : Math.max(releaseWaitS() * 1000, Math.min(3 * 3600_000, deadline - Date.now() - 600_000));
  return [waitMs, holdMs];
}

/**
 * A precheck that exits 0 with a `KIT_RELEASE_PENDING: <why>` line says the base branch holds merged work that was
 * never released (its release failed after the merge, or it was merged by hand). A run with nothing new to commit
 * ends `no_change` before any deploy, so without this such a fix waited for the next unrelated change, or a person.
 */
export function releasePending(stdout: string): string | null {
  const why = /^KIT_RELEASE_PENDING:[ \t]*(\S.*)$/m.exec(stdout)?.[1]?.trim();
  return why ? why.slice(0, 300) : null;
}

/** A precheck's `KIT_URGENT_ISSUE: <ID>` line (`urgent-precheck.ts`): the issue the run claims first. */
export function urgentIssueOf(stdout: string): string | null {
  return /^KIT_URGENT_ISSUE:[ \t]*([A-Za-z][A-Za-z0-9_-]*-\d+)[ \t]*$/m.exec(stdout)?.[1] ?? null;
}

async function prepare(
  s: Settings,
  job: Job,
  ledger: Ledger,
  rec: RunRecord,
  {
    exec,
    interrupt,
    leaseClock,
    resume,
    issue,
  }: {
    exec: Exec;
    interrupt: AbortSignal;
    leaseClock: typeof realLeaseClock;
    resume?: boolean;
    issue?: string | null;
  },
) {
  interrupt.throwIfAborted();
  if (s.dailyBudgetUsd !== null) {
    const spent = ledger.spentSince(s.product, rec.started_at - 86400_000);
    if (spent >= s.dailyBudgetUsd)
      throw new Stop(
        "skipped",
        "over_budget",
        `$${spent.toFixed(2)} spent in 24 h, cap $${s.dailyBudgetUsd} (autopilot.dailyBudgetUsd)`,
      );
  }
  /** The precheck's `KIT_RELEASE_PENDING:` line: the base branch is merged but not released. */
  let pending: string | null = null;
  /** The precheck's `KIT_UNTRUSTED_FLAGGED:` line: outsiders' reports the guard flagged (untrusted.ts). */
  let flagged: string[] = [];
  /** The precheck's `KIT_URGENT_ISSUE:` line: the urgent issue it found worth a session (real user, under the cap). */
  let urgentIssue: string | null = null;
  // a resumed run finishes an earlier change: the precheck's input was used up by that run
  if (job.precheck && !resume) {
    const facts: Record<string, string> = { KIT_RUN_ID: rec.run_id, KIT_PRODUCT: s.product, KIT_JOB: job.id };
    if (issue) facts.KIT_ISSUE = issue;
    const check = await exec(shell(job.precheck), { cwd: s.repoDir, env: facts, timeoutS: 120 });
    if (check.code === 0 || check.code === 1) clearInfra(s, job.id); // the precheck could tell: no infra episode
    if (check.code === 1) {
      clearBusy(s, job.id); // nothing to do now: a busy start waiting for its retry has nothing to do either
      throw new Stop("skipped", "nothing_to_do", "precheck exit 1");
    }
    if (check.code === 0) {
      pending = releasePending(check.stdout);
      flagged = flaggedInput(check.stdout);
      urgentIssue = urgentIssueOf(check.stdout);
    }
    if (check.code !== 0) {
      const said = (check.stderr || check.stdout).trim().slice(-200);
      // The machine around the precheck failed (timeout, network, a 5xx of what it reads): not the job's failure
      // until it lasts INFRA_GRACE_MS; the next slot checks again (busy-retry.ts noteInfra).
      if (infraPrecheck(check.code, said)) {
        const ep = noteInfra(s, job.id);
        if (!ep.failed)
          throw new Stop(
            "skipped",
            "precheck_infra",
            `precheck exit ${check.code} (machine, not the job: ${ep.n} in a row since ${new Date(ep.first_at).toISOString().slice(11, 16)} UTC; fails after ${INFRA_GRACE_MS / 3600_000} h): ${said}`,
          );
      }
      throw new Stop("failed", "precheck_failed", `precheck exit ${check.code}: ${said}`);
    }
  }
  const hold = (job.timeoutMin + 15) * 60_000;
  const wait = leaseWaitS();
  for (const end = leaseClock.now() + wait * 1000; ; ) {
    interrupt.throwIfAborted();
    const lease = acquireLease(s, hold);
    if (lease) {
      clearBusy(s, job.id); // this start runs the job: an earlier busy start of it needs no retry any more
      return { lease, pending, flagged, urgentIssue };
    }
    if (!(leaseClock.now() < end))
      throw new Stop(
        "skipped",
        "busy",
        productLeases(s) >= s.agentShare
          ? `this product already runs ${s.agentShare} agent sessions (its share, autopilot.maxAgentRuns)`
          : `all ${s.maxAgentRuns} agent-session leases of this machine are taken (${s.agentCapFrom === "host" ? "host KIT_MAX_AGENT_RUNS" : "autopilot.maxAgentRuns; no host KIT_MAX_AGENT_RUNS"})`,
      );
    await leaseClock.sleep(Math.min(3000, wait * 1000));
  }
}

async function locked(
  s: Settings,
  job: Job,
  ledger: Ledger,
  c: {
    exec: Exec;
    env: Record<string, string | undefined>;
    runId: string;
    t0: number;
    deadline: number;
    interrupt: AbortSignal;
    recovered: boolean;
    leaseClock: typeof realLeaseClock;
    issue: string | null;
    /** Follow-up runs: the open tasks of the product's other jobs this session works on (`followup.ts`). */
    tasks?: Task[] | null;
    resume?: string | null;
    research?: RunOptions["research"];
  },
): Promise<RunResult> {
  const { exec, env, runId, t0, deadline, interrupt } = c;
  const watch = watchClient(s, env);
  /** Give unworked claims back so the issue is offered again; an older watch (no release endpoint): `blocked`. */
  const giveBack = async (run: RunRecord, ids: Iterable<string>, note: string, fallback = true) => {
    for (const id of ids) {
      const back = watch ? await watch.release(actorOf(s, run.job), id, note).catch(() => false) : false;
      if (!back && fallback) queueTransition(ledger, s, run, id, "blocked", { note });
    }
  };

  const phases: Record<string, number> = {};
  const rec: RunRecord = { ...blankRun(s, job, runId, t0), phases };
  const timed = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const start = Date.now();
    try {
      return await fn();
    } finally {
      phases[name] = (phases[name] ?? 0) + Math.round((Date.now() - start) / 1000);
    }
  };
  ledger.upsertRun(rec);

  let wt: Worktree | null = null;
  let lease: (() => void) | null = null;
  let output = "";
  let committed = false;
  /** The agent host lost the session (not the job's failure): claims go back like a quota stop. */
  let lost = false;
  const claimed = new Set<string>();
  let urgent: UrgentRun | null = null;
  /**
   * One agent session; usage is added to the run, a non-zero exit stops the run. A session whose driver lost the
   * host connection mid-turn is waited for (the turn usually goes on at the host); a turn that then ends without
   * a result gets one retry session.
   */
  const agent = async (dir: string, prompt: string, maxTurns: number, env?: Record<string, string>) => {
    let retried = false;
    for (;;) {
      const timeoutS = Math.floor((deadline - Date.now()) / 1000);
      if (timeoutS <= 0) throw new Stop("timeout", "timeout");
      const since = Date.now();
      const a = await timed("agent", () => runAgent(s, exec, { dir, runId, job, prompt, maxTurns, timeoutS, env }));
      rec.sessions += 1;
      addUsage(rec, a.usage);
      output = a.output;
      ledger.upsertRun(rec);
      const killed = a.code > 128 && a.code < 160;
      if (a.code === 0 || a.code === 124 || killed || a.quota || !a.lost) {
        settleSession(a);
        return;
      }
      const turn = await timed("agent", () =>
        awaitLostTurn(exec, dir, { since, quietS: s.agent.lostQuietS, deadline }),
      );
      if (turn === "finished") {
        output = `${a.output}\n[runner] the agent host connection was lost (exit ${a.code}); the turn went on at the host and finished (fresh result file, worktree still)`;
        ledger.upsertRun(rec);
        return;
      }
      lost = true;
      if (turn === "deadline")
        throw new Stop("timeout", "timeout", "agent host connection lost; the turn was still going at the hard stop");
      if (retried)
        throw new Stop(
          "failed",
          "agent_error",
          `agent command exit ${a.code} (agent host lost the session twice; the retry ended without a result)`,
        );
      retried = true;
      output = `${a.output}\n[runner] the agent host connection was lost (exit ${a.code}) and the turn ended without a result: one retry session`;
      prompt = LOST_RETRY_NOTE + prompt;
    }
  };
  const settleSession = (a: Awaited<ReturnType<typeof runAgent>>) => {
    if (a.code === 124) throw new Stop("timeout", "timeout");
    if (a.quota) {
      // Out of model quota is not a failure of this job: pause every agent start of the machine, report nothing.
      const until = Date.now() + s.quotaPauseMin * 60_000;
      writeAtomic(join(s.stateDir, "QUOTA"), String(until));
      const detail = `model quota (${a.quota}): agent starts paused until ${new Date(until).toISOString()}`;
      throw new Stop("skipped", "quota", detail);
    }
    // The agent host shut down under the session (SIGINT = exit 130, or its own "shutting down" notice): transient,
    // the run is started again by `autopilot retry` / the fleet queue, never a failure of the job.
    if (interruptedByHost(a.code, a.output))
      throw new Stop("skipped", "interrupted", `agent host shut down during the session (exit ${a.code})`);
    // Killed by a signal from outside (owner, host shutdown, out of memory): not the job's own failure.
    if (a.code > 128 && a.code < 160) throw new Stop("failed", "killed", `agent command killed (exit ${a.code})`);
    if (a.code !== 0) {
      lost = a.lost;
      throw new Stop(
        "failed",
        "agent_error",
        `agent command exit ${a.code}${a.lost ? " (agent host lost the session)" : ""}`,
      );
    }
  };
  /** The kill switch also holds a run that is already going, before anything leaves the machine. */
  const holdIfPaused = (step: string) => {
    const p = pausedBy(s);
    if (p) throw new Stop("skipped", "paused", `${p} appeared before ${step}; the work stays on branch ${wt?.branch}`);
  };
  /** A resumed run: the earlier run whose unmerged change this one finishes. */
  let resumed: RunRecord | null = null;
  /** Base commit the run's work started from: a red base is blamed on what landed after it. */
  let startBase = "";
  /** The product's release command refused the still unmerged change (controller hand-off exited non-zero). */
  let refused = false;
  type Tree = Awaited<ReturnType<typeof addWorktree>>;
  /** Deploy + verify with the release lock held: the product's release command (or the deploy gate), then `verify`. */
  const deployAndVerify = async (
    tree: Tree,
    prUrl: string,
    delegated: boolean,
    head: string,
    markFixed: (sha: string) => void,
  ) => {
    await timed("deploy", async () => {
      // The release and poll commands must know what they act on: the run's facts are in their environment.
      const facts = {
        KIT_RUN_ID: runId,
        KIT_PRODUCT: s.product,
        KIT_JOB: job.id,
        KIT_PR_URL: prUrl,
        KIT_COMMIT: rec.commit ?? "",
        KIT_REPO_DIR: s.repoDir,
        // The holder of the product release lock: the kit pre-push hook lets this release's own pushes through.
        KIT_RELEASE_HOLDER: String(process.pid),
        ...(delegated ? { KIT_PR_HEAD: head } : {}),
      };
      if (typeof job.deploy === "object" && "run" in job.deploy) {
        // The product's own release command replaces the deploy gate.
        if (delegated) holdIfPaused("the controller handoff");
        const own = await exec(shell(job.deploy.run), {
          cwd: tree.dir,
          env: facts,
          timeoutS: job.deploy.timeoutS ?? 1800,
        });
        output = `${own.stdout}${own.stderr}`;
        if (own.code !== 0) {
          refused = delegated;
          throw new Stop("failed", "deploy_failed", `${job.deploy.run} exit ${own.code}${exitClass(own.code)}`);
        }
        // A release the product may only make at a set time (a maintenance window with an advance notice): the
        // command booked it and says when on a `KIT_DEPLOY_SCHEDULED: <when>` line. That is the run's end, not a
        // question for the owner: outcome `scheduled`, the PR stays open, its issues stay with it.
        const later = /^KIT_DEPLOY_SCHEDULED:[ \t]*(\S.*)$/m.exec(own.stdout)?.[1]?.trim();
        if (later) throw new Stop("ok", "scheduled", later.slice(0, 200));
        if (delegated) {
          facts.KIT_COMMIT = await confirmControllerMerge(s, exec, tree.dir, own.stdout, head).catch((e: unknown) => {
            throw new Stop("failed", "deploy_failed", e instanceof Error ? e.message : String(e));
          });
          markFixed(facts.KIT_COMMIT);
        }
      } else {
        const d = await gate(s, exec, tree.dir, "deploy", typeof job.deploy === "object" ? job.deploy.platforms : []);
        if (!d.ok) {
          output = d.failure;
          throw new Stop("failed", d.needsHuman ? "human_needed" : "deploy_failed", d.reason);
        }
      }
      const v = job.verify;
      if (v?.run) {
        const done = await exec(shell(v.run), { cwd: tree.dir, env: facts, timeoutS: v.timeoutS });
        output = `${done.stdout}${done.stderr}`;
        if (done.code !== 0) throw new Stop("failed", "verify_failed", `${v.run} exit ${done.code}`);
      }
      if (v?.url && !(await healthy(v.url, v.timeoutS, interrupt)))
        throw new Stop("failed", "verify_failed", `${v.url} did not answer 2xx`);
    });
  };
  /** A verified release: search engines, issue states, the release sweep and host hooks; ends the run `released`. */
  const shipped = async (tree: Tree): Promise<never> => {
    // Search engines learn about the released pages (tracking.md rule 12); a failure here never fails the release.
    if (s.search?.submit) {
      const env = { KIT_RUN_ID: runId, KIT_PRODUCT: s.product, KIT_JOB: job.id, KIT_COMMIT: rec.commit ?? "" };
      await exec(shell(s.search.submit), { cwd: tree.dir, env, timeoutS: 600 }).catch(() => null);
    }
    rec.release = rec.commit?.slice(0, 12) || null;
    for (const id of rec.issues)
      queueTransition(ledger, s, rec, id, "released", { commit: rec.commit ?? "", release: rec.release });
    // The release also ships every earlier fix still `fixed` on Watch (merged by another job, by hand, or by a squash
    // that lost its `Fixes:` trailer): mark each one whose fix commit is in the released history.
    if (rec.commit)
      for (const f of await sweepReleased(s, exec, tree.dir, rec.commit, env, { skip: rec.issues }))
        queueTransition(ledger, s, rec, f.id, "released", {
          commit: f.commit,
          release: rec.release,
          note: `shipped by release ${rec.release} (run ${runId})`,
          force: true,
        });
    // Host release hooks (release-hooks.ts): things that must follow every release; never fail the release.
    if (rec.commit)
      for (const h of await runReleaseHooks(
        exec,
        { product: s.product, commit: rec.commit, release: rec.release ?? "", cwd: tree.dir },
        env,
      ))
        if (h.code !== 0) console.error(`release hook ${h.hook} exit ${h.code}: ${h.detail}`);
    throw new Stop("ok", "released");
  };
  try {
    if (c.resume) resumed = ledger.getRun(c.resume);
    const prep = await prepare(s, job, ledger, rec, { ...c, resume: !!resumed });
    lease = prep.lease;
    await sweepLeftovers(s, exec, (id) => ledger.isRunning(id)).catch(() => {});
    // the change lives on the branch of the run that pushed it: a resume of a failed resume looked only for the
    // resume's own branch, which never existed ("branch ... is gone"); earlier runs of the same PR come next
    const branchRuns = resumed
      ? [
          ...new Set([
            resumed.run_id,
            ...(resumed.pr_url ? ledger.prRuns(s.product, job.id, resumed.pr_url, resumed.started_at) : []),
          ]),
        ]
      : undefined;
    const tree = await timed("worktree", () => addWorktree(s, exec, job.id, runId, branchRuns));
    wt = tree;
    startBase = (await exec(["git", "merge-base", "HEAD", `origin/${s.baseBranch}`], { cwd: tree.dir })).stdout.trim();
    if (job.kind === "support-research") {
      // Read-only: the worktree sits on the released commit, the session gets the question and writes one answer
      // file. Nothing is committed, gated, pushed or merged; the worktree and its branch are dropped after.
      const r = c.research;
      if (!r?.input || !r.out) throw new Stop("failed", "runner_error", "support-research needs --input and --out");
      let at = "";
      if (r.at && /^[0-9a-f]{7,40}$/i.test(r.at)) {
        const moved = await exec(["git", "reset", "--quiet", "--hard", r.at], { cwd: tree.dir });
        if (moved.code === 0) at = r.at;
      }
      const question = readFileSync(r.input, "utf8");
      // git works for reading, but without the host's credentials: nothing can be pushed from this session
      const noPush = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false" };
      await agent(tree.dir, researchPrompt(s, job, { runId, deadline, question, at }), job.maxTurns, noPush);
      Object.assign(rec, readResult(tree.dir));
      const answer = readAnswer(tree.dir);
      if (!answer) throw new Stop("failed", "agent_error", "the session wrote no usable .autopilot/answer.json");
      writeAtomic(r.out, JSON.stringify({ ...answer, run_id: runId }));
      if (!rec.summary) rec.summary = `research answer, confidence ${answer.confidence}`;
      throw new Stop("ok", "answered", `confidence ${answer.confidence}`);
    }
    if (prep.pending && job.kind !== "followup") {
      // The base is merged but not released (KIT_RELEASE_PENDING from the precheck): ship it as it is under the
      // release lock, with no agent session, gate re-run or merge (the base was gated before it was merged).
      if (!job.deploy)
        throw new Stop(
          "failed",
          "runner_error",
          "the precheck says KIT_RELEASE_PENDING but the job has no deploy step",
        );
      rec.detail = `release of ${s.baseBranch}: ${prep.pending}`;
      const pre = await timed("preflight", () => releasePreflight(s, exec, tree.dir, job.id));
      if (!pre.ok) throw new Stop("failed", "preflight_failed", pre.reason);
      holdIfPaused("the deploy");
      const unlock = await acquireReleaseLock(s, ...releaseLockMs(job, deadline));
      if (!unlock)
        throw new Stop("failed", "deploy_failed", "another release of this product is still going (lock busy)");
      try {
        // With the lock held nothing lands on the base: release its newest commit.
        await exec(["git", "fetch", "--quiet", "origin", s.baseBranch], { cwd: tree.dir, timeoutS: 300 });
        const head = (await exec(["git", "rev-parse", `origin/${s.baseBranch}`], { cwd: tree.dir })).stdout.trim();
        const moved = head ? await exec(["git", "reset", "--quiet", "--hard", head], { cwd: tree.dir }) : null;
        if (!head || moved?.code !== 0)
          throw new Stop("failed", "runner_error", `cannot put the release worktree on origin/${s.baseBranch}`);
        rec.commit = head;
        rec.summary ||= `released ${s.baseBranch} at ${head.slice(0, 12)}: ${prep.pending}`;
        ledger.upsertRun(rec);
        await tree.handOver();
        await deployAndVerify(tree, "", false, head, () => {});
      } finally {
        unlock();
      }
      return await shipped(tree);
    }
    const issue =
      job.source === "watch-urgent" && watch && !resumed
        ? await watch.claimUrgent(actorOf(s, job.id), c.issue ?? prep.urgentIssue).catch(() => null)
        : null;
    if (issue) {
      claimed.add(issue.id);
      rec.issues = [issue.id];
      ledger.upsertRun(rec);
      // Message 1 of the incident, from the runner: a second issue of an open incident adds none (reporting.md 6).
      const start = { id: `${runId}:start`, title: issue.title || issue.id, kind: "start" };
      const owner = await reportUrgent(ledger, s, { ...start, what: `agent fixing (run ${runId})` }, { exec, env });
      urgent = { title: start.title, owner };
    }
    const brief = await briefing(s, exec, tree.dir, job.id);
    // Self-handling on: open asks belong to the follow-up job, not to the job's next run, except a leftover the
    // follow-up job handed back to this job (`handOff`).
    const asks = openAsks(ledger, s.product, job.id, Date.now() - 7 * 86400_000, s.followup).map((open) => ({
      runId: open.run_id,
      action: open.action,
    }));
    const tasks = c.tasks ?? null;
    if (resumed) {
      // the earlier run's session did the work: carry its words, issues and PR, run no agent
      rec.summary = resumed.summary;
      rec.pr_url = resumed.pr_url;
      for (const id of resumed.issues) claimed.add(id);
      rec.detail = `resumes run ${resumed.run_id}`;
    } else {
      await agent(
        tree.dir,
        buildPrompt(s, job, { runId, briefing: brief, deadline, issue, asks, tasks, flagged: prep.flagged }),
        job.maxTurns,
      );
      Object.assign(rec, readResult(tree.dir));
    }
    if (tasks) rec.followup = readFollowup(tree.dir);
    // issues closed with evidence and no code change (a run without commits still resolves them)
    for (const r of readResolve(tree.dir)) queueResolve(ledger, rec, r.id, r.note);

    let work = await collectWork(s, exec, tree.dir, job, runId);
    if (work.commits === 0)
      throw new Stop(
        "ok",
        "no_change",
        resumed ? `the change of run ${resumed.run_id} is already on ${s.baseBranch}` : "",
      );
    committed = true;
    /** A gate that ran out of budget keeps the change on its PR and parks the run for `autopilot retry`. */
    const gated = async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof GateQueued)) throw e;
        if (resumed?.pr_url) {
          await pushResumed(exec, tree, pushBudgetS(deadline));
          rec.pr_url = resumed.pr_url;
        } else if (!rec.pr_url) rec.pr_url = await openPr(s, exec, tree, job, runId, e.work, pushBudgetS(deadline));
        ledger.upsertRun(rec);
        throw new Stop("skipped", "gate_queue", e.message);
      }
    };
    if (job.gate !== "none") {
      work = await gated(() =>
        timed("gate", () => gateWithFixes(s, exec, tree.dir, job, runId, work, agent, deadline)),
      );
    }
    rec.issues = [...new Set([...claimed, ...work.issues])];
    for (const id of rec.issues) if (!claimed.has(id)) queueTransition(ledger, s, rec, id, "claimed");
    if (job.merge === "none") throw new Stop("ok", "no_merge");

    holdIfPaused("the pull request");
    // Concurrent work moved the base: rebase, and prove the combined tree again before anything is merged.
    let base = await onNewestBase(s, exec, tree.dir);
    if (base === "conflict" && job.gate !== "none") {
      // One agent session resolves a real conflict (both intents kept) before the run gives up; the gate proves it.
      await agent(tree.dir, rebasePrompt(s, job, runId), Math.ceil(job.maxTurns / 3));
      await exec(["git", "rebase", "--abort"], { cwd: tree.dir }); // a rebase the session left half done
      await collectWork(s, exec, tree.dir, job, runId); // commits what it left uncommitted
      base = await onNewestBase(s, exec, tree.dir);
      if (base === "same") base = "rebased"; // the session rebased it: the combined tree is not gated yet
    }
    if (base === "conflict")
      throw new Stop("failed", "merge_conflict", `${s.baseBranch} moved and this change no longer applies`);
    if (base === "applied") throw new Stop("ok", "no_change", `${s.baseBranch} already holds this change`);
    if (base === "rebased") work = await collectWork(s, exec, tree.dir, job, runId);
    if (base === "rebased" && job.gate !== "none")
      work = await gated(() =>
        timed("gate", () => gateWithFixes(s, exec, tree.dir, job, runId, work, agent, deadline)),
      );
    let prUrl: string;
    if (resumed?.pr_url) {
      await pushResumed(exec, tree, pushBudgetS(deadline));
      prUrl = resumed.pr_url;
    } else prUrl = await openPr(s, exec, tree, job, runId, work, pushBudgetS(deadline));
    rec.pr_url = prUrl;
    ledger.upsertRun(rec);
    for (const id of rec.issues) queueTransition(ledger, s, rec, id, "pr_open", { pr_url: prUrl });
    if (job.merge === "pr") throw new Stop("ok", "pr_open");
    // a run fed by outsiders' text (support intake): a flagged report or a change to protected paths (CI, hooks,
    // deploy, secrets, dependencies, agent instructions, auth/payment) waits on its PR for the lead's review
    const changed = (
      await exec(["git", "diff", "--name-only", `origin/${s.baseBranch}...HEAD`], { cwd: tree.dir })
    ).stdout
      .split("\n")
      .map((f) => f.trim())
      .filter(Boolean);
    const review = reviewReason(changed, job, prep.flagged);
    if (review) {
      rec.action =
        `review PR ${prUrl} (not merged automatically: ${review}); merge it only if the diff does nothing but fix the reported problem`.slice(
          0,
          600,
        );
      ledger.upsertRun(rec);
      throw new Stop("ok", "pr_open", `held for review: ${review}`.slice(0, 300));
    }

    const delegated = job.merge === "controller";
    const markFixed = (sha: string) => {
      rec.commit = sha || null;
      for (const id of rec.issues) queueTransition(ledger, s, rec, id, "fixed", { pr_url: prUrl, commit: sha });
    };
    // Release preflight before anything is merged: a machine that cannot ship (credentials, git dir ownership,
    // tools, disk, release checkout) leaves the PR open as an environment failure, not a merged change stuck unreleased.
    if (job.deploy) {
      const pre = await timed("preflight", () => releasePreflight(s, exec, tree.dir, job.id));
      if (!pre.ok) throw new Stop("failed", "preflight_failed", pre.reason);
    }
    // The forge's proof before the merge: `kit/gate-full` on the exact head (branch protection may require it). The
    // gate ran before the push, so the forge may not have it yet: a full gate on this exact tree now reuses its
    // passes (seconds) and posts the status; a head already green is not gated again.
    if (job.gate !== "none")
      await gated(() => timed("gate-status", () => ensureGateStatus(s, exec, tree.dir, job, runId, work, deadline)));
    // Merge freeze: one release of the product at a time, and no merge while one is going (another job's deploy or
    // a person's `autopilot release`): the release ships the base it fast-forwarded to, and a merge landing in the
    // middle made release tools fail on "main advanced" / "not the release commit". The lock is taken before the merge
    // and held through deploy + verify; a job that only merges holds it for the merge. Pushes to the base branch from
    // anywhere else are refused by the kit pre-push hook while it is held (hook-release-freeze.ts).
    holdIfPaused("the merge");
    const unlock = await acquireReleaseLock(s, ...releaseLockMs(job, deadline));
    if (!unlock)
      throw new Stop(
        "failed",
        job.deploy ? "deploy_failed" : "merge_failed",
        "another release of this product is still going (merge freeze; lock busy)",
      );
    try {
      // A controller ships only a head that sits on the current base. The lock wait (another release, up to hours)
      // and the re-gate let the base move after the rebase above: the controller refused ("main advanced") and the
      // finished, gated run failed deploy_failed. With the lock held nothing else lands, so rebase + gate once more.
      if (delegated) {
        const moved = await onNewestBase(s, exec, tree.dir);
        if (moved === "conflict")
          throw new Stop("failed", "merge_conflict", `${s.baseBranch} moved and this change no longer applies`);
        if (moved === "applied") throw new Stop("ok", "no_change", `${s.baseBranch} already holds this change`);
        if (moved === "rebased") {
          work = await collectWork(s, exec, tree.dir, job, runId);
          if (job.gate !== "none")
            work = await gated(() =>
              timed("gate", () => gateWithFixes(s, exec, tree.dir, job, runId, work, agent, deadline)),
            );
          await pushResumed(exec, tree, pushBudgetS(deadline));
          if (job.gate !== "none")
            await gated(() =>
              timed("gate-status", () => ensureGateStatus(s, exec, tree.dir, job, runId, work, deadline)),
            );
        }
      }
      if (!delegated) {
        holdIfPaused("the merge");
        markFixed(
          await mergePr(s, exec, tree, prUrl, job, pushBudgetS(deadline)).catch((e: unknown) => {
            // the product's validator merges it later (KIT_MERGE_QUEUED): not a failure, nothing to follow up
            if (e instanceof MergeQueued) throw new Stop("ok", "merge_queued", e.message);
            throw new Stop("failed", "merge_failed", e instanceof Error ? e.message : String(e));
          }),
        );
      }
      if (!job.deploy) throw new Stop("ok", "merged");
      // Only lessons merged: nothing a user gets, so no release and no "released" for a run that changed nothing
      // (a bug-fix run that found nothing deployed its lessons line to production and read "released").
      if (work.lessonsOnly && !delegated) throw new Stop("ok", "no_change", "only lessons merged; nothing to release");

      holdIfPaused("the deploy");
      // The agent and the gate ran as the runner: give what they wrote to the repo's owner before its release tool runs.
      await tree.handOver();
      await deployAndVerify(tree, prUrl, delegated, work.head, markFixed);
    } finally {
      unlock();
    }
    return await shipped(tree);
  } catch (e) {
    const error: unknown = interrupt.aborted ? interrupt.reason : e;
    let stop =
      error instanceof Stop
        ? error
        : new Stop("failed", "runner_error", error instanceof Error ? error.message : String(error));
    // The product's release refused the unmerged change: if the base branch alone is red (another change broke it),
    // this run is parked and resumed once the base is green, and the failure names what landed since its base.
    if (stop.outcome === "deploy_failed" && refused && !rec.commit && wt && !interrupt.aborted) {
      const red = await redBase(s, exec, job, runId, startBase).catch(() => null);
      if (red) {
        const owner = resumed?.run_id ?? runId;
        const plan = noteParked(s, job.id, owner);
        const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
        stop = plan.retry
          ? new Stop(
              "skipped",
              "base_red",
              `${red}; not this change: it waits on its PR, resumed at ${at(plan.at)} UTC (autopilot retry ${plan.busy})`,
            )
          : new Stop("failed", "base_red", `${red}; still red after ${RETRY_FOR_MS / 3600_000} h of retries`);
        output = `${output}\n[runner] ${stop.message}`;
      }
    }
    // The gate ran out of the run's budget (device lanes still queued): the change waits on its PR and the run is
    // resumed by `autopilot retry` (passes of finished steps are cached), not killed by the unit's time limit.
    if (stop.outcome === "gate_queue" && !interrupt.aborted) {
      const plan = noteParked(s, job.id, resumed?.run_id ?? runId);
      const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
      stop = plan.retry
        ? new Stop(
            "skipped",
            "gate_queue",
            `${stop.message}; the change waits on its PR, resumed at ${at(plan.at)} UTC (autopilot retry ${plan.busy})`,
          )
        : new Stop(
            "failed",
            "gate_queue",
            `${stop.message}; still no gate verdict after ${RETRY_FOR_MS / 3600_000} h of retries`,
          );
      output = `${output}\n[runner] ${stop.message}`;
    }
    if (resumed && stop.outcome !== "base_red" && stop.outcome !== "gate_queue") clearParked(s, job.id);
    // A scheduled start held by a full machine is recorded and retried later the same day (`busy-retry.ts`); an urgent
    // start keeps its own path (the trigger's pending catch-up) and the follow-up job its 15-minute schedule.
    // An agent host that shut down under the session: started again through the busy-retry path, at most
    // INTERRUPT_MAX times in a row (a session that always ends that way is a real failure, not a restart).
    if (stop.outcome === "interrupted" && !c.issue && !!job.schedule && job.kind !== "followup") {
      const n = noteInterrupted(s, job.id);
      const plan = n <= INTERRUPT_MAX ? noteBusy(s, job.id, runId) : null;
      const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
      if (!plan) clearInterrupted(s, job.id);
      stop =
        plan?.retry === true
          ? new Stop(
              "skipped",
              "interrupted",
              `${stop.message}; started again at ${at(plan.at)} UTC (autopilot retry ${n})`,
            )
          : new Stop("failed", "interrupted", `${stop.message}; interrupted ${n} times in a row: not retried again`);
      output = `${output}\n[runner] ${stop.message}`;
    }

    const retried = stop.outcome === "busy" && !c.issue && !!job.schedule && job.kind !== "followup";
    if (retried) {
      const plan = noteBusy(s, job.id, runId);
      const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
      stop = plan.retry
        ? new Stop("skipped", "busy", `${stop.message}; retry ${plan.busy} at ${at(plan.at)} UTC (autopilot retry)`)
        : new Stop(
            "failed",
            "busy",
            `${stop.message}; still no free lease after ${plan.busy} starts since ${at(plan.since)} UTC (retried every ${RETRY_EVERY_MS / 60_000} min for ${RETRY_FOR_MS / 3600_000} h)`,
          );
    }
    if (stop.outcome === "nothing_to_do" || (stop.outcome === "busy" && !retried)) {
      ledger.discardStart(runId);
      // the precheck answered: its earlier failures to answer are over (they would stay the job's newest run)
      const settled =
        stop.outcome === "nothing_to_do" && job.precheck && !interrupt.aborted
          ? settlePrecheckFailures(ledger, s, job.id, runId)
          : [];
      if ((c.recovered || settled.length) && !interrupt.aborted) {
        await flushOutbox(ledger, s, env);
        await flushReports(ledger, s, s.product, { exec, env });
      }
      return {
        runId,
        status: "skipped",
        outcome: stop.outcome,
        exit: EXIT.ok,
        detail: settled.length
          ? `${stop.message}; settled ${settled.length} earlier precheck failure(s)`
          : stop.message,
        record: null,
        delivery: null,
        report: null,
      };
    }
    rec.status = stop.status;
    rec.outcome = stop.outcome;
    rec.detail = scrub(stop.message === stop.outcome ? "" : stop.message).slice(0, 500);
    // A claimed issue this run did not fix must not stay "claimed" by a run that is over.
    // Stopped before any work (quota, pause, kill, time limit with no commit): give the claim back so the issue is
    // retried by a later run; otherwise (or with a watch too old to take it back) it is marked `blocked`.
    if (!rec.pr_url && !interrupt.aborted) {
      const note = `run ${runId} ended without a fix: ${stop.outcome}`;
      if ((GIVE_BACK.has(stop.outcome) || lost) && (!committed || stop.outcome === "quota"))
        await giveBack(rec, claimed, note);
      else for (const id of claimed) queueTransition(ledger, s, rec, id, "blocked", { note });
    }
  } finally {
    // The branch keeps everything that was committed; it is only dropped when nothing is left to look at.
    await wt
      ?.remove(
        job.kind === "support-research" || ["no_change", "merged", "released", "scheduled"].includes(rec.outcome),
      )
      .catch(() => {});
    lease?.();
  }
  rec.ended_at = Date.now();
  // The resumed run's change is merged/released (or already on the base): this run settles it.
  if (resumed && rec.status === "ok" && !ledger.getRun(`${resumed.run_id}.closed`))
    closeDecision(
      ledger,
      s,
      resumed.run_id,
      `resumed by run ${runId}: ${rec.outcome}${rec.detail ? ` (${rec.detail})` : ""}`,
    );
  const report = finishRun(ledger, s, rec, scrub(output), urgent);
  const delivery = interrupt.aborted ? null : await flushOutbox(ledger, s, env);
  if (interrupt.aborted && !rec.pr_url) await giveBack(rec, claimed, `run ${runId} interrupted`, false);
  if (!interrupt.aborted) {
    await flushReports(ledger, s, s.product, { exec, env });
    if (report.lane === "held" && !ledger.reports(s.product, 0, true).some((row) => row.id === runId))
      report.lane = "sent";
  }
  const exit = exitOf(rec.status, rec.outcome);
  return { runId, status: rec.status, outcome: rec.outcome, exit, detail: rec.detail, record: rec, delivery, report };
}

/** Why a `--resume` of run `id` by `job` is not possible, or "" when it is. */
function resumeProblem(ledger: Ledger, s: Settings, job: Job, id: string): string {
  const r = ledger.getRun(id);
  const why = !r
    ? "is not in the ledger"
    : r.product !== s.product || r.job !== job.id
      ? `belongs to ${r.product}/${r.job}`
      : !UNMERGED_FAILURES.has(r.outcome)
        ? `ended ${r.status}/${r.outcome}, nothing to resume`
        : !r.pr_url
          ? "has no pull request"
          : "";
  return why ? `--resume ${id}: the run ${why}` : "";
}

/**
 * Is the base branch red on its own? Judged in a throw-away worktree at its tip with the job's `deploy.baseCheck`
 * (default `kit gate full`, whose passes are cached per tree, so a green base costs seconds). Red: a line naming the
 * tip, the reason and the changes that landed since `since` (the run's own base), else null.
 */
async function redBase(s: Settings, exec: Exec, job: Job, runId: string, since: string): Promise<string | null> {
  await exec(["git", "fetch", "--quiet", "origin", s.baseBranch], { cwd: s.repoDir, timeoutS: 300 });
  const tip = (await exec(["git", "rev-parse", `origin/${s.baseBranch}`], { cwd: s.repoDir })).stdout.trim();
  if (!tip) return null;
  const dir = join(s.worktrees.dir, s.product, `${runId}-base`);
  const added = await exec(["git", "worktree", "add", "--quiet", "--detach", dir, tip], { cwd: s.repoDir });
  if (added.code !== 0) return null;
  try {
    if (s.warmCommand && (await exec(shell(s.warmCommand), { cwd: dir, timeoutS: 1800 })).code !== 0) return null;
    // the base check runs the same gate as the run's own tree, so it gets the same owner: a runner-owned base
    // worktree failed the owner's local gate steps (unwritable tree) and called a green base red for hours
    if (
      !(await handOverTree(s, exec, dir).then(
        () => true,
        () => false,
      ))
    )
      return null;
    const own = typeof job.deploy === "object" && "run" in job.deploy ? job.deploy.baseCheck : undefined;
    let reason = "";
    if (own) {
      const r = await exec(shell(own), { cwd: dir, timeoutS: 3600 });
      if (r.code === 0) return null;
      reason = `${own} exit ${r.code}`;
    } else {
      const g = await gate(s, exec, dir, "full", []);
      // no verdict (queue full, machine dropped) says nothing about the base: never call it red on that
      if (g.ok || g.timedOut) return null;
      reason = g.reason;
    }
    const log = since
      ? (await exec(["git", "log", "--first-parent", "--format=%s", `${since}..${tip}`], { cwd: s.repoDir })).stdout
      : "";
    const landed = log
      .split("\n")
      .filter(Boolean)
      .map((x) => /\(#\d+\)\s*$/.exec(x)?.[0].slice(1, -1) ?? x.slice(0, 60));
    const blame = landed.length ? `; landed since this run's base: ${landed.slice(0, 8).join(", ")}` : "";
    return `${s.baseBranch} is red without this change at ${tip.slice(0, 12)} (${reason.slice(0, 160)})${blame}`;
  } finally {
    await exec(["git", "worktree", "remove", "--force", dir], { cwd: s.repoDir });
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run the gate; on failure give a fresh agent session the failing part and try again, at most twice. */
async function gateWithFixes(
  s: Settings,
  exec: Exec,
  dir: string,
  job: Job,
  runId: string,
  first: Work,
  agent: (dir: string, prompt: string, maxTurns: number) => Promise<void>,
  deadline: number,
): Promise<Work> {
  const name = job.gate === "fast" ? "fast" : "full";
  let work = first;
  let regenerated = false;
  for (let round = 0; ; round++) {
    const url = runPageUrl(s, job.id, runId);
    let g = await gate(s, exec, dir, name, [], url ? { KIT_GATE_STATUS_URL: url } : undefined, {
      base: `origin/${s.baseBranch}`,
      timeoutS: gateBudgetS(job, deadline),
    });
    if (g.timedOut) throw new GateQueued(work, g.reason);
    if (g.ok) {
      // A green gate must leave the committed tree as it found it: a step that rewrites a tracked file (generated
      // types, a formatter) made the release's own checkout dirty and the release refused it, and a dirty worktree
      // made the rebase onto a moved base fail as a false merge_conflict. Commit what the gate regenerated once and
      // prove that tree; a gate that rewrites files again is not deterministic and goes to a fix round.
      const changed = await trackedChanges(exec, dir);
      if (!changed.length) return work;
      if (!regenerated) {
        regenerated = true;
        await exec(["git", "add", "-u"], { cwd: dir });
        const msg = `autopilot(${job.id}): files the gate regenerated (${changed.slice(0, 5).join(", ")})`;
        await exec(["git", "commit", "--quiet", "-m", msg], { cwd: dir });
        work = await collectWork(s, exec, dir, job, runId);
        round--;
        continue;
      }
      g = {
        ok: false,
        needsHuman: false,
        reason: `gate ${name} passed but rewrote tracked files again: ${changed.slice(0, 5).join(", ")}`,
        failure:
          `The gate passes but changes committed files every time it runs: ${changed.join(", ")}. ` +
          "Make the generating step deterministic (or write its output outside the tracked tree), commit the result.",
      };
    }
    if (g.needsHuman) throw new Stop("failed", "human_needed", g.reason);
    if (round >= MAX_FIX_ROUNDS) throw new Stop("failed", "gate_failed", g.reason);
    await agent(dir, fixPrompt(s, job, name, round + 1, g.failure), Math.ceil(job.maxTurns / 3));
    work = await collectWork(s, exec, dir, job, runId);
  }
}

/**
 * Make sure the PR head carries a green `kit/gate-full` before the merge. Unreadable status (no forge or login):
 * nothing to do. Green on this sha: reuse it. Otherwise run `kit gate full` here (pushed now, so the gate posts the
 * status itself; passes of this tree come from the cache); a red gate stops the run like any gate failure.
 */
async function ensureGateStatus(
  s: Settings,
  exec: Exec,
  dir: string,
  job: Job,
  runId: string,
  work: Work,
  deadline: number,
): Promise<void> {
  const head = (await exec(["git", "rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
  if (!head) return;
  const state = await gateStatus(s, exec, dir, head);
  if (state === null || state === "success") return;
  const url = runPageUrl(s, job.id, runId);
  const g = await gate(
    s,
    exec,
    dir,
    "full",
    [],
    { KIT_GATE_STATUS: "1", ...(url ? { KIT_GATE_STATUS_URL: url } : {}) },
    { base: `origin/${s.baseBranch}`, timeoutS: gateBudgetS(job, deadline) },
  );
  if (g.timedOut) throw new GateQueued(work, g.reason);
  if (g.needsHuman) throw new Stop("failed", "human_needed", g.reason);
  if (!g.ok) throw new Stop("failed", "gate_failed", g.reason);
  // A product on an older kit gates without posting: the gate just passed on this exact head, so post it from here.
  if ((await gateStatus(s, exec, dir, head)) !== "success")
    await postGateStatus(s, exec, dir, head, `gate full passed (autopilot ${job.id} run ${runId})`, url);
}

/** Tracked files with uncommitted changes (untracked build output does not count). */
async function trackedChanges(exec: Exec, dir: string): Promise<string[]> {
  const r = await exec(["git", "status", "--porcelain", "--untracked-files=no"], { cwd: dir });
  if (r.code !== 0) return [];
  return r.stdout
    .split("\n")
    .map((l) => l.slice(3).trim())
    .filter(Boolean);
}

const isRelease = (s: Settings, id: string) => s.jobs.some((j) => j.id === id && j.kind === "release");

/** Seconds a re-run of `jobId` may take: its own limit plus the lock grace, as the scheduler's unit allows. */
const rerunBudgetS = (s: Settings, jobId: string) => {
  const j = s.jobs.find((x) => x.id === jobId);
  return j ? j.timeoutMin * 60 + 900 : 0;
};

/**
 * Follow-up job, before its agent session: settle what a newer run made history, re-run each job with an
 * environmental failure once (no agent session), and return the tasks left for the session.
 */
async function followupPrep(
  s: Settings,
  ledger: Ledger,
  exec: Exec,
  deadline: number,
  flush: () => Promise<unknown>,
): Promise<Task[]> {
  const { tasks, superseded, digest } = openTasks(ledger, s);
  for (const r of superseded) closeOrSkip(ledger, s, r.run_id, `a newer run of ${r.job} tried again`);
  // fixes and asks of jobs that act on no real signal are the owner's digest, never an agent session (rule 18)
  for (const t of digest) toDigest(ledger, s, t);
  if (superseded.length || digest.length) await flush();
  const retries = tasks.filter((t) => t.type === "retry");
  for (const jobId of [...new Set(retries.map((t) => t.run.job))]) {
    const mine = retries.filter((t) => t.run.job === jobId);
    const budget = rerunBudgetS(s, jobId);
    if (!budget) {
      for (const t of mine) settle(ledger, s, t, `job ${jobId} is no longer configured`);
      continue;
    }
    // not enough time left in this follow-up run: the next one re-runs it
    if (Date.now() + budget * 1000 > deadline) continue;
    // a change already shipped is settled from history; one still on its open PR is resumed, not re-done
    const left: Task[] = [];
    for (const t of mine) if (!(await finishByPr(s, ledger, exec, process.env, t, "follow-up retry"))) left.push(t);
    if (!left.length) {
      await flush();
      continue;
    }
    const r = await rerunJob(s, exec, jobId, budget);
    // closed only on proof: the re-run passed; else the task stays a failure of its job (one attempt, no loop)
    for (const t of left)
      if (rerunProves(r, t.run)) settle(ledger, s, t, `follow-up re-ran ${jobId} once: ${rerunText(jobId, r)}`);
      else markUnsettled(ledger, s, t, `still failing: ${rerunText(jobId, r)}${r.tail ? `: ${r.tail}` : ""}`);
    await flush(); // before the next re-run or the agent session, not at the end of the follow-up run
  }
  return tasks.filter((t) => t.type !== "retry");
}

/**
 * A failed task whose change is a PR: settled when history proves it shipped (merged, and released when its job
 * deploys); resumed (`run --resume`) when the change still waits on its open PR, and settled only if that resume
 * ends ok. False = neither applies: the caller re-runs the job as before.
 */
async function finishByPr(
  s: Settings,
  ledger: Ledger,
  exec: Exec,
  env: Record<string, string | undefined>,
  t: Task,
  note: string,
): Promise<boolean> {
  const job = s.jobs.find((j) => j.id === t.run.job);
  if (!job || !t.run.pr_url) return false;
  const shipped = await shippedProof(s, exec, ledger, t.run, !!job.deploy);
  if (shipped) {
    settle(ledger, s, t, `${note}; verified: ${shipped}`);
    return true;
  }
  if (!UNMERGED_FAILURES.has(t.run.outcome) || (await prOf(s, exec, t.run.pr_url))?.state !== "open") return false;
  const budget = rerunBudgetS(s, job.id);
  if (!budget) return false;
  const r = await rerunJob(s, exec, job.id, budget, env, t.run.run_id);
  if (r.code === 0 && r.status === "ok")
    settle(ledger, s, t, `${note}; verified: resumed its PR: ${rerunText(job.id, r)}`);
  else markUnsettled(ledger, s, t, `${note}: resuming its PR ${rerunText(job.id, r)}${r.tail ? `: ${r.tail}` : ""}`);
  return true;
}

function closeOrSkip(ledger: Ledger, s: Settings, runId: string, note: string) {
  const r = ledger.getRun(runId);
  if (r) closeDecision(ledger, s, runId, note);
}

/**
 * Follow-up job, after its run: a task the session settled (result.json `done`, or no `action` left) is closed; one
 * it could not settle gets its `.unsettled` row (the hub shows that job failing), unless what is left is an owner
 * ask (the follow-up run itself is then `needs you`). A held run (quota, pause, busy) leaves every task open. Then
 * the jobs named in `rerun` run again through the product's own runner.
 * A FAILED run is never closed on the session's word: its fix is proven by re-running the failing job (or the release
 * job it was handed to) and the task is closed only when that re-run passes; otherwise it gets its `.unsettled` row
 * with the re-run's result (a blog run was "fixed" and closed, the next run failed the same way).
 */
async function followupSettle(
  s: Settings,
  jobId: string,
  ledger: Ledger,
  exec: Exec,
  env: Record<string, string | undefined>,
  tasks: Task[],
  result: RunResult,
  deadline: number,
): Promise<void> {
  const rec = result.record;
  if (!rec || result.status === "skipped") return;
  const fu = rec.followup ?? { done: null, rerun: [] };
  const ok = result.status === "ok";
  const owner = askOf(rec) === "owner";
  const handed: string[] = [];
  /** failed tasks the session called done (or handed to a release job): closed only once `job` re-ran and passed */
  const prove: { task: Task; job: string; note: string }[] = [];
  for (const t of tasks) {
    const done = ok && (fu.done ? fu.done.includes(t.run.run_id) : !rec.action);
    // A leftover that is only a release: the product's release job does it (its lock, gates), not `.unsettled`
    // (a fix that only needed the iOS release showed the job failing on the hub).
    const release = done || owner ? null : releaseJobFor(s, t, rec.action || rec.detail || "");
    const failed = t.type !== "operator";
    if (done && failed) {
      const named = fu.rerun.map((n) => resolveJobId(s, n)).find((id) => id && id !== t.run.job && isRelease(s, id));
      prove.push({ task: t, job: named ?? t.run.job, note: `done by ${jobId} run ${rec.run_id}` });
    } else if (done) settle(ledger, s, t, `done by ${jobId} run ${rec.run_id}${rec.summary ? `: ${rec.summary}` : ""}`);
    else if (owner) settle(ledger, s, t, `waits for the owner: ${jobId} run ${rec.run_id} (needs you)`);
    else if (release && failed) {
      handed.push(release);
      prove.push({ task: t, job: release, note: `handed to ${release} by ${jobId} run ${rec.run_id}` });
    } else if (release) {
      handed.push(release);
      settle(ledger, s, t, `handed to ${release}: ${jobId} run ${rec.run_id} fixed it, the release job ships it`);
    } else {
      const note = `still open after ${jobId} run ${rec.run_id} (${rec.status}/${rec.outcome}): ${rec.action || rec.detail || "not done"}`;
      // an ask the session could not finish is handed to its job's next run (a wait, not a failure); a failure
      // that is still open stays a failure of its job
      if (!failed && ok && rec.action) handOff(ledger, s, t, rec.action, note);
      else markUnsettled(ledger, s, t, note);
    }
  }
  // Deliver the closes/unsettled rows now: the re-runs below can take hours (a release), and the hub kept showing
  // settled tasks open until they ended (`.closed` rows unsent).
  await flushOutbox(ledger, s, env).catch(() => null);
  // A failed run whose change is already shipped is settled from history; one whose change waits on its open PR is
  // resumed (that PR merged and released), never left as "fix not proven" behind a re-run with nothing to do.
  const direct = [] as typeof prove;
  for (const p of prove)
    if (p.job !== p.task.run.job || !(await finishByPr(s, ledger, exec, env, p.task, p.note))) direct.push(p);
  prove.splice(0, prove.length, ...direct);
  await flushOutbox(ledger, s, env).catch(() => null);
  const rerun = [
    ...new Set([
      ...prove.map((p) => p.job),
      ...fu.rerun.map((n) => resolveJobId(s, n)).filter((id): id is string => !!id),
      ...handed,
    ]),
  ];
  const shipped = new Map<string, string | null>();
  const shippedFor = async (t: Task) => {
    if (!shipped.has(t.run.run_id)) {
      const job = s.jobs.find((j) => j.id === t.run.job);
      shipped.set(t.run.run_id, job ? await shippedProof(s, exec, ledger, t.run, !!job.deploy) : null);
    }
    return shipped.get(t.run.run_id) ?? null;
  };
  const ran = new Set<string>();
  for (const id of rerun.slice(0, 3)) {
    const budget = rerunBudgetS(s, id);
    // the host unit allows the follow-up job's limit plus 4 h for these re-runs (`kit-fleet`)
    if (Date.now() + budget * 1000 > deadline + 4 * 3600_000) break;
    const r = await rerunJob(s, exec, id, budget, env);
    ran.add(id);
    for (const p of prove.filter((x) => x.job === id)) {
      // an empty precheck proves only a re-run of the failed job itself, never a release job it was handed to
      if (rerunProves(r, id === p.task.run.job ? p.task.run : undefined))
        settle(ledger, s, p.task, `${p.note}; verified: ${rerunText(id, r)}`);
      else if (r.code === 0 && r.outcome === "nothing_to_do" && (await shippedFor(p.task)))
        settle(ledger, s, p.task, `${p.note}; verified: ${rerunText(id, r)}, ${await shippedFor(p.task)}`);
      else
        markUnsettled(
          ledger,
          s,
          p.task,
          `fix not proven (${p.note}): ${rerunText(id, r)}${r.tail ? `: ${r.tail}` : ""}`,
        );
    }
    await flushOutbox(ledger, s, env).catch(() => null);
  }
  // no time (or slot) left to re-run: the fix is unproven, so the task is not closed
  for (const p of prove.filter((x) => !ran.has(x.job)))
    markUnsettled(ledger, s, p.task, `fix not proven (${p.note}): no time left to re-run ${p.job}`);
  await flushOutbox(ledger, s, env).catch(() => null);
}
