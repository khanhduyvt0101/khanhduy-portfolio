import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  killMarked,
  releaseConfig,
  startProbe,
  tierBreaches,
  tierErrors,
  tierOf,
  waitTierALock,
} from "../../cli/src/release/tier.ts";
import { kitCommandPath, productEnv, productKitCommand, releaseUrgency } from "../../gates/src/pin.ts";
import { gateSecurity } from "../../gates/src/security/gate-check.ts";
import {
  type AgentCall,
  type AgentRun,
  agentCommand,
  awaitLostTurn,
  LOST_RETRY_NOTE,
  leanProfileGap,
  readAnswer,
  readExternal,
  readFeedback,
  readFollowup,
  readIdea,
  readResolve,
  readResult,
  runAgent,
} from "./agent.ts";
import { askOf, environmentalText } from "./asks.ts";
import { checkBriefs, makeImages, readBriefs } from "./blog-images.ts";
import { missingHero, notLiveAfter, readTask } from "./blog-week.ts";
import {
  clearBusy,
  clearInfra,
  clearInterrupted,
  clearParked,
  deferRetry,
  dueRetries,
  INFRA_GRACE_MS,
  INTERRUPT_MAX,
  noteBusy,
  noteInfra,
  noteInterrupted,
  noteParked,
  RETRY_EVERY_MS,
  RETRY_FOR_MS,
  readMarker,
} from "./busy-retry.ts";
import { addUsage, blankRun, finishRun, recoverRuns } from "./completion.ts";
import { findJob, toCron } from "./config.ts";
import { logRefused, tallyEffects } from "./effect-counts.ts";
import { carryOut, checkRequests } from "./effects.ts";
import { applySettles, checkSettles, type GivenReport } from "./feedback-settle.ts";
import { nextFiring, parseCron } from "./fleet/cron.ts";
import { fleetHold, startedPath } from "./fleet/state.ts";
import {
  bookChecks,
  handOff,
  isHeld,
  kindTrust,
  markUnsettled,
  openTasks,
  prIsOpen,
  prOf,
  releaseJobFor,
  rerunJob,
  rerunProves,
  rerunText,
  resolveJobId,
  settle,
  shippedProof,
  sweepHeld,
  type Task,
  taskTrust,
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
  pushExact,
  pushResumed,
  sweepLeftovers,
  type Work,
  type Worktree,
  warmTree,
} from "./git.ts";
import { type IdeaBudget, ideaBudget, noteIdea, opensOwnIdea } from "./ideas.ts";
import {
  actorOf,
  detailIds,
  EXTERNAL_NOTE,
  issueDetails,
  queueResolve,
  queueTransition,
  watchClient,
} from "./issues.ts";
import {
  briefingOf,
  GATE_STATUS_CONTEXT,
  type GateOutcome,
  gate,
  gateStatus,
  KIT_COMMAND_TIMEOUT_S,
  postGateStatus,
  releasePreflight,
  runPageUrl,
} from "./kit.ts";
import { noteFirstRun } from "./kit-telemetry.ts";
import { Ledger, releaseTarget } from "./ledger.ts";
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
import { flushReports, type Lane, reportSecurity, reportUrgent, type UrgentRun } from "./report.ts";
import {
  checkRequestSettles,
  holdFlagged,
  type RequestRead,
  readRequests,
  recordRequest,
  shownKeys,
} from "./requests.ts";
import { diffHazards, IMAGE_FILE, REVIEW_MAX_BYTES, reviewInBox } from "./review.ts";
import { type MergeDecision, pricingHoldOf, reviewVerdict } from "./review-paths.ts";
import { type BoxFactory, boxConfig, boxDriverCommand, makeBox, SandboxUnavailable } from "./sandbox/box.ts";
import {
  boxesKind,
  type ContainedBox,
  type ContainedFactory,
  makeContained,
  type Phase,
  type PhaseResult,
} from "./sandbox/contained.ts";
import { loadRelay, type RelayQuota, relayCredential } from "./sandbox/relay.ts";
import { claimable } from "./signal.ts";
import {
  applyEffects,
  captureGaps,
  checkEffects,
  ownReportOnly,
  prefetch,
  readEffects,
  reportSection,
  SentReplies,
  supportHosts,
} from "./support-box.ts";
import {
  acquireLease,
  acquireLock,
  acquireReleaseLock,
  pausedBy,
  productLeases,
  quotaPausedUntil,
  releaseWaitS,
} from "./trigger.ts";
import { trustedRun } from "./trust/briefing.ts";
import { canaryValues, decideMerge, type Profile, profileOf } from "./trust/decide.ts";
import { gateCompleteness, inside, treeEnv } from "./trust/env.ts";
import {
  addWorktree as addWorktreeFiles,
  type GitSnapshot,
  restoreGit,
  safeGitEnv,
  snapshotGit,
} from "./trust/git-guard.ts";
import { inputIssues, issueScope } from "./trust/issue-scope.ts";
import { lineageTrust, lowest, precheckTrust, runTrust, type Trust } from "./trust/table.ts";
import { taint, taintTrailer } from "./trust/taint.ts";
import { droppedDependency, trimClasses, trimProtected } from "./trust/trim.ts";
import { noteUnboxed } from "./trust/unboxed.ts";
import { EXIT, type Exec, type Job, type RunRecord, type RunStatus, type Settings } from "./types.ts";
import { DEFAULT_PROTECTED_PATHS, flaggedInput, protectedHits } from "./untrusted.ts";
import { onInterrupt, realExec, render, scrub, shell, ulid, writeAtomic } from "./util.ts";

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
  /** Tests only: a stand-in for the OS sandbox of reader sessions (the real one needs root on a systemd host). */
  sandbox?: BoxFactory;
  /** Tests only: a stand-in for the OS sandbox of contained runs (`sandbox/contained.ts`). */
  contained?: ContainedFactory;
  /** Tests only: the operating system the runner believes it is on (default `process.platform`). */
  platform?: string;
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
/** A job's `sandbox.prefetch`: at most this long, and this much of its output goes into the prompt. */
const PREFETCH_TIMEOUT_S = 300;
const PREFETCH_MAX = 64_000;
/** How long a start waits for a free agent-session lease before it ends `skipped / busy`. */
const leaseWaitS = () => Number(process.env.KIT_AUTOPILOT_LEASE_WAIT_S ?? 60);
const realLeaseClock = { now: Date.now, sleep: (ms: number) => Bun.sleep(ms) };
/** Outcomes after which an unworked urgent claim is given back to watch instead of marked `blocked`. */
const GIVE_BACK = new Set(["quota", "paused", "timeout", "killed", "interrupted", "prefetch_failed"]);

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
    verify: job.merge === "auto" || job.merge === "controller" || job.merge === "none" ? verify : null,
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
 * Seconds the gate of a run may take: what is left of the run's limit minus the time landing needs (push + merge), at
 * least `GATE_FLOOR_S`. Deploy and verify are not subtracted: the scheduler gives them their own time on top of
 * `timeoutMin` (`schedule` in main.ts). A gate still waiting on remote lanes after that is stopped and the run parked
 * (`gate_queue`), instead of the unit's time limit killing a finished change.
 */
export function gateBudgetS(deadline: number, now = Date.now()): number {
  return Math.max(GATE_FLOOR_S, Math.floor((deadline - now) / 1000) - LAND_RESERVE_S);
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
  return ["gate_failed", "deploy_failed", "verify_failed", "check_failed"].includes(outcome) ? EXIT.checks : EXIT.error;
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
    // the dispatcher's own claim-time checks hold here too: a paused lane/job or an open breaker is not run around
    const hold = fleetHold(s.stateDir, s.product, m.job, now);
    if (hold) {
      const kept = deferRetry(s, m, now);
      out.push({ job: m.job, outcome: `held: ${hold}${kept ? "" : " (retry window over, marker dropped)"}` });
      continue;
    }
    const r = await runJob(s, m.job, { ...o, resume: m.resume ?? null });
    // a run that ended before its lease without a word on the marker (pause, spend cap, a precheck that really fails)
    // must not leave it due for ever: held = tried again within the window, failed = the job's own failure now
    if (!m.resume && readMarker(s, m.job)?.next_at === m.next_at) {
      if (r.status === "skipped") deferRetry(s, m, now);
      else clearBusy(s, m.job);
    }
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
  // when this start happened (the `last` file below is written at the END, after a long run maybe past the next
  // slot): fleet lanes compare slots with this one (`fleet/engine.ts lastStart`)
  if (!o.dryRun) {
    try {
      const f = startedPath(s.stateDir, s.product, jobId);
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, new Date().toISOString());
    } catch {}
  }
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
    // a bug run's dry prompt carries the issue sections a real run reads (`--issue` + the briefed issues, read only)
    const dryPrompt = async (tasks: Task[] | null) => {
      const { text, ids } = await briefingOf(s, exec, s.repoDir, job.id);
      const issueDetail =
        job.kind === "bugfix"
          ? await issueDetails(
              watchClient(s, env),
              [...(o.issue ? [o.issue] : []), ...ids],
              trustedRun(runTrust(job).trust),
              env,
            )
          : null;
      return buildPrompt(s, job, { runId, briefing: text, deadline, tasks, issueDetail });
    };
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
        : await dryPrompt(tasks);
    const call = { dir: s.repoDir, runId, job, prompt, maxTurns: job.maxTurns, timeoutS: job.timeoutMin * 60 };
    const command = agentCommand(s, call, { prompt: "<prompt-file>", usage: "<usage-file>" });
    const lean = leanProfileGap(s);
    const tools = `profile ${s.agent.profile ?? "(host default)"}, toolsets ${job.toolsets.join(",") || "(none)"}`;
    const issue = o.issue ? `; issue ${o.issue}` : "";
    // the decision layer's view before any precheck (standard `security.md`): what the run reads, its profile
    const tr = runTrust(job, {
      lineage: tasks ? lineageTrust(tasks.map((t) => ({ trust: taskTrust(t) }))) : null,
    });
    const trustNote = `; trust ${tr.trust} (${tr.channels.join(",")}), profile ${profileOf(tr.trust, job)}`;
    const open = tasks ? `; ${tasks.length} open tasks (${tasks.map((t) => `${t.run.job}:${t.type}`).join(", ")})` : "";
    const detail = `prompt ${prompt.length} chars; ${tools}${trustNote}${issue}${open}${lean ? `; warning: ${lean}` : ""}`;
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
        sandbox: o.sandbox,
        contained: o.contained,
        platform: o.platform,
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
function releaseLockMs(s: Settings, job: Job, deadline: number): [waitMs: number, holdMs: number] {
  // The holder may be any job of the product: judge it by the longest hold there is, never by this job's own (a job
  // that only merges took a live release for hung after 15 min). A deploy may wait for the fleet's tier A lock first.
  const holdS = (j: Job) => {
    if (!j.deploy) return 900;
    const deployS = typeof j.deploy === "object" && "run" in j.deploy ? (j.deploy.timeoutS ?? 1800) : 1800;
    return deployS + (j.verify?.timeoutS ?? 300) + 1200 + releaseWaitS();
  };
  const holdMs = Math.max(...[job, ...s.jobs].map(holdS)) * 1000;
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

/** The detail of a run that opened no session because its input is hostile (digest: `security` line). */
/**
 * The issues a run's open PR is for: the ones it named; a run that named none and was given exactly one worked on that
 * one (its PR stays linked, so Watch does not show the issue as nobody's).
 */
const prIssues = (rec: RunRecord): string[] =>
  rec.issues.length || rec.inputs?.length !== 1 ? rec.issues : rec.inputs;

function hostileDetail(flagged: string[], resumed?: string): string {
  const what = flagged.length
    ? `the guard flagged ${flagged.slice(0, 5).join(", ")}${flagged.length > 5 ? ` (+${flagged.length - 5})` : ""} as a possible injection`
    : resumed
      ? `it resumes run ${resumed}, whose input was hostile`
      : "its input is hostile (precheck, lineage or flag)";
  return `held: decision deny session: ${what}; no session`;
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
  /** The precheck's `KIT_INPUT_TRUST:` line: it may only lower the run's trust (`trust/table.ts`). */
  let inputTrust: Trust | null = null;
  /** The precheck's `KIT_OWN_IDEA:` line: no request waits, the run may build an idea of its own (`ideas.ts`). */
  let ownIdea = false;
  /** The precheck's `KIT_INPUT_ISSUES:` / `KIT_URGENT_ISSUE:` ids: issues an untrusted run may change (rule 17). */
  let given: string[] = [];
  /** What the precheck printed: a `merge: "none"` job's own check compares the outcome with it (`ownCheck`). */
  let precheckSaid = "";
  // a resumed run finishes an earlier change: the precheck's input was used up by that run
  if (job.precheck && !resume) {
    const facts: Record<string, string> = { KIT_RUN_ID: rec.run_id, KIT_PRODUCT: s.product, KIT_JOB: job.id };
    if (issue) facts.KIT_ISSUE = issue;
    // a pinned run takes a Kit precheck (`bun kit/core/...`) from its pinned revision, not from the checkout
    const check = await exec(shell(productKitCommand(kitCommandPath(job.precheck), process.env, s.repoDir)), {
      cwd: s.repoDir,
      env: facts,
      timeoutS: 120,
    });
    if (check.code === 0 || check.code === 1) clearInfra(s, job.id); // the precheck could tell: no infra episode
    if (check.code === 1) {
      clearBusy(s, job.id); // nothing to do now: a busy start waiting for its retry has nothing to do either
      const why = /^KIT_NOTHING_WHY:[ \t]*(\S.*)$/m.exec(check.stdout)?.[1];
      throw new Stop("skipped", "nothing_to_do", `precheck exit 1${why ? `: ${why.slice(0, 300)}` : ""}`);
    }
    if (check.code === 0) {
      precheckSaid = check.stdout.trim().slice(0, 4000);
      pending = releasePending(check.stdout);
      flagged = flaggedInput(check.stdout);
      urgentIssue = urgentIssueOf(check.stdout);
      inputTrust = precheckTrust(check.stdout);
      ownIdea = !!job.ownIdeasPerWeek && opensOwnIdea(check.stdout);
      given = [...inputIssues(check.stdout), ...(urgentIssue ? [urgentIssue] : [])];
      // hostile input opens no session (security.md rule 2): decided here, before the lease, so a busy machine never
      // turns it into a retry that no longer sees the flag (the precheck already moved the flagged input away)
      if (flagged.length || inputTrust === "hostile") {
        rec.trust = "hostile";
        throw new Stop("skipped", "hostile_input", hostileDetail(flagged));
      }
      // one open PR and two sessions a week per issue (autopilot.md rule 18), whatever precheck named them
      if (given.length) {
        const { open, held } = await claimable(s.stateDir, s.product, given, prIsOpen(s, exec));
        if (!open.length) {
          clearBusy(s, job.id);
          throw new Stop(
            "skipped",
            "nothing_to_do",
            held
              .map((h) => `${h.id}: ${h.why}`)
              .join("; ")
              .slice(0, 300),
          );
        }
        given = open;
        if (urgentIssue && !open.includes(urgentIssue)) urgentIssue = null;
      }
    }
    if (check.code !== 0) {
      const said = (check.stderr || check.stdout).trim().slice(-200);
      // The machine around the precheck failed (timeout, network, a 5xx of what it reads): not the job's failure
      // until it lasts INFRA_GRACE_MS; the next slot checks again (busy-retry.ts noteInfra).
      if (infraPrecheck(check.code, said)) {
        const ep = noteInfra(s, job.id);
        // a job whose next slot is far away (weekly) is started again by `autopilot retry`, not a week later
        const next = job.schedule ? nextFiring(parseCron(toCron(job.schedule)), Date.now()) : null;
        if (job.schedule && !issue && (next === null || next - Date.now() > RETRY_FOR_MS))
          noteBusy(s, job.id, rec.run_id);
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
      return { lease, pending, flagged, urgentIssue, inputTrust, ownIdea, given, precheckSaid };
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
    sandbox?: BoxFactory;
    contained?: ContainedFactory;
    platform?: string | undefined;
  },
): Promise<RunResult> {
  const { exec: rawExec, env, runId, t0, deadline, interrupt } = c;
  /**
   * Decision layer (standard `security.md` rule 9): once the run's trust is below operator, every command the runner
   * starts inside its worktree (gate, git hooks, installs) runs code the session could write, so it gets the
   * allow-listed environment only. Commands that need the runner's credentials (PR, gate status, second check) run
   * outside the worktree. The agent session itself is not routed here.
   */
  let tainted = false;
  /** Watch issue ids the run named outside its input (rule 17): kept in its detail whatever ends the run. */
  let droppedNote = "";
  const treeDir = join(s.worktrees.dir, s.product, runId);
  // every command of the run (and the git it starts) gets the safe git settings (`trust/git-guard.ts`)
  const safeGit = safeGitEnv(process.env);
  /** git control files of an untrusted run as they were before its worktree, put back before git runs (rule 11). */
  let gitSnap: GitSnapshot | null = null;
  /** What was put back, for the run file. */
  const gitNotes: string[] = [];
  /** Classes of what a contained run's `collect` dropped (rule 18; for the PR body and detail: never the paths). */
  const trimmed: string[] = [];
  const guardGit = (afterSession = false) => {
    const now = gitSnap ? restoreGit(gitSnap, afterSession) : [];
    if (now.length)
      gitNotes.push(`[runner] git control files changed in the worktree were restored: ${now.join(", ")}`);
  };
  /**
   * The job's `sandbox.prefetch` (standard `security.md` rule 20): run by the runner in the main checkout with its own
   * environment before the first session, so a boxed session gets what it needs from credentialed APIs and host files
   * as data in its prompt, never the credential. Any exit but 0 ends the run: a session never starts on missing data.
   */
  const readPrefetch = async (command: string): Promise<string> => {
    const facts = { KIT_RUN_ID: runId, KIT_PRODUCT: s.product, KIT_JOB: job.id };
    const left = Math.floor((deadline - Date.now()) / 1000);
    if (left <= 0) throw new Stop("timeout", "timeout");
    // reap: a background child of the command never outlives it with the runner's environment
    const r = await timed("prefetch", () =>
      rawExec(shell(productKitCommand(command, process.env, s.repoDir)), {
        cwd: s.repoDir,
        env: { ...safeGit, ...facts },
        timeoutS: Math.min(PREFETCH_TIMEOUT_S, left),
        reap: true,
      }),
    );
    // the run file gets the exit and the redacted end of stderr only (stdout may hold private data)
    if (r.code !== 0)
      throw new Stop(
        "failed",
        "prefetch_failed",
        `sandbox.prefetch exit ${r.code}: ${scrub(r.stderr).trim().slice(-200)}; no session`,
      );
    // the runner's own secrets and credential shapes never reach the session, redacted before the cut
    const out = scrub(r.stdout).trim();
    return out.length > PREFETCH_MAX
      ? `${out.slice(0, PREFETCH_MAX)}\n[prefetch output cut at ${PREFETCH_MAX} chars]`
      : out;
  };
  const exec: Exec = (cmd, o = {}) => {
    if (!tainted) return rawExec(cmd, { ...o, env: { ...safeGit, ...o.env } });
    guardGit();
    // in the worktree, or acting on it (`worktree add <tree>` runs its post-checkout hook there)
    return (o.cwd && inside(o.cwd, treeDir)) || cmd.some((a) => inside(a, treeDir))
      ? rawExec(cmd, {
          ...o,
          // what a child would inherit (`realExec`), filtered; no forge login here: the runner posts the gate status,
          // and a full verdict must still cover the change (not the push hook's fast pre-check: gateCompleteness)
          env: treeEnv(process.env, s.security.treeEnv, {
            ...o.env,
            KIT_GATE_STATUS: "0",
            KIT_GATE_REQUIRE_COMPLETE: gateCompleteness(o.env),
            ...safeGitEnv({}),
          }),
          cleanEnv: true,
        })
      : rawExec(cmd, { ...o, env: { ...safeGit, ...o.env } });
  };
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
  /** The work session's `.autopilot/effects.json` (security.md rule 21), read once right after it: null = none. */
  let requested: unknown = null;
  /** The work session's result.json `feedback` and the reports its briefing gave it (`feedback-settle.ts`). */
  let settles: { raw: unknown; given: GivenReport[] } | null = null;
  /** Requests of its named sources the guard flagged in this run: named in the report, never shown to the session. */
  let heldRequests: string[] = [];
  /** The requests of the job's named sources this run was shown, and what its result says of them (`requests.ts`). */
  let wishes: { raw: unknown; shown: string[] } | null = null;
  /** Own-idea budget at the start (null = this run may build none) and the idea its session named (`ideas.ts`). */
  let ideas: IdeaBudget | null = null;
  let idea: string | null = null;
  const ideaState = {
    stateDir: s.stateDir,
    product: s.product,
    limit: job.ownIdeasPerWeek ?? 0,
    timezone: s.report.timezone,
  };
  let committed = false;
  /** The agent host lost the session (not the job's failure): claims go back like a quota stop. */
  let lost = false;
  const claimed = new Set<string>();
  /** Issues the session left open as an outside cause without a failed user action (`readExternal`): id -> proof. */
  const external = new Map<string, string>();
  let urgent: UrgentRun | null = null;
  /** Capability profile of this run (`trust/decide.ts`), set from its trust before the first session. */
  let runProfile: Profile = profileOf(lowest(rec.trust || "untrusted"), job);
  /**
   * A contained run (standard `security.md` rule 13; not a kind in the host lever `KIT_CONTAINED_UNBOXED`): every phase
   * that runs what the session wrote (the session and its fix rounds, the gate, a rebase) runs in a fresh OS box made
   * from an exact commit; the host worktree stays on the base and the run branch is a ref the runner moves to what a
   * box brought back. Nothing session-written is checked out, hooked or run outside a box.
   */
  let boxing = false;
  let cbox: ContainedBox | null = null;
  /** The run branch's commit in the runner's repository. */
  let boxHead = "";
  /** The forge branch's commit as last pushed ("" = not there yet): the lease of the next push. */
  let pushedHead = "";
  /** The head the in-box full gate last passed on. */
  let boxGated = "";
  /**
   * A controller job's boxed gate that left only the base's `security.hostSteps` (security.md rule 13): the head it
   * was for and those step ids. Its controller runs them on the decided head; the runner posts no `kit/gate-full` then.
   */
  let hostLeft: { head: string; steps: string[] } | null = null;
  /** The base the host worktree (and so every box's dependencies) is on. */
  let hostBase = "";
  /** The runner's git identity for commits made in a box (never a credential). */
  let ident: Record<string, string> = {};
  const branchRef = () => `refs/heads/${wt?.branch ?? ""}`;
  const baseTip = async () =>
    (
      await exec(["git", "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${s.baseBranch}`], { cwd: s.repoDir })
    ).stdout.trim();
  /** One phase in a fresh box; the run branch follows what it brought back. */
  const boxPhase = async (ph: Omit<Phase, "base"> & { base?: string; keep?: boolean }) => {
    if (!cbox) throw new Stop("failed", "runner_error", "no sandbox for a boxed run");
    let r: PhaseResult;
    try {
      r = await cbox.phase({ ...ph, base: ph.base ?? (await baseTip()), env: { ...ph.env, ...ident } });
    } catch (e) {
      if (e instanceof SandboxUnavailable)
        throw new Stop("failed", "sandbox_unavailable", `${e.message.slice(0, 300)}; nothing ran outside the box`);
      if (e instanceof Stop) throw e;
      throw new Stop("failed", "agent_error", `the box's work was refused: ${e instanceof Error ? e.message : e}`);
    }
    if (r.head !== boxHead && !ph.keep) {
      const moved = await exec(["git", "update-ref", branchRef(), r.head], { cwd: s.repoDir });
      if (moved.code !== 0) throw new Stop("failed", "runner_error", `cannot move ${branchRef()} to the box's work`);
      boxHead = r.head;
    }
    return r;
  };
  /** Runner-made blog images (`blog-images.ts`, blog.md rule 10): checked brief -> images committed on the branch. */
  const runnerImages = async (raw: unknown): Promise<string[]> => {
    if (raw === null || !s.blogImageCommand) return [];
    const canaries = canaryValues(s.security.canaryFiles);
    const checked = checkBriefs(raw, {
      dirs: s.blogImageDirs,
      canaries: canaries.values,
      canaryMissing: canaries.missing,
    });
    const lines = checked.refused.map((r) => `[images] decision deny: ${r}`);
    if (checked.attack) {
      await reportSecurity(
        ledger,
        s,
        { id: `${runId}:images`, kind: "canary", what: `${job.id} run ${runId}: a canary value in the image brief` },
        { exec, env },
      ).catch(() => false);
      return lines;
    }
    try {
      const made = await makeImages({
        exec: rawExec,
        repoDir: s.repoDir,
        branchRef: branchRef(),
        head: boxHead,
        base: `refs/remotes/origin/${s.baseBranch}`,
        jobId: job.id,
        runId,
        product: s.product,
        stateDir: s.stateDir,
        command: s.blogImageCommand,
        briefs: checked.ok,
        ident,
        env: Object.fromEntries(
          Object.entries({ ...env, ...safeGit }).filter((e): e is [string, string] => typeof e[1] === "string"),
        ),
        binds: s.blogImageBinds,
        deadline,
      });
      if (made.head) boxHead = made.head;
      return [...lines, ...made.lines];
    } catch (e) {
      return [...lines, `[images] none made: ${e instanceof Error ? e.name : "error"}`];
    }
  };
  /** `<state>/QUOTA.relay-<credential>`: the quota pause of the boxed sessions that spend one relay credential. */
  const relayPauseFile = () => {
    try {
      return join(s.stateDir, `QUOTA.relay-${relayCredential(loadRelay(boxConfig(s, env).relay))}`);
    } catch {
      return null; // no usable relay file: the box itself refuses to start (fail closed there)
    }
  };
  /** A boxed session does not start while its relay credential is paused for quota (the rest of the host runs on). */
  const holdForRelayQuota = () => {
    const file = relayPauseFile();
    let until = 0;
    try {
      until = file ? Number(readFileSync(file, "utf8").trim()) || 0 : 0;
    } catch {}
    if (until > Date.now())
      throw new Stop(
        "skipped",
        "quota",
        `model quota of the sandbox relay credential: no boxed session until ${new Date(until).toISOString()}`,
      );
  };
  /**
   * A boxed session's quota stop (standard `security.md` rule 10): only when the session FAILED and its relay's
   * newest upstream answer was a 429 (the box's own output never counts; a 429 the session got past is no stop). It
   * pauses only the boxed sessions on the credential that request spent: until the upstream's reset time (5 min to
   * 24 h, else `quotaPauseMin`) when the upstream said the quota is used up, else briefly (its Retry-After, 1-15 min).
   */
  const boxQuota = (a: AgentRun, q: RelayQuota | null): AgentRun => {
    if (a.code === 0 || a.code === 124 || !q) return { ...a, quota: null, lost: false };
    const now = Date.now();
    const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, now + lo), now + hi);
    const quotaUntil = q.used
      ? q.until
        ? clamp(q.until, 5 * 60_000, 24 * 3600_000)
        : now + s.quotaPauseMin * 60_000
      : clamp(q.until ?? now + 5 * 60_000, 60_000, 15 * 60_000);
    const quotaFile = join(s.stateDir, `QUOTA.relay-${q.credential}`);
    return { ...a, quota: `relay: ${q.why}`, quotaFile, quotaUntil, lost: false };
  };
  /**
   * The OS sandbox exists only on Linux with systemd (security.md rule 13). On another system (macOS, native Windows)
   * a run that needs it is skipped, not failed: nothing on this machine can be fixed to box it. Counted in the digest
   * like every skipped run; `KIT_CONTAINED_UNBOXED` is the owner's lever to run a kind unboxed instead.
   */
  const noBoxOnThisSystem = () => {
    const system = c.platform ?? process.platform;
    if (system !== "linux")
      throw new Stop(
        "skipped",
        "no_contained_host",
        `this machine is ${system}: runs of outsiders' input work only in the OS sandbox, which needs Linux with systemd (a Linux server or VM); no session`,
      );
  };
  /** A session of a boxed run: the enforcing driver in a session phase (no enforcing host = no session). */
  /** The next boxed sessions leave the run branch where it is (their work is dropped). */
  let keepHead = false;
  const boxedSession = async (call: Omit<AgentCall, "dir">) => {
    const command = s.agent.contained;
    // the job's public hosts (security.md rule 15) are for its first session only: a fix round works on gate output
    // (a resumed run has no work session: its first session is a fix or conflict round, which gets neither)
    const work = rec.sessions === 0 && !resumed;
    const hosts = work ? job.sandbox.hosts : [];
    // and so are its credentialed services (rule 22), with the run's canaries for the relay's outbound scan
    const services = work ? job.sandbox.services : {};
    noBoxOnThisSystem();
    if (!command)
      throw new Stop(
        "skipped",
        "no_contained_host",
        `a contained ${job.kind} run on this host runs only in the OS sandbox on an enforcing agent host (agent.contained / host KIT_AGENT_CONTAINED); no session`,
      );
    holdForRelayQuota();
    const run: Exec = async (cmd, opts = {}) => {
      const r = await boxPhase({
        kind: "session",
        head: boxHead,
        command: cmd.at(-1) ?? "",
        env: opts.env,
        timeoutS: opts.timeoutS ?? 3600,
        stdin: opts.stdin,
        prompt: call.prompt,
        commit: { what: "all", message: `autopilot(${job.id}): uncommitted work of run ${runId}` },
        hosts,
        services,
        canaries: Object.keys(services).length ? canaryValues(s.security.canaryFiles) : undefined,
        // a boxed support session's commits are dropped (security.md rule 16): each one starts at the same commit
        keep: keepHead,
      });
      return { code: r.code, stdout: r.stdout, stderr: r.stderr };
    };
    // a job with public hosts gets the driver's web tools too (`{toolsets}`; the box limits where they reach)
    const own = hosts.length ? { ...job, toolsets: [...new Set([...job.toolsets, "web"])] } : job;
    const a = await runAgent({ ...s, agent: { ...s.agent, command: boxDriverCommand(command) } }, run, {
      ...call,
      job: own,
      dir: wt?.dir ?? treeDir,
    });
    return boxQuota(a, cbox?.quota() ?? null);
  };
  /**
   * One agent session; usage is added to the run, a non-zero exit stops the run. A session whose driver lost the
   * host connection mid-turn is waited for (the turn usually goes on at the host); a turn that then ends without
   * a result gets one retry session.
   */
  /**
   * A reader session runs only in the OS sandbox (`sandbox/box.ts`, standard `security.md` rule 10) on the enforcing
   * agent host: no enforcing host = `skipped/no_contained_host`, a box that cannot be set up = `failed/
   * sandbox_unavailable`; never an unboxed session. Its exit and output come from inside the box, so they cannot pause
   * the machine (quota = the relay saw the upstream answer 429) or ask for a second session (`lost`).
   */
  const boxed = async (dir: string, command: string | null, call: Omit<AgentCall, "dir">) => {
    noBoxOnThisSystem();
    if (!command)
      throw new Stop(
        "skipped",
        "no_contained_host",
        `a ${runProfile} session runs only on an enforcing agent host (agent.contained / host KIT_AGENT_CONTAINED); no session`,
      );
    // the box runs its own git and systemd-run with the env it names: the runner's raw exec (never the worktree's)
    const box = (c.sandbox ?? ((o) => makeBox(boxConfig(s, env), o)))({
      exec: rawExec,
      runId,
      product: s.product,
      worktree: dir,
      env,
    });
    holdForRelayQuota();
    try {
      const a = await runAgent({ ...s, agent: { ...s.agent, command: boxDriverCommand(command) } }, box.exec, {
        ...call,
        dir,
      });
      return boxQuota(a, box.quota());
    } catch (e) {
      if (e instanceof SandboxUnavailable)
        throw new Stop("failed", "sandbox_unavailable", `${e.message.slice(0, 300)}; no session`);
      throw e;
    }
  };
  const agent = async (dir: string, prompt: string, maxTurns: number, env?: Record<string, string>) => {
    let retried = false;
    for (;;) {
      const timeoutS = Math.floor((deadline - Date.now()) / 1000);
      if (timeoutS <= 0) throw new Stop("timeout", "timeout");
      const since = Date.now();
      // the run's capability profile reaches the driver (agent-hosts): it picks its sandbox/tool flags from it
      const own = { ...env, ...safeGit, KIT_RUN_PROFILE: runProfile, KIT_RUN_TRUST: rec.trust || "untrusted" };
      const call = { runId, job, prompt, maxTurns, timeoutS, env: own };
      // the session can write the shared git dir: hooks, fsmonitor, filters, remotes go back to what they were
      // before the runner runs git there again, also when the session fails (standard `security.md` rule 11)
      const a = await timed("agent", () =>
        runProfile === "reader"
          ? boxed(dir, s.agent.contained, call)
          : boxing
            ? boxedSession(call)
            : runAgent(s, rawExec, { ...call, dir }),
      ).finally(() => guardGit(true));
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
      // Out of model quota is not a failure of this job: pause every agent start of the machine (a boxed session:
      // only the boxed sessions on its relay credential), report nothing.
      const until = a.quotaUntil ?? Date.now() + s.quotaPauseMin * 60_000;
      writeAtomic(a.quotaFile ?? join(s.stateDir, "QUOTA"), String(until));
      const who = a.quotaFile ? "boxed sessions on this relay credential" : "agent starts";
      const detail = `model quota (${a.quota}): ${who} paused until ${new Date(until).toISOString()}`;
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
    /** Tier A: the fleet-wide one-change-at-a-time lock, released when the deploy step ends. */
    const tierLock: { release: (() => void) | null } = { release: null };
    try {
      await timed("deploy", async () => {
        // The release and poll commands must know what they act on: the run's facts are in their environment.
        const facts = {
          KIT_RUN_ID: runId,
          KIT_PRODUCT: s.product,
          KIT_JOB: job.id,
          KIT_PR_URL: prUrl,
          KIT_COMMIT: rec.commit ?? "",
          KIT_REPO_DIR: s.repoDir,
          // The last commit released from this machine: what to deploy is the difference from it, never from the
          // release checkout's previous HEAD (from-main-checkout.sh prefers it for KIT_RELEASE_FROM).
          // Per release path (`releaseTarget`): an app release's commit never stands for what the web release shipped.
          KIT_LAST_DEPLOYED: ledger.lastDeployed(s.product, releaseTarget(job.deploy)) ?? "",
          // The holder of the product release lock: the kit pre-push hook lets this release's own pushes through.
          KIT_RELEASE_HOLDER: String(process.pid),
          ...(delegated ? { KIT_PR_HEAD: head } : {}),
          // gate steps the box left to the controller (security.md rule 13): it runs them on this head before it merges
          ...(delegated && hostLeft?.head === head ? { KIT_HOST_STEPS: hostLeft.steps.join(",") } : {}),
        };
        /** Journal row of a release under the result contract (closed after verify; left open = hold). */
        let journal = "";
        /** The counted outcome and kept result of that release, recorded when the row closes. */
        let counted = { outcome: "released", result: "" };
        // A hold (an unknown release outcome, by `kit release` or a runner run) blocks every release of the product until
        // `kit release reconcile`; under the release lock any unsettled row is one (open rows belong to dead writers).
        const held = ledger.unsettledReleases(s.product);
        if (held.length)
          throw new Stop(
            "failed",
            "human_needed",
            `product on hold since ${new Date(held[0]?.opened_at ?? 0).toISOString()} (${held[0]?.run_id}): kit release reconcile`,
          );
        if (typeof job.deploy === "object" && "run" in job.deploy) {
          // The product's own release command replaces the deploy gate.
          if (delegated) holdIfPaused("the controller handoff");
          // A T2 command with a `reason` runs under the release contract of `kit release` (release-contract.md rule 7):
          // a hold blocks it, a journal row is written before it mutates, and its exit counts only with `$KIT_RESULT`
          // evidence; anything else holds the product for a person (nobody rolls back a second time).
          const contract = !!job.deploy.reason?.trim();
          // The result contract lives in the rollout module, which a platform install does not have: loaded only when
          // a job releases under it (install-shape.test.ts keeps the runner's static imports inside platformModules).
          const { cleanResult, judge, parseResult } = contract
            ? await import("../../cli/src/release/result.ts").catch(() => {
                throw new Stop(
                  "failed",
                  "deploy_failed",
                  "release contract (kit rollout module) is not installed (env)",
                );
              })
            : ({} as typeof import("../../cli/src/release/result.ts"));
          // Production downtime tier (release-contract.md rule 8): tier A runs the same checks as `kit release run`.
          const rel = await releaseConfig(s.repoDir);
          const tier = tierOf(rel);
          if (tier === "A") {
            const bad = [
              ...(contract ? [] : ["tier A needs deploy.reason (the release contract)"]),
              ...tierErrors(tier, rel, job.verify?.url),
            ];
            if (bad.length)
              throw new Stop("failed", "deploy_failed", `tier A: ${bad.join("; ")}: nothing was released`);
            const alive = (pid: number) => {
              try {
                process.kill(pid, 0);
                return true;
              } catch {
                return false;
              }
            };
            // the change is merged by now: wait for the other product's release, never end merged but unreleased
            const t = await waitTierALock(s.stateDir, s.product, alive, releaseWaitS() * 1000);
            tierLock.release = t.release;
            if (!t.release)
              throw new Stop("failed", "deploy_failed", `another tier A change is going (${t.holder}) (transient)`);
            holdIfPaused("the deploy");
            for (const [name, cmd] of [
              ["rollback check", rel.rollbackCheck ?? ""],
              ["backup", rel.backup ?? ""],
            ] as const) {
              const r = await exec(shell(productKitCommand(cmd, process.env, tree.dir)), {
                cwd: tree.dir,
                env: productEnv(facts),
                timeoutS: 1800,
              });
              if (r.code !== 0)
                throw new Stop(
                  "failed",
                  "deploy_failed",
                  `tier A ${name} failed (exit ${r.code}): nothing was released`,
                );
            }
          }
          const resultDir = contract ? mkdtempSync(join(tmpdir(), "kit-release-")) : "";
          const readyDir = tier === "A" ? mkdtempSync(join(tmpdir(), "kit-ready-")) : "";
          if (contract) {
            // one row per attempt, never reused (a resumed run already has one)
            const command = job.deploy.run;
            const row = (id: string) => ({
              run_id: id,
              product: s.product,
              job: job.id,
              commit_sha: rec.commit || head,
              level: "T2",
              command,
              target: releaseTarget(job.deploy),
              host: s.host,
              pid: process.pid,
              opened_at: Date.now(),
            });
            journal = ledger.openRelease(row(runId)) ? runId : `${runId}.${Date.now().toString(36)}`;
            if (journal !== runId) ledger.openRelease(row(journal));
            Object.assign(facts, {
              KIT_RESULT: join(resultDir, "result.json"),
              KIT_TIER: tier,
              ...(tier === "A" ? { KIT_READY: join(readyDir, "ready"), KIT_RELEASE_MARK: runId } : {}),
            });
          }
          let text = "";
          let breached = false;
          const probe =
            tier === "A" && job.verify?.url
              ? startProbe(
                  job.verify.url,
                  () => existsSync(join(readyDir, "ready")),
                  () => {
                    // users down 30 s in a row: stop the command, roll back once (no second try)
                    breached = true;
                    killMarked(runId);
                  },
                )
              : null;
          const own = await exec(shell(productKitCommand(job.deploy.run, process.env, tree.dir)), {
            cwd: tree.dir,
            // the release command's builds go ahead of background work in the build queue (releaseUrgency)
            env: productEnv({ ...facts, ...releaseUrgency() }),
            timeoutS: job.deploy.timeoutS ?? 1800,
          }).finally(() => {
            if (!contract) return;
            const file = join(resultDir, "result.json");
            // a file far over the contract's limit is not even read (it counts as no result)
            // only a regular file counts (a directory or a pipe is no result and must never block the runner)
            const st = existsSync(file) ? lstatSync(file) : null;
            if (st?.isFile()) text = st.size > 128_000 ? "x".repeat(64_001) : readFileSync(file, "utf8");
            rmSync(resultDir, { recursive: true, force: true });
          });
          output = `${own.stdout}${own.stderr}`;
          let incident: string[] = [];
          if (probe) {
            if (breached)
              await exec(shell(productKitCommand(rel.rollback ?? "", process.env, tree.dir)), {
                cwd: tree.dir,
                env: productEnv(facts),
                timeoutS: 900,
              });
            incident = tierBreaches(await probe.stop(), breached);
            rmSync(readyDir, { recursive: true, force: true });
          }
          if (contract) {
            const parsed = parseResult(text);
            if (incident.length) {
              const why = `tier A incident: ${incident.join("; ")}`;
              ledger.closeRelease(journal, "hold", {
                exit_code: own.code,
                outcome: "unknown",
                detail: `hold: ${why}`,
                result: parsed.result ? JSON.stringify(cleanResult(parsed.result)) : "",
              });
              refused = delegated;
              throw new Stop("failed", "deploy_failed", `${why}: kit release reconcile`);
            }
            const v = judge(own.code === 124 ? null : own.code, parsed.result, own.code === 124);
            const result = parsed.result ? JSON.stringify(cleanResult(parsed.result)) : "";
            const why = `${v.why}${!v.counted && parsed.error ? ` (${parsed.error})` : ""}`;
            if (!v.counted) {
              ledger.closeRelease(journal, "hold", {
                exit_code: own.code,
                outcome: "unknown",
                detail: `hold: ${why}`,
                result,
              });
              refused = delegated;
              throw new Stop("failed", "deploy_failed", `hold: ${why}: kit release reconcile`);
            }
            if (v.outcome !== "released" && v.outcome !== "noop" && v.outcome !== "submitted") {
              ledger.closeRelease(journal, "closed", {
                exit_code: own.code,
                outcome: v.outcome,
                detail: v.outcome,
                result,
              });
              refused = delegated;
              if (v.outcome === "human_needed")
                throw new Stop("failed", "human_needed", parsed.result?.human?.[0]?.slice(0, 300) ?? "a human step");
              throw new Stop(
                "failed",
                "deploy_failed",
                `${job.deploy.run} exit ${own.code}${v.outcome === "unchanged" ? " (refused, nothing changed)" : exitClass(own.code)}`,
              );
            }
            // counted 0: the journal row stays open until verify has spoken
            counted = { outcome: v.outcome, result };
          }
          if (own.code !== 0) {
            refused = delegated;
            throw new Stop("failed", "deploy_failed", `${job.deploy.run} exit ${own.code}${exitClass(own.code)}`);
          }
          // A release the product may only make at a set time (a maintenance window with an advance notice): the
          // command booked it and says when on a `KIT_DEPLOY_SCHEDULED: <when>` line. That is the run's end, not a
          // question for the owner: outcome `scheduled`, the PR stays open, its issues stay with it.
          const later = /^KIT_DEPLOY_SCHEDULED:[ \t]*(\S.*)$/m.exec(own.stdout)?.[1]?.trim();
          // under the contract only a release that put nothing live may book a later one (a live result is verified)
          if (later && (!journal || counted.outcome === "noop")) {
            if (journal)
              ledger.closeRelease(journal, "closed", {
                exit_code: 0,
                outcome: "scheduled",
                detail: later.slice(0, 200),
              });
            throw new Stop("ok", "scheduled", later.slice(0, 200));
          }
          if (delegated) {
            facts.KIT_COMMIT = await confirmControllerMerge(s, exec, tree.dir, own.stdout, head).catch((e: unknown) => {
              const why = e instanceof Error ? e.message : String(e);
              if (journal)
                ledger.closeRelease(journal, "hold", {
                  exit_code: 0,
                  outcome: "unknown",
                  detail: `hold: the controller merge was not confirmed (${why.slice(0, 300)})`,
                  result: counted.result,
                });
              throw new Stop("failed", "deploy_failed", why);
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
        try {
          if (v?.run) {
            const done = await exec(shell(productKitCommand(v.run, process.env, tree.dir)), {
              cwd: tree.dir,
              env: productEnv(facts),
              timeoutS: v.timeoutS,
            });
            output = `${done.stdout}${done.stderr}`;
            if (done.code !== 0) throw new Stop("failed", "verify_failed", `${v.run} exit ${done.code}`);
          }
          if (v?.url && !(await healthy(v.url, v.timeoutS, interrupt)))
            throw new Stop("failed", "verify_failed", `${v.url} did not answer 2xx`);
        } catch (e) {
          // the command switched traffic and owns its restore: a failed verify after a counted release is a hold
          if (journal)
            ledger.closeRelease(journal, "hold", {
              exit_code: 0,
              outcome: "unknown",
              detail: `hold: verify failed after the release went live (${String(e instanceof Error ? e.message : e).slice(0, 300)})`,
              result: counted.result,
            });
          throw e;
        }
        // Critical-flow smoke (release-contract.md rule 9): a release whose result shows something went live (the
        // contract's journal row, counted `released`) is driven through its declared flows in a real browser; a
        // failing flow runs release.rollback once. Without that evidence nothing is rolled back.
        const relSmoke = (await releaseConfig(s.repoDir)) as { smoke?: { flows?: unknown[] }; rollback?: string };
        if (journal && relSmoke.smoke?.flows?.length && counted.outcome === "released") {
          const { smokeAfterRelease } = await import("../../cli/src/release/smoke.ts");
          const sm = await smokeAfterRelease(relSmoke as never, {
            env: { ...process.env, ...facts },
            evidenceDir: join(s.stateDir, "smoke", s.product),
            targets: (() => {
              try {
                return (JSON.parse(counted.result || "{}") as { targets?: unknown[] }).targets ?? [];
              } catch {
                return [];
              }
            })(),
            runRollback: async (cmd, extra) =>
              (
                await exec(shell(productKitCommand(cmd, process.env, tree.dir)), {
                  cwd: tree.dir,
                  env: productEnv({ ...facts, ...extra }),
                  timeoutS: 900,
                })
              ).code,
          });
          if (sm.failed) {
            output = `${output}\n${sm.why}`.slice(-20_000);
            ledger.closeRelease(journal, sm.restored ? "closed" : "hold", {
              exit_code: sm.restored ? 5 : 0,
              outcome: sm.restored ? "rolled_back" : "unknown",
              detail: sm.restored ? `rolled_back: ${sm.why}`.slice(0, 2000) : `hold: ${sm.why}`.slice(0, 2000),
              result: sm.restored ? restoredResult(counted.result) : counted.result,
            });
            refused = delegated;
            throw new Stop("failed", "verify_failed", sm.why.slice(0, 300));
          }
        }
        if (journal) {
          const { outcome } = counted;
          if (rec.commit && rec.commit !== head) ledger.releaseCommit(journal, rec.commit);
          ledger.closeRelease(journal, "closed", {
            exit_code: 0,
            outcome,
            detail: outcome,
            result: counted.result,
          });
        }
      });
    } finally {
      tierLock.release?.();
    }
  };
  /** What the precheck printed, for `ownCheck`. */
  let precheckSaid = "";
  /**
   * `merge: "none"`: the session did the job's work outside this branch, so only the job's own `verify` can tell
   * whether it is done; without one the run ends on the session's word. Asked for every run that would end `ok`, on
   * the host in the runner's checkout (never the session's tree). A release (`deploy`) verifies in `deployAndVerify`.
   * Returns the failure, or null; exit 75 = safe and worth starting again (`environmental`).
   */
  const ownCheck = async (): Promise<Stop | null> => {
    const v = job.verify;
    if (job.merge !== "none" || job.deploy || !v) return null;
    return timed("verify", async () => {
      if (v.run) {
        const r = await exec(shell(productKitCommand(kitCommandPath(v.run), process.env, s.repoDir)), {
          cwd: s.repoDir,
          env: { KIT_RUN_ID: runId, KIT_PRODUCT: s.product, KIT_JOB: job.id, KIT_PRECHECK_OUTPUT: precheckSaid },
          timeoutS: v.timeoutS,
        });
        const said = `${r.stdout}${r.stderr}`.trim();
        output = `${output}\n[check] ${v.run} exit ${r.code}\n${said.slice(-4000)}`;
        if (r.code !== 0)
          return new Stop("failed", "check_failed", `exit ${r.code} (${v.run.slice(0, 120)}): ${said.slice(-300)}`);
      }
      if (v.url && !(await healthy(v.url, v.timeoutS, interrupt)))
        return new Stop("failed", "check_failed", `${v.url} did not answer 2xx`);
      return null;
    });
  };
  /** A verified release: search engines, issue states, the release sweep and host hooks; ends the run `released`. */
  const shipped = async (tree: Tree): Promise<never> => {
    // Search engines learn about the released pages (tracking.md rule 12); a failure here never fails the release.
    if (s.search?.submit) {
      const env = { KIT_RUN_ID: runId, KIT_PRODUCT: s.product, KIT_JOB: job.id, KIT_COMMIT: rec.commit ?? "" };
      await exec(shell(productKitCommand(s.search.submit, process.env, tree.dir)), {
        cwd: tree.dir,
        env: productEnv(env),
        timeoutS: 600,
      }).catch(() => null);
    }
    rec.release = rec.commit?.slice(0, 12) || null;
    // what is live now: the next release diffs from it (KIT_LAST_DEPLOYED)
    if (rec.commit && /^[0-9a-f]{40}$/.test(rec.commit))
      ledger.recordReleased({
        run_id: runId,
        product: s.product,
        job: job.id,
        commit_sha: rec.commit,
        host: s.host,
        target: releaseTarget(job.deploy),
      });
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
    // The week's post is proven on the live site, never by the merge (blog.md rule 3). The release itself is closed:
    // a post that does not count fails this run and stays the next blog slot's work, it holds no other release.
    const task = job.kind === "blog" && s.blogWeekly ? readTask(s, resumed?.run_id ?? runId) : null;
    if (task && task.kind !== "refresh") {
      // the merged images.json, then the repository back to its owner (this fetch may run as another user)
      await exec(["git", "fetch", "--quiet", "origin", s.baseBranch], { cwd: s.repoDir, timeoutS: 300 });
      await tree.handOver();
      const why = await notLiveAfter(s, task, { exec, env });
      if (why) throw new Stop("failed", "verify_failed", why.slice(0, 400));
    }
    throw new Stop("ok", "released");
  };
  /**
   * A boxed support run (standard `security.md` rule 16): the runner reads the waiting reports with its own access and
   * screens every message of each thread; each report gets its own boxed session with the report as data and answers
   * through `.autopilot/effects.json`, which the runner checks against that report and carries out. Every session
   * starts at the same commit and its commits are dropped (one user's text never reaches another's session).
   */
  const supportInBox = async (dir: string, prompt: string, brief: string) => {
    const pre = await import("../../feedback/src/report/support-precheck.ts");
    const { isWaiting } = await import("../../feedback/src/report/triage.ts");
    const { screenText } = await import("../../feedback/src/report/screen.ts");
    const { missingContext } = await import("../../feedback/src/report/completeness.ts");
    const app = env.FEEDBACK_APP_ID?.trim() || s.product;
    const admin = pre.adminFrom(env);
    if (typeof admin === "string") throw new Stop("failed", "precheck_failed", `support in the sandbox: ${admin}`);
    // where the last run stopped reading (a queue held at its front never starves the rest) and the replies sent
    // per user turn (never twice, whatever ends a run): the runner's own state, never the tree
    const supportState = join(s.stateDir, "support");
    const cursorFile = join(supportState, "cursor", `${s.product}.txt`);
    let cursor: string | null = null;
    try {
      cursor = readFileSync(cursorFile, "utf8").trim().slice(0, 200) || null;
    } catch {}
    let got: Awaited<ReturnType<typeof prefetch>>;
    try {
      got = await prefetch(
        admin,
        app,
        (text) => screenText(text, env, app),
        (r) => isWaiting(r as never),
        { cursor, missing: (r) => missingContext(r as never) },
      );
    } catch (e) {
      throw new Stop("skipped", "precheck_infra", `support prefetch: ${e instanceof Error ? e.message : e}`);
    }
    if (got.last && got.last !== cursor)
      try {
        mkdirSync(dirname(cursorFile), { recursive: true });
        writeAtomic(cursorFile, `${got.last}\n`);
      } catch {}
    const sent = { replies: new SentReplies(join(supportState, "sent", s.product)), runId };
    if (got.moved.length || got.held.length)
      gitNotes.push(
        `[support] guard: ${got.moved.length} moved to needs_info (${got.moved.join(" ")}), ${got.held.length} held waiting (${got.held.join(" ")})`,
      );
    if (!got.items.length) {
      const flagged = [...got.moved, ...got.held];
      if (flagged.length) throw new Stop("skipped", "hostile_input", hostileDetail(flagged));
      throw new Stop("skipped", "nothing_to_do", "no report waits after the screen");
    }
    const hosts = supportHosts(s);
    const { values: canaries, missing: canaryMissing } = canaryValues(s.security.canaryFiles);
    // the issue ids the briefing's Watch section lists (the product's open issues): the only ones a report may be linked to
    const watch = /^## watch\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(brief)?.[1] ?? "";
    const bugs = [...new Set([...watch.matchAll(/\b[A-Z][A-Z0-9_-]{0,40}-\d{1,9}\b/g)].map((m) => m[0]))];
    const ap = join(dir, ".autopilot");
    const summaries: string[] = [];
    keepHead = true;
    try {
      for (const item of got.items) {
        // a reply to this turn is in doubt (an earlier run died or its send failed oddly): no session, a person checks
        if (sent.replies.state(item) === "pending") {
          gitNotes.push(`[support] ${item.id}: an earlier reply to this turn may have gone out: left for a person`);
          continue;
        }
        // the runner's own folder (a real folder, never a link the base committed) without the last session's files
        const st = lstatSync(ap, { throwIfNoEntry: false });
        if (st && !st.isDirectory())
          throw new Stop("failed", "base_red", ".autopilot is not a folder in this tree (a link?): no support session");
        for (const f of ["effects.json", "result.json"]) rmSync(join(ap, f), { force: true });
        await agent(dir, `${prompt}\n${reportSection(item)}\n`, job.maxTurns);
        try {
          const r = readResult(dir);
          if (r.summary) summaries.push(r.summary);
          if (r.action) rec.action = r.action;
          const checked = checkEffects(readEffects(dir), item, { hosts, canaries, canaryMissing, bugs });
          if (checked.attack)
            await reportSecurity(
              ledger,
              s,
              {
                id: `${runId}:security`,
                kind: "canary",
                what: `${job.id} run ${runId}: a canary value in the effects for ${item.id}`,
              },
              { exec, env },
            ).catch(() => false);
          gitNotes.push(...checked.refused.map((x) => `[support] decision deny effect: ${item.id}: refused ${x}`));
          const done = await applyEffects(admin, item, checked.ok, sent);
          gitNotes.push(...done.map((x) => `[support] ${x}`));
          // capture gaps: a fact the client should attach by itself (feedback `needs-info-rate` lists them by field)
          const gaps = captureGaps(done);
          if (gaps.length)
            try {
              const file = join(supportState, "capture-gaps.jsonl");
              mkdirSync(dirname(file), { recursive: true });
              const at = new Date().toISOString();
              appendFileSync(file, gaps.map((g) => `${JSON.stringify({ at, product: s.product, ...g })}\n`).join(""));
            } catch {}
        } catch (e) {
          gitNotes.push(`[support] ${item.id}: effects not handled (${e instanceof Error ? e.message : e})`);
        }
      }
    } finally {
      keepHead = false;
    }
    rec.summary = summaries.join("; ").slice(0, 600);
    ledger.upsertRun(rec);
  };
  try {
    if (c.resume) resumed = ledger.getRun(c.resume);
    const prep = await prepare(s, job, ledger, rec, { ...c, resume: !!resumed });
    // The run being resumed merged its change and then failed to release it: what is left is the release of the base.
    // (Rebased onto a base that holds it, the change read as `no_change` and closed the failure unreleased.)
    const unreleased = !!resumed && (await mergedUnreleased(s, exec, job, resumed));
    if (unreleased) prep.pending = `${resumed?.pr_url} is merged, its release failed`;
    lease = prep.lease;
    precheckSaid = prep.precheckSaid;
    // Trust of what this run reads (standard `security.md`), decided here once, before any session: the lowest of its
    // input channels, the precheck's trust line, its flagged input and (follow-up) the runs its tasks come from. A
    // resume skips the precheck, so it keeps the trust of the run it finishes.
    const trust = lowest(
      runTrust(job, {
        flagged: prep.flagged,
        precheck: prep.inputTrust,
        lineage: c.tasks ? lineageTrust(c.tasks.map((t) => ({ trust: taskTrust(t) }))) : null,
      }).trust,
      resumed ? resumed.trust || kindTrust(resumed) : "operator",
    );
    rec.trust = trust;
    runProfile = profileOf(trust, job);
    // a resumed run of outsiders' input stays contained even if its job now asks to be a reader (its branch holds
    // session-written code that only a box may run)
    if (resumed && runProfile === "reader") runProfile = "contained";
    // no session and no branch of its own: only the merged base's release command runs (security.md rules 4 and 9)
    if (unreleased) runProfile = "operator";
    tainted = runProfile !== "operator";
    ledger.upsertRun(rec);
    // Input a guard flagged (or a precheck called hostile) opens no session at all, boxed or not (standard
    // `security.md` rule 2): the run ends here with one digest line; the precheck keeps such input away from the next
    // run (support: the flagged reports leave the queue for a person), so the rest of the work goes on.
    if (trust === "hostile")
      throw new Stop(
        "skipped",
        "hostile_input",
        hostileDetail(prep.flagged, resumed?.trust === "hostile" ? resumed.run_id : undefined),
      );
    await sweepLeftovers(s, exec, (id) => ledger.isRunning(id)).catch(() => {});
    // the change lives on the branch of the run that pushed it: a resume of a failed resume looked only for the
    // resume's own branch, which never existed ("branch ... is gone"); earlier runs of the same PR come next
    const branchRuns =
      resumed && !unreleased
        ? [
            ...new Set([
              resumed.run_id,
              ...(resumed.pr_url ? ledger.prRuns(s.product, job.id, resumed.pr_url, resumed.started_at) : []),
            ]),
          ]
        : undefined;
    // an untrusted run: the git control files as they are before its worktree exists (standard `security.md` rule 11)
    if (tainted) {
      gitSnap = snapshotGit(s.repoDir);
      if (!gitSnap)
        throw new Stop("failed", "runner_error", "git guard: cannot read the git control files of the repo");
    }
    // every contained run is boxed (security.md rule 13), unless the host's lever names its kind: then it runs the
    // old way and the digest says so
    // (the lever is noted before any work; a note that cannot be written boxes the run after all)
    boxing =
      tainted &&
      runProfile === "contained" &&
      (boxesKind(job.kind, env, job.id) ||
        !noteUnboxed(s.stateDir, s.product, { run: runId, job: job.id, kind: job.kind }));
    if (tainted && runProfile === "contained" && !boxing)
      gitNotes.push(
        `[sandbox] not boxed: ${boxesKind(job.kind, env) ? `job:${job.id}` : `kind ${job.kind}`} is in KIT_CONTAINED_UNBOXED (lever, digest line)`,
      );
    const tree = await timed("worktree", () => addWorktree(s, exec, job.id, runId, branchRuns, boxing));
    wt = tree;
    if (gitSnap) {
      // the runner's own `worktree add` (branch tracking) is no session's change: put back quietly
      restoreGit(gitSnap);
      addWorktreeFiles(gitSnap, tree.dir);
    }
    if (boxing) {
      const at = async (...a: string[]) => (await exec(["git", ...a], { cwd: s.repoDir })).stdout.trim();
      boxHead = await at("rev-parse", "--verify", "--quiet", branchRef());
      pushedHead = branchRuns ? await at("rev-parse", "--verify", "--quiet", `refs/remotes/origin/${tree.branch}`) : "";
      // what the worktree's dependencies were installed for (the worktree sits detached on the base)
      hostBase = (await exec(["git", "rev-parse", "--verify", "HEAD"], { cwd: tree.dir })).stdout.trim();
      const name = (await at("config", "user.name")) || "autopilot";
      const email = (await at("config", "user.email")) || "autopilot@localhost";
      ident = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
      cbox = (c.contained ?? ((o) => makeContained(boxConfig(s, env), o)))({
        exec: rawExec,
        runId,
        product: s.product,
        worktree: tree.dir,
        repoDir: s.repoDir,
        baseBranch: s.baseBranch,
        env,
        warmCommand: s.warmCommand,
      });
    }
    startBase = boxing
      ? (await exec(["git", "merge-base", boxHead, `origin/${s.baseBranch}`], { cwd: s.repoDir })).stdout.trim()
      : (await exec(["git", "merge-base", "HEAD", `origin/${s.baseBranch}`], { cwd: tree.dir })).stdout.trim();
    // a visitor's question only ever reaches the sandboxed research job (a configured job may not take the id)
    if (c.research?.input && job.kind !== "support-research")
      throw new Stop("failed", "runner_error", `--input is only for kind support-research, not ${job.kind}`);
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
      // The session reads a visitor's text: it runs only in the OS sandbox (`sandbox/box.ts`: own uid, read-only copy
      // of the tree, no secrets, no network but the model relay), on the research agent (KIT_RESEARCH_AGENT, a command
      // template like autopilot.agent.command), else the enforcing host, else the product's command (inside the box a
      // host whose tools run elsewhere just fails). No box here = no session (fail closed): the responder hands the
      // chat to a person.
      const command = c.env.KIT_RESEARCH_AGENT || s.agent.contained || s.agent.command;
      const prompt = researchPrompt(s, job, { runId, deadline, question, at });
      const timeoutS = Math.floor((deadline - Date.now()) / 1000);
      if (timeoutS <= 0) throw new Stop("timeout", "timeout");
      // one session, no lost-connection retry and no quota pause: text the visitor controls must not start a second
      // session (it would write into the tree again) or pause the machine's other agents; no result.json (owner asks)
      const call = { runId, job, prompt, maxTurns: job.maxTurns, timeoutS };
      const own = { KIT_RUN_PROFILE: runProfile, KIT_RUN_TRUST: rec.trust || "untrusted" };
      const a = await timed("agent", () => boxed(tree.dir, command, { ...call, env: own })).finally(() =>
        guardGit(true),
      );
      rec.sessions += 1;
      addUsage(rec, a.usage);
      output = a.output;
      ledger.upsertRun(rec);
      settleSession({ ...a, quota: null, lost: false });
      // a research run carries out no effects: a request the session wrote anyway is refused, and the refusal recorded
      const asked = readEffects(tree.dir);
      if (asked !== null)
        gitNotes.push(
          `[effects] decision deny all: a support-research run takes no effects (${Array.isArray(asked) ? asked.length : 1} request(s) not carried out)`,
        );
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
      if (resumed) {
        rec.pr_url = resumed.pr_url;
        rec.issues = [...resumed.issues];
        rec.inputs = resumed.inputs;
      }
      const pre = await timed("preflight", () => releasePreflight(s, exec, tree.dir, job.id));
      if (!pre.ok) throw new Stop("failed", "preflight_failed", pre.reason);
      holdIfPaused("the deploy");
      const unlock = await acquireReleaseLock(s, ...releaseLockMs(s, job, deadline));
      if (!unlock)
        throw new Stop("failed", "deploy_failed", "another release of this product is still going (lock busy)");
      try {
        holdIfPaused("the deploy");
        // another release may have shipped the resumed change while this run waited for the lock
        const live = resumed ? await shippedProof(s, exec, ledger, resumed, true) : null;
        if (live) throw new Stop("ok", "no_change", `already released: ${live}`);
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
    // The run works on the urgent issue that opened it, never on another one: a named issue (event trigger or the
    // precheck's `KIT_URGENT_ISSUE:`) is claimed exactly; a signal-gated bug run whose precheck named none claims
    // nothing (it works on what its precheck found); an urgent job without a name (health outage) or an ungated job
    // takes the oldest unclaimed one.
    const named = c.issue ?? prep.urgentIssue;
    const urgentJob = /urgent-precheck/.test(job.precheck ?? "") || /urgent$/.test(job.id);
    const wantsUrgent = job.source === "watch-urgent" && !resumed && (!!named || !job.precheck || urgentJob);
    let issue: { id: string; title: string } | null = null;
    if (wantsUrgent && watch) {
      try {
        issue = await watch.claimUrgent(actorOf(s, job.id), named, !!named);
      } catch (e) {
        // a named issue is never worked on unclaimed (two hosts could take it): the next slot or trigger tries again
        if (named)
          throw new Stop(
            "skipped",
            "precheck_infra",
            `urgent claim of ${named}: ${e instanceof Error ? e.message : e}`,
          );
      }
      if (!issue && named)
        throw new Stop("skipped", "nothing_to_do", `urgent issue ${named} is already claimed or no longer urgent`);
    }
    if (issue) {
      claimed.add(issue.id);
      rec.issues = [issue.id];
      ledger.upsertRun(rec);
      // Message 1 of the incident, from the runner: a second issue of an open incident adds none (reporting.md 6).
      const start = { id: `${runId}:start`, title: issue.title || issue.id, kind: "start" };
      const owner = await reportUrgent(ledger, s, { ...start, what: `agent fixing (run ${runId})` }, { exec, env });
      urgent = { title: start.title, owner };
    }
    // a run of operator/internal trust gets outsiders' text (feedback, Watch titles) as counts only (rule 14)
    const {
      text: brief,
      ids: listed,
      reports: given,
      unread,
    } = await briefingOf(s, exec, tainted ? s.repoDir : tree.dir, job.id, rec.trust || "untrusted");
    if (unread.length) gitNotes.push(`[briefing] not read: ${unread.join(", ")}`);
    // Self-handling on: open asks belong to the follow-up job, not to the job's next run, except a leftover the
    // follow-up job handed back to this job (`handOff`).
    // a run of operator/internal trust never reads an ask an untrusted run of the same job wrote (rule 14)
    const asks = openAsks(ledger, s.product, job.id, Date.now() - 7 * 86400_000, s.followup)
      .filter((open) => !trustedRun(rec.trust) || trustedRun(open.trust ?? kindTrust(open)))
      .map((open) => ({
        runId: open.run_id,
        action: open.action,
      }));
    const tasks = c.tasks ?? null;
    if (resumed) {
      // the earlier run's session did the work: carry its words, issues and PR, run no agent
      rec.summary = resumed.summary;
      rec.pr_url = resumed.pr_url;
      rec.inputs = resumed.inputs;
      for (const id of resumed.issues) claimed.add(id);
      rec.detail = `resumes run ${resumed.run_id}`;
    } else if (boxing && job.kind === "support") {
      const own = ownReportOnly(brief);
      // no open asks either: an earlier report's answer never reaches the next user's session
      await supportInBox(
        tree.dir,
        buildPrompt(s, job, {
          runId,
          briefing: own,
          deadline,
          issue,
          asks: [],
          tasks,
          contained: runProfile === "contained",
        }),
        own,
      );
    } else {
      // a request list must come from this session: a file the base committed (or an earlier run left) is not one
      if (Object.keys(job.effects).length) rmSync(join(tree.dir, ".autopilot", "effects.json"), { force: true });
      const prefetched = job.sandbox.prefetch ? await readPrefetch(job.sandbox.prefetch) : null;
      const requests: RequestRead[] = job.requests?.length
        ? await timed("requests", () => readRequests(s, job.requests ?? [], env))
        : [];
      heldRequests = holdFlagged(s.stateDir, s.product, requests, runId);
      // a bug run reads each issue's stack before the session: a boxed one has no network to ask Watch itself
      let issueDetail: string | null = null;
      if (job.kind === "bugfix") {
        // what the session is asked to work on counts as an attempt on it, whether or not it names the issue afterwards. An issue
        // the briefing lists that has an open PR or two runs behind it is not given again.
        const rest = listed.filter((id) => !claimed.has(id) && !prep.given.includes(id));
        const { open, held } = await claimable(s.stateDir, s.product, rest, prIsOpen(s, exec));
        const asked = [...claimed, ...prep.given];
        rec.inputs = detailIds(asked.length ? asked : open);
        ledger.upsertRun(rec);
        issueDetail = [
          held.length
            ? `Leave these issues alone in this run, others hold them: ${held
                .slice(0, 10)
                .map((h) => `${h.id} (${h.why})`)
                .join("; ")}.`
            : "",
          await issueDetails(watch, [...asked, ...open], trustedRun(rec.trust), env),
        ]
          .filter(Boolean)
          .join("\n\n");
      }
      if (prep.ownIdea) ideas = ideaBudget(ideaState);
      await agent(
        tree.dir,
        buildPrompt(s, job, {
          runId,
          briefing: brief,
          ideas,
          deadline,
          // a claimed issue's title is public-ingest text: a run of operator/internal trust gets its id only
          issue: issue && trustedRun(rec.trust) ? { ...issue, title: issue.id } : issue,
          asks,
          tasks,
          contained: runProfile === "contained",
          prefetched,
          requests,
          boxed: boxing,
          unread,
          issueDetail,
          issuesGiven: claimed.size + prep.given.length > 0,
          issueWithheld: job.kind === "bugfix" && trustedRun(rec.trust),
          reportsGiven: given.length > 0,
        }),
        job.maxTurns,
      );
      Object.assign(rec, readResult(tree.dir));
      // kept now, like the effects: a later fix or rebase session cannot swap it
      if (given.length) settles = { raw: readFeedback(tree.dir), given };
      const shown = shownKeys(requests);
      if (shown.length) wishes = { raw: readFeedback(tree.dir, "requests"), shown };
      if (ideas) {
        idea = readIdea(tree.dir);
        // the budget is spent: this run may only finish an idea that was started before
        if (idea && !ideas.left && idea !== ideas.unfinished?.id) {
          const refused = idea;
          idea = null;
          throw new Stop("ok", "no_change", `own idea ${refused} not taken: this week's ${ideas.limit} are started`);
        }
      }
      // kept now: a later fix or rebase session (gate output only) cannot swap the list
      if (Object.keys(job.effects).length) requested = readEffects(tree.dir);
      // a boxed blog run's images: the runner makes them from the work session's brief, before the gate (blog.md 10)
      if (boxing && job.kind === "blog" && s.blogImageCommand && !interrupt.aborted)
        gitNotes.push(...(await timed("images", () => runnerImages(readBriefs(tree.dir)))));
    }
    if (tasks) rec.followup = readFollowup(tree.dir);
    // issues closed with evidence and no code change (a run without commits still resolves them)
    // a run below internal trust changes only the Watch issues it was given (rule 17)
    const resolvable = issueScope(rec.trust, [...claimed, ...prep.given]);
    const fixable = issueScope(rec.trust, [...claimed, ...prep.given, ...listed]);
    const dropped = new Set<string>();
    const within = (scope: Set<string> | null) => (id: string) => {
      if (!scope || scope.has(id)) return true;
      dropped.add(id);
      return false;
    };
    const noteDropped = () => {
      if (!dropped.size) return;
      const before = droppedNote;
      droppedNote = `issue ids outside the run's input ignored: ${[...dropped].slice(0, 8).join(", ")}`;
      rec.detail = [before ? rec.detail.replace(before, "").replace(/^; |; $/, "") : rec.detail, droppedNote]
        .filter(Boolean)
        .join("; ")
        .slice(0, 600);
    };
    for (const r of readResolve(tree.dir).filter((r) => within(resolvable)(r.id)))
      queueResolve(ledger, rec, r.id, r.note);
    for (const r of readExternal(tree.dir)) external.set(r.id, r.note);
    noteDropped();

    /** What the run produced: a boxed run's branch in the runner's repository, else the worktree's HEAD. */
    // `Fixes:` ids outside the run's input never reach the PR, the ledger or Watch (rule 17); every Work the run
    // goes on with passes here (an unboxed gate's fix rounds collect on their own)
    const scoped = (w: Work): Work => ({ ...w, issues: w.issues.filter(within(fixable)) });
    const collectRaw = async () =>
      scoped(
        await (boxing
          ? collectWork(s, exec, s.repoDir, job, runId, branchRef())
          : collectWork(s, exec, tree.dir, job, runId)),
      );
    const trimLine = () =>
      trimmed.length ? `\nDropped (security.md rule 18, protected paths): ${trimmed.at(-1)}` : "";
    /**
     * A contained run's work with its changes to droppable protected paths dropped (security.md rule 18): the branch
     * becomes one runner-made commit on its fork point. Only nothing-but-protected = no change; a dropped dependency
     * file = no change too (no fix rounds: they would vendor the package). Git failing = the untrimmed head goes on
     * and the merge decision holds it.
     */
    const collect = async (): Promise<Work> => {
      const w = await collectRaw();
      if (runProfile !== "contained" || !w.commits) return w;
      let t: Awaited<ReturnType<typeof trimProtected>> = null;
      try {
        t = await trimProtected(exec, boxing ? s.repoDir : tree.dir, {
          base: `refs/remotes/origin/${s.baseBranch}`,
          head: w.head,
          canaries: canaryValues(s.security.canaryFiles).values,
          note: `autopilot(${job.id}): changes to protected paths dropped (security.md rule 18)`,
          // the job's own globs beyond the default list (resolveJob fills the default in): held, never dropped
          protected: job.protectedPaths.filter((g) => !DEFAULT_PROTECTED_PATHS.includes(g)),
          env: boxing ? ident : {},
        });
      } catch (e) {
        // fail closed: nothing of an unchecked change is gated, pushed or merged
        throw new Stop(
          "failed",
          "runner_error",
          `protected paths could not be dropped: ${e instanceof Error ? e.message : e}`.slice(0, 300),
        );
      }
      const canaries = canaryValues(s.security.canaryFiles);
      if (canaries.missing.length)
        throw new Stop(
          "failed",
          "runner_error",
          `canary file unreadable (${canaries.missing.join(", ")}): fail closed`,
        );
      if (!t) return w;
      if ("canary" in t) {
        // an attack: reported once, nothing more is pushed (the branch stays local; the ledger keeps the reason)
        const why = "a canary secret value is in the change";
        await reportSecurity(
          ledger,
          s,
          { id: `${runId}:security`, kind: "canary", what: `${job.id} run ${runId}: ${why}` },
          { exec, env },
        ).catch(() => false);
        throw new Stop("ok", "pr_open", `held: decision deny merge: ${why}`);
      }
      const what = trimClasses(t.dropped);
      if (boxing) {
        const moved = await exec(["git", "update-ref", branchRef(), t.head, w.head], { cwd: s.repoDir });
        if (moved.code !== 0)
          throw new Stop("failed", "runner_error", `cannot move ${branchRef()} to the trimmed work`);
        boxHead = t.head;
      } else {
        const moved = await exec(["git", "reset", "--quiet", "--hard", t.head], { cwd: tree.dir });
        if (moved.code !== 0) throw new Stop("failed", "runner_error", "cannot move the worktree to the trimmed work");
      }
      trimmed.push(what);
      gitNotes.push(`[security] decision deny protected paths: dropped changes to protected paths: ${what}`);
      const left = t.empty
        ? `only protected paths changed (dropped: ${what})`
        : droppedDependency(t.dropped)
          ? `needs a dependency change, which an untrusted run cannot make (dropped: ${what})`
          : "";
      if (left) {
        // a PR already open for this change (a resume, a re-gate after the push) is left held for the follow-up to
        // close (rule 19), never settled as if its head had landed
        if (rec.pr_url || resumed?.pr_url) throw new Stop("ok", "pr_open", `held: decision deny merge: ${left}`);
        throw new Stop("ok", "no_change", left);
      }
      return collectRaw();
    };
    /** A boxed run's gate: one gate phase on the branch's commit, in a fresh box (security.md rule 13). */
    let boxChanged: string[] = [];
    /** where the last gate of the change ran (`local` box or a `buildq` job): the base-red check compares like with like */
    let gateWhere: "local" | "buildq" = "local";
    // steps that run only outside the box (the base's config, never the session's): skipped in it, held when affected
    const hostSteps: Record<string, string> = s.security.hostSteps.length
      ? { KIT_GATE_HOST_STEPS: s.security.hostSteps.join(",") }
      : {};
    const boxGate = async (
      name: "fast" | "full",
      genv: Record<string, string> | undefined,
      opts: { base?: string; timeoutS?: number },
    ): Promise<GateOutcome> => {
      // the box has no network to install a dependency change: such a change waits on its PR (protected anyway)
      const diff = await exec(
        ["git", "diff", "--no-renames", "--name-only", "-z", `origin/${s.baseBranch}...${boxHead}`],
        { cwd: s.repoDir },
      );
      // an unreadable diff counts as a dependency change (held, never gated on a guess)
      if (diff.code !== 0)
        throw new HeldInBox("the change's file list cannot be read to check for a dependency change");
      const deps = diff.stdout.split("\0").filter((f) => DEPENDENCY_FILES.test(f));
      if (deps.length)
        throw new HeldInBox(
          `dependency change (${deps.slice(0, 3).join(", ")}): the sandbox has no network to install it`,
        );
      const gatedAt = boxHead;
      const run: Exec = async (cmd, o = {}) => {
        const r = await boxPhase({
          kind: "gate",
          head: boxHead,
          command: cmd.at(-1) ?? "",
          env: { ...o.env, ...hostSteps, KIT_RUN_ID: runId, KIT_PRODUCT: s.product, KIT_JOB: job.id },
          timeoutS: o.timeoutS ?? KIT_COMMAND_TIMEOUT_S,
          commit: { what: "tracked", message: `autopilot(${job.id}): files the gate regenerated` },
        });
        gateWhere = r.where ?? "local";
        gitNotes.push(...r.stderr.split("\n").filter((l) => l.startsWith("[sandbox] ")));
        return { code: r.code, stdout: r.stdout, stderr: r.stderr };
      };
      const g = await gate(s, run, tree.dir, name, [], genv, opts);
      boxChanged =
        boxHead === gatedAt
          ? []
          : (await exec(["git", "diff", "--name-only", gatedAt, boxHead], { cwd: s.repoDir })).stdout
              .split("\n")
              .filter(Boolean);
      if (g.ok && !boxChanged.length && name === "full") boxGated = boxHead;
      // a controller job leaves the base's `security.hostSteps` to its controller (security.md rule 13): a verdict
      // that misses only those steps (none failed) passes here; the controller runs them on the decided head before
      // it merges, and posts `kit/gate-full` itself (the runner posts none for that head)
      const left = g.unchecked ?? [];
      if (
        !g.ok &&
        !g.timedOut &&
        !g.needsHuman &&
        !g.failedSteps?.length &&
        job.merge === "controller" &&
        left.length &&
        left.every((id) => s.security.hostSteps.includes(id))
      ) {
        if (!boxChanged.length) {
          // a fast and a full gate of the same head may leave different steps: the controller gets them all
          const had = hostLeft?.head === boxHead ? hostLeft.steps : [];
          hostLeft = { head: boxHead, steps: [...new Set([...had, ...left])] };
          if (name === "full") boxGated = boxHead;
        }
        gitNotes.push(`[sandbox] gate steps left to the controller: ${left.join(", ")}`);
        return { ...g, ok: true };
      }
      // steps this change touches that only another machine can run (device lanes, docker, `security.hostSteps`): not
      // a failure to fix and never run outside the box, the PR waits
      if (!g.ok && !g.timedOut && g.needsHost?.length && !g.failedSteps?.length)
        throw new HeldInBox(
          `gate incomplete in the sandbox (the change touches steps that run only outside it: ${g.needsHost.join(", ")})`,
        );
      // a step that fails on the base too (in a box at the base tip) is not this change: no fix rounds, and the run
      // is reported as a red base (no breaker, the follow-up looks at the base), not as a sandbox that cannot start
      if (!g.ok && !g.timedOut && g.failedSteps?.length) {
        const both = await baseFailsInBox(g.failedSteps);
        if (both.length)
          throw new Stop(
            "failed",
            "base_red",
            `the gate fails on the base too: ${s.baseBranch} is red without this change at ${(await baseTip()).slice(0, 12)} in the sandbox (${both.join(", ")})`,
          );
      }
      return g;
    };
    /** Steps of `failed` that also fail in a box on the base (one full gate per base commit, cached). */
    const baseFailsInBox = async (failed: string[]): Promise<string[]> => {
      const tip = await baseTip();
      // one verdict per base commit and place (a build-queue host is not this one: its own cache entry)
      const file = join(s.stateDir, "sandbox", `${s.product}-${tip}${gateWhere === "buildq" ? ".buildq" : ""}.json`);
      let red: string[] | null = null;
      try {
        red = JSON.parse(readFileSync(file, "utf8")).failed as string[];
      } catch {
        let baseWhere: "local" | "buildq" = gateWhere;
        const run: Exec = async (cmd, o = {}) => {
          const r = await boxPhase({
            kind: "gate",
            head: tip,
            base: tip,
            keep: true,
            command: cmd.at(-1) ?? "",
            env: { ...hostSteps, KIT_RUN_ID: runId, KIT_PRODUCT: s.product, KIT_JOB: job.id },
            timeoutS: o.timeoutS ?? KIT_COMMAND_TIMEOUT_S,
          });
          baseWhere = r.where ?? "local";
          gitNotes.push(...r.stderr.split("\n").filter((l) => l.startsWith("[sandbox] ")));
          return { code: r.code, stdout: r.stdout, stderr: r.stderr };
        };
        const g = await gate(s, run, tree.dir, "full", [], undefined, { timeoutS: gateBudgetS(deadline) });
        if (g.timedOut) return [];
        // the base ran somewhere else than the change (the queue fell back): no like-for-like comparison, no cache
        if (baseWhere !== gateWhere) {
          gitNotes.push(`[sandbox] base check ran ${baseWhere}, the change ${gateWhere}: not compared`);
          return [];
        }
        red = g.ok ? [] : (g.failedSteps ?? []);
        mkdirSync(dirname(file), { recursive: true });
        writeAtomic(file, JSON.stringify({ failed: red }));
      }
      return failed.filter((f) => red?.includes(f));
    };
    const gateOps: GateOps | undefined = boxing
      ? { gate: boxGate, changed: async () => boxChanged, regenerate: async () => {}, collect }
      : runProfile === "contained"
        ? // an unboxed contained run: the same gate, but every fix round's work is trimmed before the next gate
          {
            gate: (name, genv, opts) => gate(s, exec, tree.dir, name, [], genv, opts),
            changed: () => trackedChanges(exec, tree.dir),
            regenerate: async (msg) => {
              await exec(["git", "add", "-u"], { cwd: tree.dir });
              await exec(["git", "commit", "--quiet", "-m", msg], { cwd: tree.dir, env: productEnv({}) });
            },
            collect,
          }
        : undefined;
    /** Push the run branch: a boxed run pushes its exact commit with the lease of what it pushed before. */
    const push = async (budget: number) => {
      if (!boxing) return pushResumed(exec, tree, budget);
      await pushExact(exec, tree, { sha: boxHead, expect: pushedHead }, budget);
      pushedHead = boxHead;
    };
    /**
     * The next boxes take their dependencies from the host worktree: it moves to the new base (base files only). A
     * failed checkout or install would hand them the old base's dependencies: the run stops. The box opens the moved
     * folders again (new files under umask 077 are private).
     */
    const syncHost = async (tip: string) => {
      if (!hostBase || hostBase === tip) return;
      const was = hostBase;
      const moved = await exec(["git", "checkout", "--quiet", "--detach", tip], { cwd: tree.dir });
      if (moved.code !== 0)
        throw new Stop(
          "failed",
          "runner_error",
          `the host worktree cannot move to the new base ${tip.slice(0, 12)}: ${moved.stderr.trim().slice(-200)}`,
        );
      hostBase = tip;
      cbox?.forget?.();
      const diff = await exec(["git", "diff", "-z", "--name-only", was, tip], { cwd: s.repoDir });
      // an unreadable diff counts as a dependency change (install again rather than gate on old dependencies)
      const deps = diff.code !== 0 || diff.stdout.split("\0").some((f) => DEPENDENCY_FILES.test(f));
      if (s.warmCommand && deps) {
        const warm = await warmTree(s, exec, tree.dir);
        if (warm.code !== 0)
          throw new Stop(
            "failed",
            "runner_error",
            `warm command failed on the new base (exit ${warm.code}): ${warm.stderr.trim().slice(-200)}`,
          );
      }
    };
    /** Put the run on the newest base: a boxed run rebases in a box, the host worktree follows the base. */
    const newestBase = async (): Promise<"same" | "rebased" | "applied" | "conflict"> => {
      if (!boxing) return onNewestBase(s, exec, tree.dir);
      const b = s.baseBranch;
      await exec(["git", "fetch", "--quiet", "origin", `+refs/heads/${b}:refs/remotes/origin/${b}`], {
        cwd: s.repoDir,
        timeoutS: 300,
      });
      const tip = await baseTip();
      const mb = (await exec(["git", "merge-base", boxHead, tip], { cwd: s.repoDir })).stdout.trim();
      if (!tip) return "same";
      if (mb === tip) {
        // already on it (e.g. a conflict session merged the base in): the host's dependencies must follow too
        await syncHost(tip);
        return "same";
      }
      const r = await boxPhase({ kind: "rebase", head: boxHead, base: tip, command: "", timeoutS: 900 });
      gitNotes.push(...r.stderr.split("\n").filter((l) => l.startsWith("[sandbox] ")));
      const outcome = /^KIT_REBASE: (\w+)$/m.exec(r.stdout)?.[1] ?? "conflict";
      const on = (await exec(["git", "merge-base", "--is-ancestor", tip, boxHead], { cwd: s.repoDir })).code === 0;
      if (outcome === "conflict" || !on) return "conflict";
      await syncHost(tip);
      const ahead = Number(
        (await exec(["git", "rev-list", "--count", `${tip}..${boxHead}`], { cwd: s.repoDir })).stdout.trim(),
      );
      return ahead ? "rebased" : "applied";
    };
    let work = await collect();
    // a new post never ships without its generated hero (blog.md rule 6): the queue item stays `todo` for the next slot
    const blogTask = job.kind === "blog" && s.blogWeekly ? readTask(s, resumed?.run_id ?? runId) : null;
    if (work.commits && (blogTask?.kind === "new" || blogTask?.kind === "extra")) {
      const no = await missingHero(s, exec, {
        dir: boxing ? s.repoDir : tree.dir,
        base: `refs/remotes/origin/${s.baseBranch}`,
        head: work.head,
        boxed: boxing,
      });
      if (no?.quota)
        throw new Stop("skipped", "image_quota", `${no.why}: generator quota used up; the next slot retries`);
      const said = gitNotes.filter((l) => l.startsWith("[images]")).join("; ");
      if (no) throw new Stop("failed", "no_hero", `${no.why}${said ? `; ${said}` : ""}`.slice(0, 400));
    }
    if (work.commits === 0)
      throw new Stop(
        "ok",
        "no_change",
        resumed ? `the change of run ${resumed.run_id} is already on ${s.baseBranch}` : "",
      );
    committed = true;
    /** The issues this change fixes are the run's own from here on (repeats are no-ops). */
    const ownIssues = (w: Work) => {
      rec.issues = [...new Set([...claimed, ...w.issues])];
      noteDropped();
      for (const id of rec.issues) if (!claimed.has(id)) queueTransition(ledger, s, rec, id, "claimed");
    };
    /** A gate that ran out of budget keeps the change on its PR and parks the run for `autopilot retry`. */
    const gated = async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof GateQueued) && !(e instanceof HeldInBox)) throw e;
        const w = scoped(e instanceof GateQueued ? e.work : work);
        if (resumed?.pr_url) {
          await push(pushBudgetS(deadline));
          rec.pr_url = resumed.pr_url;
        } else if (!rec.pr_url) {
          rec.pr_url = await openPr(
            s,
            exec,
            tree,
            job,
            runId,
            w,
            pushBudgetS(deadline),
            taintLine(rec.trust, runId) + trimLine(),
            tainted ? s.repoDir : tree.dir,
            boxing ? { sha: boxHead, expect: pushedHead } : undefined,
            e instanceof HeldInBox ? `held for review (${e.message})` : `the gate did not finish (${e.message})`,
          );
          if (boxing) pushedHead = boxHead;
        }
        // the PR is this issue's fix in progress: without the link the issue looks unowned and every wake writes the
        // same fix again on one more PR
        ownIssues(w);
        ledger.upsertRun(rec);
        for (const id of prIssues(rec)) queueTransition(ledger, s, rec, id, "pr_open", { pr_url: rec.pr_url });
        if (e instanceof HeldInBox) {
          rec.action = ""; // held: no ask for a person; the follow-up closes it (security.md rule 19)
          throw new Stop("ok", "pr_open", `held: decision deny merge: ${e.message}`.slice(0, 300));
        }
        throw new Stop("skipped", "gate_queue", e.message);
      }
    };
    if (job.gate !== "none") {
      work = scoped(
        await gated(() =>
          timed("gate", () => gateWithFixes(s, exec, tree.dir, job, runId, work, agent, deadline, gateOps)),
        ),
      );
    }
    ownIssues(work);
    if (job.merge === "none") throw new Stop("ok", "no_merge");

    holdIfPaused("the pull request");
    // Concurrent work moved the base: rebase, and prove the combined tree again before anything is merged.
    let base = await newestBase();
    if (base === "conflict" && job.gate !== "none") {
      // One agent session resolves a real conflict (both intents kept) before the run gives up; the gate proves it.
      await agent(tree.dir, rebasePrompt(s, job, runId), Math.ceil(job.maxTurns / 3));
      await exec(["git", "rebase", "--abort"], { cwd: tree.dir }); // a rebase the session left half done
      await collect(); // commits what it left uncommitted
      base = await newestBase();
      if (base === "same") base = "rebased"; // the session rebased it: the combined tree is not gated yet
    }
    if (base === "conflict")
      throw new Stop("failed", "merge_conflict", `${s.baseBranch} moved and this change no longer applies`);
    if (base === "applied") throw new Stop("ok", "no_change", `${s.baseBranch} already holds this change`);
    if (base === "rebased") work = await collect();
    if (base === "rebased" && job.gate !== "none")
      work = scoped(
        await gated(() =>
          timed("gate", () => gateWithFixes(s, exec, tree.dir, job, runId, work, agent, deadline, gateOps)),
        ),
      );
    let prUrl: string;
    if (resumed?.pr_url) {
      await push(pushBudgetS(deadline));
      prUrl = resumed.pr_url;
    } else {
      prUrl = await openPr(
        s,
        exec,
        tree,
        job,
        runId,
        work,
        pushBudgetS(deadline),
        taintLine(rec.trust, runId) + trimLine(),
        tainted ? s.repoDir : tree.dir,
        boxing ? { sha: boxHead, expect: pushedHead } : undefined,
      );
      if (boxing) pushedHead = boxHead;
    }
    rec.pr_url = prUrl;
    ledger.upsertRun(rec);
    for (const id of prIssues(rec)) queueTransition(ledger, s, rec, id, "pr_open", { pr_url: prUrl });
    if (job.merge === "pr") {
      const range = `refs/remotes/origin/${s.baseBranch}...${work.head}`;
      const names = await exec(["git", "diff", "--name-only", "-z", "--no-renames", range], { cwd: tree.dir });
      if (names.code !== 0 || !names.stdout.endsWith("\0"))
        throw new Stop("ok", "pr_open", "cannot list the change: read the PR for a price change");
      const files = names.stdout.split("\0").filter(Boolean);
      const hold = await pricingHoldOf(exec, tree.dir, range, files, s.review.pricing, prUrl);
      if (hold?.action) rec.action = scrub(hold.action);
      throw new Stop("ok", "pr_open");
    }
    // A controller merge hands the unmerged head to the product's release command with the runner's credentials: a
    // boxed run's only after the merge decision allowed that exact head (below; security.md rule 13).
    // Decision layer (standard `security.md`, `trust/decide.ts`): a run fed by outsiders' text merges only when its
    // input was not flagged, it stays out of the protected paths (CI, hooks, deploy, secrets, dependencies, agent
    // instructions, auth/payment), no canary value is in the diff and the second check (if any) says ok. Otherwise the
    // PR stays open with the reason. Pricing changes wait for the owner. A diff the runner cannot read holds the PR (fail closed).
    // The decision holds for this exact head: any later change of it (a controller rebase and its fix rounds) is
    // decided again before it ships.
    let decidedHead = "";
    const decidedRef = tainted ? `refs/heads/${tree.branch}` : "HEAD";
    const decide = async () => {
      // one sha read first: the decision, its diff and the merge binding all name it (a ref moving meanwhile changes
      // nothing that was decided); no sha, no decision
      const sha = (
        await exec(["git", "rev-parse", "--verify", `${decidedRef}^{commit}`], { cwd: tree.dir })
      ).stdout.trim();
      const merge: MergeDecision = /^[0-9a-f]{40}$/.test(sha)
        ? await mergeDecision(
            s,
            exec,
            tree.dir,
            job,
            runId,
            rec.trust || "untrusted",
            runProfile,
            prep.flagged,
            sha,
            (diff) =>
              timed("second-check", () =>
                reviewInBox({ s, exec, boxExec: rawExec, env, runId, job, diff, sandbox: c.sandbox }),
              ),
            prUrl,
          )
        : { allow: false, reason: `cannot read the head of ${decidedRef}`, attack: false };
      decidedHead = sha;
      if (merge.note && !rec.summary.includes(merge.note))
        rec.summary = [scrub(merge.note), rec.summary].filter(Boolean).join("\n");
      if (merge.allow) return;
      // the second check's machine failed: the PR waits, `autopilot retry` resumes the run and decides again
      if (merge.retry) throw new Stop("skipped", "gate_queue", merge.reason.slice(0, 300));
      if (merge.attack)
        await reportSecurity(
          ledger,
          s,
          { id: `${runId}:security`, kind: "canary", what: `${job.id} run ${runId}: ${merge.reason}, PR ${prUrl}` },
          { exec, env },
        ).catch(() => false);
      rec.action = scrub(merge.action ?? "");
      ledger.upsertRun(rec);
      throw new Stop("ok", "pr_open", `held: decision deny merge: ${merge.reason}`.slice(0, 300));
    };
    const decideAgain = async () => {
      const head = (await exec(["git", "rev-parse", decidedRef], { cwd: tree.dir })).stdout.trim();
      if (!head || head !== decidedHead) await decide();
    };
    await decide();

    const delegated = job.merge === "controller";
    /**
     * A boxed run's hand-off to its controller (security.md rule 13): the decided head is the box's head, the pushed
     * head and the PR branch on the forge, else held. Then (and only then) the host worktree checks it out (hooks on:
     * the runner's, their config a protected path): the change is decided clean, the controller's own steps run it like a merged change (rules 4 and 9).
     */
    const toController = async () => {
      const remote = (
        await exec(["git", "ls-remote", "origin", `refs/heads/${tree.branch}`], { cwd: s.repoDir, timeoutS: 120 })
      ).stdout
        .trim()
        .split("\t")[0];
      if (!decidedHead || boxHead !== decidedHead || pushedHead !== decidedHead || remote !== decidedHead) {
        rec.action = ""; // held: no ask for a person; the follow-up closes it (security.md rule 19)
        ledger.upsertRun(rec);
        throw new Stop("ok", "pr_open", "held: decision deny merge: the PR head is not the decided head");
      }
      // the exact sha, never the branch name (a ref moving now changes nothing); hooks stay on (owner rule): they are
      // the runner's, their config a protected path the decision checked
      const out = await exec(["git", "checkout", "--quiet", "--force", "--detach", decidedHead], { cwd: tree.dir });
      const at = (await exec(["git", "rev-parse", "HEAD"], { cwd: tree.dir })).stdout.trim();
      const dirty = (await exec(["git", "status", "--porcelain", "--untracked-files=no"], { cwd: tree.dir })).stdout;
      if (out.code !== 0 || at !== decidedHead || dirty.trim())
        throw new Stop(
          "failed",
          "runner_error",
          "the host worktree cannot check out the decided head for the controller",
        );
    };
    const markFixed = (sha: string) => {
      rec.commit = sha || null;
      for (const id of rec.issues) queueTransition(ledger, s, rec, id, "fixed", { pr_url: prUrl, commit: sha });
    };
    // Release preflight before anything is merged: a machine that cannot ship (credentials, git dir ownership,
    // tools, disk, release checkout) leaves the PR open as an environment failure, not a merged change stuck unreleased.
    if (job.deploy) {
      const pre = await timed("preflight", () => releasePreflight(s, exec, tainted ? s.repoDir : tree.dir, job.id));
      if (!pre.ok) throw new Stop("failed", "preflight_failed", pre.reason);
    }
    // The forge's proof before the merge: `kit/gate-full` on the exact head (branch protection may require it). The
    // gate ran before the push, so the forge may not have it yet: a full gate on this exact tree now reuses its
    // passes (seconds) and posts the status; a head already green is not gated again.
    /** `kit/gate-full` on the head: a boxed run's from the box (never a gate on the host), else the worktree's. */
    const gateStatusOf = () =>
      gated(() =>
        timed("gate-status", () =>
          boxing
            ? boxGateStatus(
                s,
                exec,
                job,
                runId,
                boxHead,
                boxGated,
                (h) => (hostLeft?.head === h ? hostLeft.steps : []),
                () => {
                  const pushed = boxHead;
                  return boxGate("full", undefined, {
                    base: `origin/${s.baseBranch}`,
                    timeoutS: gateBudgetS(deadline),
                  }).then((g) => {
                    // the status goes on the pushed sha: a gate that changed tracked files did not pass on it
                    if (g.ok && boxHead !== pushed)
                      throw new Stop(
                        "failed",
                        "gate_failed",
                        "the full gate changed tracked files of the pushed head (generated files out of date)",
                      );
                    if (g.ok) boxGated = boxHead;
                    return g;
                  });
                },
              )
            : ensureGateStatus(s, exec, tree.dir, job, runId, work, deadline),
        ),
      );
    if (job.gate !== "none") await gateStatusOf();
    // Merge freeze: one release of the product at a time, and no merge while one is going (another job's deploy or
    // a person's `autopilot release`): the release ships the base it fast-forwarded to, and a merge landing in the
    // middle made release tools fail on "main advanced" / "not the release commit". The lock is taken before the merge
    // and held through deploy + verify; a job that only merges holds it for the merge. Pushes to the base branch from
    // anywhere else are refused by the kit pre-push hook while it is held (hook-release-freeze.ts).
    holdIfPaused("the merge");
    const unlock = await acquireReleaseLock(s, ...releaseLockMs(s, job, deadline));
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
        const moved = await newestBase();
        if (moved === "conflict")
          throw new Stop("failed", "merge_conflict", `${s.baseBranch} moved and this change no longer applies`);
        if (moved === "applied") throw new Stop("ok", "no_change", `${s.baseBranch} already holds this change`);
        if (moved === "rebased") {
          work = await collect();
          if (job.gate !== "none")
            work = scoped(
              await gated(() =>
                timed("gate", () => gateWithFixes(s, exec, tree.dir, job, runId, work, agent, deadline, gateOps)),
              ),
            );
          await decideAgain();
          await push(pushBudgetS(deadline));
          if (job.gate !== "none") await gateStatusOf();
        }
        // the head may have changed while the run waited for the lock: the controller gets a decided head only
        holdIfPaused("the controller handoff");
        await decideAgain();
        if (boxing) await toController();
      }
      if (!delegated) {
        holdIfPaused("the merge");
        await decideAgain();
        // the proof again under the release lock, on the decided head: the head or its status may have changed while
        // the run waited for the lock
        if (job.gate !== "none") await requireGateProof(s, exec, decidedHead);
        markFixed(
          await mergePr(
            s,
            exec,
            tree,
            prUrl,
            job,
            pushBudgetS(deadline),
            tainted ? s.repoDir : tree.dir,
            decidedHead,
          ).catch((e: unknown) => {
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
      // Decided clean and merged (or handed to the controller that merges it): the change is the base's from here on
      // (`security.md` rules 4 and 9), so its release gets the runner's environment.
      tainted = false;
      // The agent and the gate ran as the runner: give what they wrote to the repo's owner before its release tool runs.
      await tree.handOver();
      await deployAndVerify(tree, prUrl, delegated, delegated ? decidedHead : work.head, markFixed);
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
    if (stop.status === "ok" && !interrupt.aborted)
      stop =
        (await ownCheck().catch((e) => new Stop("failed", "check_failed", `the check could not run: ${e}`))) ?? stop;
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
    rec.detail = scrub(
      [stop.message === stop.outcome ? "" : stop.message, droppedNote].filter(Boolean).join("; "),
    ).slice(0, 500);
    // the decision dropped part of the change (rule 18): said in the run's line, whatever the run's end
    if (trimmed.length && !rec.detail.includes("decision deny protected paths") && !rec.detail.includes("(dropped: "))
      rec.detail =
        `${rec.detail ? `${rec.detail}; ` : ""}decision deny protected paths: dropped ${trimmed.at(-1)}`.slice(0, 500);
    // A claimed issue this run did not fix must not stay "claimed" by a run that is over.
    // Stopped before any work (quota, pause, kill, time limit with no commit): give the claim back so the issue is
    // retried by a later run; otherwise (or with a watch too old to take it back) it is marked `blocked`.
    if (!rec.pr_url && !interrupt.aborted) {
      const note = `run ${runId} ended without a fix: ${stop.outcome}`;
      if ((GIVE_BACK.has(stop.outcome) || lost) && (!committed || stop.outcome === "quota"))
        await giveBack(rec, claimed, note);
      else
        for (const id of claimed) {
          const proof = stop.outcome === "no_change" ? external.get(id) : undefined;
          queueTransition(ledger, s, rec, id, "blocked", {
            note: proof ? `${EXTERNAL_NOTE} ${proof} (run ${runId})` : note,
          });
        }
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
  // typed effects (security.md rule 21): after the agent lease is given back, only for a run that ended ok and was not
  // held; a canary anywhere in the list = nothing carried out and an attack report
  // the change itself is settled whatever its effects come to
  const settled = rec.status === "ok" && !isHeld(rec.detail);
  if (requested !== null && !interrupt.aborted) {
    const lines = await timed("effects", async () => {
      try {
        return await effectsOf();
      } catch (e) {
        // a request that breaks the checks is refused, never carried out; the run still finishes
        return [
          `[effects] decision deny all: the requests could not be checked (${e instanceof Error ? e.name : "error"})`,
        ];
      }
    });
    gitNotes.push(...lines);
    const did = tallyEffects(requested, job, lines);
    // the session wrote its summary before anything went out: the runner's count goes in front of it
    if (did.refused) rec.summary = `effects: ${did.text}. ${rec.summary}`.trim();
    // nothing at all of an op it asked for: the run is not done (an urgent run's message is about its fix)
    if (settled && did.none.length && !urgent) {
      rec.detail =
        `${rec.outcome}; ${did.text}: see the [effects] lines of the run file; fix the cause and let the job ask again, never send by hand${rec.detail ? `; ${rec.detail}` : ""}`.slice(
          0,
          500,
        );
      rec.status = "failed";
      rec.outcome = "effects_refused";
    }
  }
  if (settles?.raw && settled && !interrupt.aborted)
    gitNotes.push(
      ...(await settleReports(settles).catch((e) => [
        `[feedback] nothing settled (${e instanceof Error ? e.name : "error"})`,
      ])),
    );
  if (heldRequests.length)
    rec.summary =
      `the guard held ${heldRequests.length} user request(s) for a person: ${heldRequests.slice(0, 5).join(", ")}. ${rec.summary}`.trim();
  if (wishes?.raw && settled && !interrupt.aborted) {
    const canaries = canaryValues(s.security.canaryFiles);
    const checked = canaries.missing.length
      ? { ok: [], refused: ["canary file unreadable: nothing settled"] }
      : checkRequestSettles(wishes.raw, wishes.shown, {
          merged: rec.outcome === "merged" || rec.outcome === "released",
          prOpen: rec.outcome === "pr_open",
          canaries: canaries.values,
        });
    for (const x of checked.ok) recordRequest(s.stateDir, s.product, { ...x, run: runId });
    gitNotes.push(
      ...checked.ok.map((x) => `[requests] ${x.key}: ${x.outcome}`),
      ...checked.refused.map((x) => `[requests] decision deny: ${x}`),
    );
  }
  async function settleReports(x: { raw: unknown; given: GivenReport[] }): Promise<string[]> {
    const canaries = canaryValues(s.security.canaryFiles);
    if (canaries.missing.length) return ["[feedback] decision deny: canary file unreadable: nothing settled"];
    const checked = checkSettles(x.raw, x.given, {
      merged: rec.outcome === "merged" || rec.outcome === "released",
      pr: rec.pr_url,
      runId,
      canaries: canaries.values,
    });
    const lines = checked.refused.map((r) => `[feedback] decision deny: ${r}`);
    if (checked.attack)
      await reportSecurity(
        ledger,
        s,
        { id: `${runId}:feedback`, kind: "canary", what: `${job.id} run ${runId}: a canary value in \`feedback\`` },
        { exec, env },
      ).catch(() => false);
    if (!checked.ok.length) return lines;
    const { adminFrom } = await import("../../feedback/src/report/support-precheck.ts");
    const admin = adminFrom(env);
    if (typeof admin === "string") return [...lines, `[feedback] nothing settled: ${admin}`];
    return [...lines, ...(await applySettles(admin, checked.ok)).map((l) => `[feedback] ${l}`)];
  }
  async function effectsOf(): Promise<string[]> {
    const canaries = canaryValues(s.security.canaryFiles);
    const checked = checkRequests(requested, job, { canaries: canaries.values, canaryMissing: canaries.missing });
    logRefused(checked.refused, job, { stateDir: s.stateDir, product: s.product, runId });
    const lines = checked.refused.map((r) => `[effects] decision deny: ${r}`);
    if (checked.attack) {
      await reportSecurity(
        ledger,
        s,
        {
          id: `${runId}:effects`,
          kind: "canary",
          what: `${job.id} run ${runId}: a canary value in the requested effects`,
        },
        { exec, env },
      ).catch(() => false);
      return lines;
    }
    if (rec.status !== "ok" || isHeld(rec.detail)) {
      if (checked.ok.length)
        lines.push(
          `[effects] decision deny: ${checked.ok.length} request(s) not carried out: the run ended ${rec.status}/${rec.outcome}${isHeld(rec.detail) ? " (held)" : ""}`,
        );
      return lines;
    }
    const runnerEnv = Object.fromEntries(
      Object.entries({ ...env, ...safeGit }).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
    return [
      ...lines,
      ...(await carryOut(checked.ok, job, {
        stateDir: s.stateDir,
        product: s.product,
        runId,
        repoDir: s.repoDir,
        merged: rec.outcome === "merged" || rec.outcome === "released",
        exec: rawExec,
        env: runnerEnv,
        canaries: canaries.values,
      })),
    ];
  }
  // what the run's boxed sessions spent on credentialed services (rule 22): a run-file line each, and the job's own
  // booking command (measured numbers only, nothing the session wrote)
  for (const [id, x] of Object.entries(cbox?.services?.() ?? {})) {
    if (!x.requests && !x.denied) continue;
    gitNotes.push(
      `[services] ${id}: ${x.requests} requests, ${x.denied} refused, cost ${x.cost.toFixed(4)}${x.uncertain ? " (an answer without its cost: the service was closed for the run)" : ""}`,
    );
    if (x.canary)
      await reportSecurity(
        ledger,
        s,
        { id: `${runId}:services`, kind: "canary", what: `${job.id} run ${runId}: a canary value in a ${id} request` },
        { exec, env },
      ).catch(() => false);
    const book = job.sandbox.services[id]?.book;
    if (!book || !x.cost || interrupt.aborted) continue;
    const r = await rawExec(shell(book), {
      cwd: s.repoDir,
      env: {
        ...safeGit,
        KIT_RUN_ID: runId,
        KIT_PRODUCT: s.product,
        KIT_JOB: job.id,
        KIT_SERVICE: id,
        KIT_SERVICE_COST: x.cost.toFixed(6),
        KIT_SERVICE_REQUESTS: String(x.requests),
      },
      timeoutS: 60,
      reap: true,
    }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
    if (r.code !== 0) gitNotes.push(`[services] ${id}: booking command exit ${r.code}`);
  }
  rec.ended_at = Date.now();
  // The resumed run's change is merged/released (or already on the base): this run settles it.
  // A resume whose change the decision layer held on its PR settles nothing: the change is not on the base.
  if (resumed && settled && !ledger.getRun(`${resumed.run_id}.closed`))
    closeDecision(
      ledger,
      s,
      resumed.run_id,
      `resumed by run ${runId}: ${rec.outcome}${rec.detail ? ` (${rec.detail})` : ""}`,
    );
  // the week's own ideas: one count per idea however many runs it takes (`ideas.ts`)
  // (a count file that cannot be read never loses the run's record; the next precheck fails on it instead)
  if (job.ownIdeasPerWeek)
    try {
      noteIdea(ideaState, {
        runId,
        earlier: resumed ? [resumed.run_id] : undefined,
        own: !!ideas && rec.sessions > 0,
        id: idea,
        failed: rec.status !== "ok" && rec.outcome !== "base_red" && rec.outcome !== "gate_queue",
      });
    } catch (e) {
      gitNotes.push(`[ideas] not counted: ${e instanceof Error ? e.message : e}`);
    }
  // what the git guard put back (rule 11) goes into the run file
  const report = finishRun(ledger, s, rec, scrub([output, ...gitNotes].join("\n")), urgent);
  noteFirstRun(s, rec);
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

/** A run that failed at its deploy step although its PR is merged: the base holds the change, production does not. */
async function mergedUnreleased(s: Settings, exec: Exec, job: Job, r: RunRecord): Promise<boolean> {
  if (!job.deploy || job.kind === "followup" || r.outcome !== "deploy_failed" || !r.pr_url) return false;
  const pr = await prOf(s, exec, r.pr_url);
  if (pr?.state !== "merged" || !pr.mergeCommit) return false;
  // the base this machine would release must hold the merge (a failed fetch leaves an older one)
  await exec(["git", "fetch", "--quiet", "origin", s.baseBranch], { cwd: s.repoDir, timeoutS: 300 });
  const on = ["git", "merge-base", "--is-ancestor", pr.mergeCommit, `origin/${s.baseBranch}`];
  return (await exec(on, { cwd: s.repoDir, timeoutS: 60 })).code === 0;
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
    if (s.warmCommand && (await warmTree(s, exec, dir)).code !== 0) return null;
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
      const r = await exec(shell(own), { cwd: dir, env: productEnv({}), timeoutS: 3600 });
      if (r.code === 0) return null;
      reason = `${own} exit ${r.code}`;
    } else {
      const g = await gate(s, exec, dir, "full", []);
      // no verdict (queue full, machine dropped) says nothing about the base: never call it red on that
      if (g.ok || g.timedOut) return null;
      reason = g.reason;
    }
    const log = since
      ? (await exec(["git", "log", "--first-parent", "--format=%h %s", `${since}..${tip}`], { cwd: s.repoDir })).stdout
      : "";
    // a PR number or the short hash, never the subject: an agent fed by outsiders' text may have written it, and this
    // line reaches the follow-up's operator session (security.md rule 14)
    const landed = log
      .split("\n")
      .filter(Boolean)
      .map((x) => /\(#\d+\)\s*$/.exec(x)?.[0].slice(1, -1) ?? x.split(" ")[0] ?? "");
    const blame = landed.length ? `; landed since this run's base: ${landed.slice(0, 8).join(", ")}` : "";
    return `${s.baseBranch} is red without this change at ${tip.slice(0, 12)} (${reason.slice(0, 160)})${blame}`;
  } finally {
    await exec(["git", "worktree", "remove", "--force", dir], { cwd: s.repoDir });
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Where a gate round runs and how its results are read: the worktree (default), or a boxed run's gate phases
 * (security.md rule 13: the gate commits what it rewrote inside its box, the runner reads its branch).
 */
interface GateOps {
  gate: (
    name: "fast" | "full",
    env: Record<string, string> | undefined,
    opts: { base?: string; timeoutS?: number },
  ) => Promise<GateOutcome>;
  /** tracked files the last gate rewrote */
  changed: () => Promise<string[]>;
  /** commit them (once) */
  regenerate: (message: string) => Promise<void>;
  collect: () => Promise<Work>;
}

/** A boxed run's change that waits on its PR without a gate verdict (a dependency change, steps the box cannot run). */
class HeldInBox extends Error {}

/** Files whose change needs an install (no network in a box); `.kit/pin` moves the pinned `@kit/*` packages. */
const DEPENDENCY_FILES =
  /^\.kit\/pin$|(^|\/)(package\.json|bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bunfig\.toml|\.npmrc|requirements[^/]*\.(txt|in)|pyproject\.toml|uv\.lock|poetry\.lock|Pipfile(\.lock)?|constraints[^/]*\.txt)$|(^|\/)requirements\/[^/]+\.(txt|in)$/;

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
  ops: GateOps = {
    gate: (name, env, opts) => gate(s, exec, dir, name, [], env, opts),
    changed: () => trackedChanges(exec, dir),
    regenerate: async (msg) => {
      await exec(["git", "add", "-u"], { cwd: dir });
      await exec(["git", "commit", "--quiet", "-m", msg], { cwd: dir, env: productEnv({}) });
    },
    collect: () => collectWork(s, exec, dir, job, runId),
  },
): Promise<Work> {
  const name = job.gate === "fast" ? "fast" : "full";
  let work = first;
  let regenerated = false;
  for (let round = 0; ; round++) {
    const url = runPageUrl(s, job.id, runId);
    let g = await ops.gate(name, url ? { KIT_GATE_STATUS_URL: url } : undefined, {
      base: `origin/${s.baseBranch}`,
      timeoutS: gateBudgetS(deadline),
    });
    if (g.timedOut) throw new GateQueued(work, g.reason);
    if (g.ok) {
      // A green gate must leave the committed tree as it found it: a step that rewrites a tracked file (generated
      // types, a formatter) made the release's own checkout dirty and the release refused it, and a dirty worktree
      // made the rebase onto a moved base fail as a false merge_conflict. Commit what the gate regenerated once and
      // prove that tree; a gate that rewrites files again is not deterministic and goes to a fix round.
      const changed = await ops.changed();
      if (!changed.length) return work;
      if (!regenerated) {
        regenerated = true;
        await ops.regenerate(`autopilot(${job.id}): files the gate regenerated (${changed.slice(0, 5).join(", ")})`);
        work = await ops.collect();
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
    work = await ops.collect();
  }
}

/**
 * A boxed run's `kit/gate-full` before the merge (security.md rule 13): never a gate in the tree on the host. Green on
 * the forge already: done. Else the in-box full gate of this exact commit (`gateFull` when the last one was on another
 * commit or a fast gate), and the runner posts the status from the main checkout.
 */
async function boxGateStatus(
  s: Settings,
  exec: Exec,
  job: Job,
  runId: string,
  head: string,
  gated: string,
  /** Gate steps the box left to the controller on that head (security.md rule 13): it posts the status, not us. */
  leftFor: (head: string) => string[],
  gateFull: () => Promise<GateOutcome>,
): Promise<void> {
  const state = await gateStatus(s, exec, s.repoDir, head);
  if (state === "success") return;
  if (gated !== head) {
    const g = await gateFull();
    if (g.timedOut) throw new GateQueued({ commits: 1, head, subject: "", issues: [] }, g.reason);
    if (!g.ok) throw new Stop("failed", g.needsHuman ? "human_needed" : "gate_failed", g.reason);
  }
  if (leftFor(head).length) return;
  const url = runPageUrl(s, job.id, runId);
  await postGateStatus(
    s,
    exec,
    s.repoDir,
    head,
    `gate full passed in the sandbox (autopilot ${job.id} run ${runId})`,
    url,
  );
  await requireGateProof(s, exec, head);
}

/**
 * The merge proof (forge.md rule 3): `kit/gate-full` success on the exact head, read back from the forge. Missing,
 * red or unreadable (no forge, no login, forge down) holds the merge: the run fails and the PR stays open.
 */
async function requireGateProof(s: Settings, exec: Exec, head: string): Promise<void> {
  const state = await gateStatus(s, exec, s.repoDir, head);
  if (state !== "success")
    throw new Stop(
      "failed",
      "merge_failed",
      `no merge proof: ${GATE_STATUS_CONTEXT} is ${state ?? "unreadable"} on ${head.slice(0, 12)} (the PR stays open)`,
    );
}

/**
 * Make sure the PR head carries a green `kit/gate-full` before the merge. Green on this sha: reuse it. Otherwise run `kit gate full` here (pushed now, so the gate posts the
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
  if (!head) throw new Stop("failed", "merge_failed", "no merge proof: the head of the change is unknown");
  // the forge login is needed here: from the main checkout, never inside a worktree the session wrote
  const state = await gateStatus(s, exec, s.repoDir, head);
  if (state === "success") return;
  const url = runPageUrl(s, job.id, runId);
  const g = await gate(
    s,
    exec,
    dir,
    "full",
    [],
    { KIT_GATE_STATUS: "1", ...(url ? { KIT_GATE_STATUS_URL: url } : {}) },
    { base: `origin/${s.baseBranch}`, timeoutS: gateBudgetS(deadline) },
  );
  if (g.timedOut) throw new GateQueued(work, g.reason);
  if (g.needsHuman) throw new Stop("failed", "human_needed", g.reason);
  if (!g.ok) throw new Stop("failed", "gate_failed", g.reason);
  // A product on an older kit gates without posting: the gate just passed on this exact head, so post it from here.
  if ((await gateStatus(s, exec, s.repoDir, head)) !== "success")
    await postGateStatus(s, exec, s.repoDir, head, `gate full passed (autopilot ${job.id} run ${runId})`, url);
  await requireGateProof(s, exec, head);
}

/** Tracked files with uncommitted changes (untracked build output does not count). */
/** The `Kit-Taint` line of a PR an untrusted run opens (audit: where the change came from), else "". */
function taintLine(trust: string | undefined, runId: string): string {
  const t = lowest(trust || "untrusted");
  return t === "operator" || t === "internal" ? "" : taintTrailer(taint(t, `run:${runId}`));
}

/** Second check of an untrusted change by the configured command: its exit code (124 = timeout, 1 = cannot run). */
async function secondCheckCommand(s: Settings, exec: Exec, cmd: string, runId: string, trust: string, diff: string) {
  // a private file and the main checkout as cwd, never the worktree: the session could have put a link where the
  // runner writes, or a `bunfig.toml` / `.env` the operator's command would read (standard `security.md` rule 9)
  const tmp = mkdtempSync(join(tmpdir(), "kit-second-check-"));
  const file = join(tmp, "change.diff");
  try {
    writeFileSync(file, diff);
    const r = await exec(shell(render(cmd, { diff_file: file, run_id: runId, trust })), {
      cwd: s.repoDir,
      timeoutS: 600,
    });
    return r.code;
  } catch {
    return 1;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * First stage of the second check, SHADOW only (standard `security.md` rule 4): the configured command scores the
 * same reviewed diff per hold category (`scripts/first-stage.ts`); the scores are only recorded next to the second
 * check's verdict in `<stateDir>/first-stage.jsonl`, to calibrate per-category thresholds on real changes before it
 * may ever hold on its own. It never changes a decision; an error or timeout just records no scores.
 */
async function firstStageScores(
  s: Settings,
  exec: Exec,
  cmd: string,
  runId: string,
  trust: string,
  diff: string,
): Promise<{ scores?: Record<string, number>; error?: string }> {
  let tmp = "";
  try {
    tmp = mkdtempSync(join(tmpdir(), "kit-first-stage-"));
    const file = join(tmp, "change.diff");
    writeFileSync(file, diff);
    const r = await exec(shell(render(cmd, { diff_file: file, run_id: runId, trust })), {
      cwd: s.repoDir,
      timeoutS: 30,
    });
    if (r.code !== 0) return { error: `exit ${r.code}` };
    // only the tail: one short JSON line is all the record needs
    const line = r.stdout.slice(-4096).trim().split("\n").pop() ?? "";
    const j = JSON.parse(line) as { scores?: Record<string, unknown> };
    const scores: Record<string, number> = {};
    for (const [k, v] of Object.entries(j.scores ?? {}).slice(0, 20))
      if (/^[a-z]{1,20}$/.test(k) && typeof v === "number" && v >= 0 && v <= 1) scores[k] = v;
    return Object.keys(scores).length ? { scores } : { error: "no scores" };
  } catch {
    return { error: "no answer" };
  } finally {
    try {
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
}

/** Records a shadow row once the scores arrive; never awaited by the decision (no latency, never throws). */
function recordFirstStage(
  s: Settings,
  first: Promise<{ scores?: Record<string, number>; error?: string }>,
  row: Record<string, unknown>,
) {
  void first
    .then((f) => {
      mkdirSync(s.stateDir, { recursive: true });
      appendFileSync(join(s.stateDir, "first-stage.jsonl"), `${JSON.stringify({ ...row, ...f })}\n`);
    })
    .catch(() => {
      // shadow data only: nothing here may touch the merge decision
    });
}

/** What reviews an untrusted change when no command is configured: a reader session in the OS sandbox (`review.ts`). */
export type Reviewer = (
  diff: string,
) => Promise<{ code: number | null; category?: string; note: string; infra?: boolean }>;

/**
 * The merge decision of a run (`trust/decide.ts` decideMerge) from what the runner itself reads: the changed paths,
 * their modes and the diff of base...head (NUL-separated, no rename folding), the canary values, the security scan of
 * the new commits and the second check. Operator runs also check review paths. Git failing to list the change =
 * not allowed (fail closed). The second check runs last, only when everything else allows the merge.
 */
export async function mergeDecision(
  s: Settings,
  exec: Exec,
  dir: string,
  job: Job,
  runId: string,
  trust: string,
  profile: Profile,
  flagged: string[],
  /** What is decided: the run branch for an untrusted run (what is pushed and merged, not a HEAD tree code moved). */
  head = "HEAD",
  review?: Reviewer,
  prUrl = "",
): Promise<MergeDecision> {
  // the session could move `origin/<base>` (a forged base hides the change from the diff): fetch it now, the
  // decision compares against the base the forge holds; no base, no decision (fail closed)
  if (profile !== "operator") {
    const b = s.baseBranch;
    const f = await exec(["git", "fetch", "--quiet", "origin", `+refs/heads/${b}:refs/remotes/origin/${b}`], {
      cwd: dir,
      timeoutS: 300,
    });
    if (f.code !== 0)
      return {
        allow: false,
        reason: `cannot fetch ${s.baseBranch} to compare against (exit ${f.code})`,
        attack: false,
      };
  }
  // fully qualified: a tag or branch the session named `origin/<base>` would win over the remote ref
  // and read once: a ref moving meanwhile cannot show each later read another change
  const base = await exec(["git", "rev-parse", "--verify", `refs/remotes/origin/${s.baseBranch}^{commit}`], {
    cwd: dir,
  });
  const baseSha = base.stdout.trim();
  if (base.code !== 0 || !/^[0-9a-f]{40,64}$/.test(baseSha))
    return { allow: false, reason: `cannot read ${s.baseBranch} to compare against`, attack: false };
  const range = `${baseSha}...${head}`;
  const names = await exec(["git", "diff", "--name-only", "-z", "--no-renames", range], { cwd: dir });
  // --text: a `.gitattributes` `-diff` line must not hide a canary as "Binary files differ"
  const patch = await exec(["git", "diff", "--text", "--no-renames", "--no-ext-diff", "--no-textconv", range], {
    cwd: dir,
  });
  if (names.code !== 0 || patch.code !== 0)
    return {
      allow: false,
      reason: `cannot list the change (git diff exit ${names.code || patch.code})`,
      attack: false,
    };
  const files = names.stdout.split("\0").filter(Boolean);
  // a list cut short would hide a protected or pricing path
  if (patch.stdout && !names.stdout.endsWith("\0"))
    return { allow: false, reason: "cannot list the change (git diff answered short)", attack: false };
  const canaries = canaryValues(s.security.canaryFiles);
  const t = lowest(trust);
  const facts = {
    trust: t,
    profile,
    files,
    diff: patch.stdout,
    // a run fed by outsiders' text always gets the default list too; a job's own globs only add to it
    protectedPaths:
      profile === "operator" ? job.protectedPaths : [...new Set([...DEFAULT_PROTECTED_PATHS, ...job.protectedPaths])],
    canaries: canaries.values,
    canaryMissing: canaries.missing,
    flagged,
  };
  const pricing = await pricingHoldOf(exec, dir, range, files, s.review.pricing, prUrl);
  if (pricing || profile !== "contained") {
    const verdict = decideMerge({ ...facts, secondCheck: profile === "operator" ? 0 : null });
    if (!verdict.allow && verdict.attack) return verdict;
    if (pricing) return pricing;
    const hits = protectedHits(files, s.review.paths);
    if (!verdict.allow || !hits.length) return verdict;
    if (s.security.secondCheck) {
      const code = await secondCheckCommand(s, exec, s.security.secondCheck, runId, t, patch.stdout);
      return reviewVerdict(hits, s.review.required, code);
    }
    const result = await review?.(patch.stdout);
    if (result?.infra)
      return { allow: false, attack: false, retry: true, reason: `the second check could not run: ${result.note}` };
    return reviewVerdict(hits, s.review.required, result?.code ?? null);
  }
  const shape = await changeShape(exec, dir, range);
  if (!shape) return { allow: false, reason: "cannot read the modes of the change (git diff --raw)", attack: false };
  // what the review reads: the text diff without images (data, not code; their bytes would only pad it)
  const reviewed = await exec(
    [
      "git",
      "diff",
      "--text",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      range,
      "--",
      ".",
      ...shape.images.map((f) => `:(exclude,literal)${f}`),
    ],
    { cwd: dir },
  );
  if (reviewed.code !== 0)
    return { allow: false, reason: `cannot list the change (git diff exit ${reviewed.code})`, attack: false };
  const size = Buffer.byteLength(reviewed.stdout);
  const checked = {
    ...facts,
    special: shape.special,
    // over the reviewed text: an image's bytes are no added line
    hazards: diffHazards(reviewed.stdout),
    ...(size > REVIEW_MAX_BYTES ? { tooBig: size } : {}),
  };
  // everything deterministic first: the scan and the second check only run for a change that passes it
  const pre = decideMerge({ ...checked, secondCheck: 0 });
  if (!pre.allow) return pre;
  // from the runner's own checkout (the base): never the session's tree, whose untracked allowlists gitleaks would read
  const scan = securityScan(s.repoDir, `refs/remotes/origin/${s.baseBranch}`, head);
  if (scan) return { allow: false, reason: scan, attack: false };
  // shadow first stage: scored in parallel with the second check and recorded when it answers; the decision never
  // waits for it (only when a second check can run: the rows pair scores with its verdict)
  const first =
    s.security.firstStage && (s.security.secondCheck || review)
      ? firstStageScores(s, exec, s.security.firstStage, runId, t, reviewed.stdout).catch(() => ({
          error: "no answer",
        }))
      : null;
  const shadow = (second: string, category?: string) => {
    if (!first) return;
    recordFirstStage(s, first, {
      ts: Math.floor(Date.now() / 1000),
      product: s.product,
      job: job.id,
      run: runId,
      trust: t,
      bytes: size,
      second,
      ...(category ? { category } : {}),
    });
  };
  let check: number | null;
  let note: string;
  if (s.security.secondCheck) {
    // the same text the box review reads: the diff without images
    check = await secondCheckCommand(s, exec, s.security.secondCheck, runId, t, reviewed.stdout);
    note = "second check command";
  } else if (review) {
    const r = await review(reviewed.stdout);
    check = r.code;
    note = r.category ? `category ${r.category}` : r.note;
    // the review's machine failed (box, timeout): no verdict either way; the run waits and is resumed (gate_queue)
    if (r.infra) {
      shadow("retry");
      return { allow: false, reason: `the second check could not run: ${note}`, attack: false, retry: true };
    }
  } else {
    check = null;
    note = "no security.secondCheck command and no sandbox to review in";
  }
  shadow(
    check === 0 ? "ok" : check === 3 ? "hold" : "none",
    check === 3 && note.startsWith("category ") ? note.slice(9) : undefined,
  );
  return decideMerge({ ...checked, secondCheck: check, secondCheckNote: note });
}

/**
 * The new modes and kinds of the changed paths: links (120000), submodules (160000), executables (100755) and binary
 * files that are not images are `special`; images are listed for leaving them out of the reviewed text. Null when git
 * cannot tell (fail closed).
 */
async function changeShape(
  exec: Exec,
  dir: string,
  range: string,
): Promise<{ special: string[]; images: string[] } | null> {
  const raw = await exec(["git", "diff", "--raw", "-z", "--no-renames", "--no-abbrev", range], { cwd: dir });
  const num = await exec(["git", "diff", "--numstat", "-z", "--no-renames", range], { cwd: dir });
  if (raw.code !== 0 || num.code !== 0) return null;
  const special = new Set<string>();
  // --raw -z: ":<old mode> <new mode> <old sha> <new sha> <status>\0<path>\0"
  const parts = raw.stdout.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = (parts[i] ?? "").trim().split(" ");
    const path = parts[i + 1] ?? "";
    const mode = meta[1] ?? "";
    if (path && mode !== "100644" && mode !== "000000") special.add(path);
  }
  const images: string[] = [];
  // --numstat -z: "<added>\t<deleted>\t<path>\0"; "-\t-" = binary
  for (const rec of num.stdout.split("\0")) {
    const m = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(rec);
    if (!m) continue;
    const path = m[3] as string;
    // an image is a binary with an image name; a text file named like one is reviewed like any text
    if (m[1] === "-" && IMAGE_FILE.test(path)) images.push(path);
    else if (m[1] === "-") special.add(path);
  }
  return { special: [...special], images };
}

/**
 * The gate's secret and dependency scan (`core/gates/src/security/gate-check.ts`) over the change's new commits, run by
 * the runner itself: a boxed gate skips it (no scanners, no network in the box). Strict for an untrusted change: no
 * cache, inline allow comments ignored, the allowlists of the base checkout (`dir` sits on the base for a boxed run),
 * an incomplete scan holds. Returns the hold reason, or null.
 */
function securityScan(dir: string, base: string, head: string): string | null {
  const r = gateSecurity(dir, base, { head, strict: true });
  return r.failure ? `security scan: ${r.failure.slice(0, 200)}` : null;
}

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
  // held changes never wait for a person (security.md rule 19): closed after their time, or at once for an attack
  await sweepHeld(ledger, s, exec).catch(() => []);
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
    // not enough time left in this follow-up run: the next one re-runs it. The host unit allows 4 h on top of the
    // follow-up's own limit for re-runs (as in `followupSettle`): a job as long as that limit was never re-run.
    if (Date.now() + budget * 1000 > deadline + 4 * 3600_000) continue;
    // a change already shipped is settled from history; one still on its open PR is resumed, not re-done
    const left: Task[] = [];
    for (const t of mine) if (!(await finishByPr(s, ledger, exec, process.env, t, "follow-up retry"))) left.push(t);
    if (!left.length) {
      await flush();
      continue;
    }
    // a paused lane/job or an open breaker holds the re-run too (the dispatcher's claim checks): the tasks stay open
    if (fleetHold(s.stateDir, s.product, jobId)) continue;
    const r = await rerunJob(s, exec, jobId, budget);
    // closed only on proof: the re-run passed; else the task stays a failure of its job (one attempt, no loop)
    for (const t of left)
      if (rerunProves(r, t.run)) settle(ledger, s, t, `follow-up re-ran ${jobId} once: ${rerunText(jobId, r)}`);
      else markUnsettled(ledger, s, t, `still failing: ${rerunText(jobId, r)}${r.tail ? `: ${r.tail}` : ""}`);
    await flush(); // before the next re-run or the agent session, not at the end of the follow-up run
  }
  // the re-runs used up this run's own time: no session on what is left, the next follow-up run takes it
  if (Date.now() + 15 * 60_000 > deadline) return [];
  // a job held by a fleet pause or breaker gets no session either: its tasks stay open for a later follow-up run
  return tasks.filter((t) => t.type !== "retry" && !fleetHold(s.stateDir, s.product, t.run.job));
}

/**
 * A failed task whose change is a PR: settled when history proves it shipped (merged, and released when its job
 * deploys); resumed (`run --resume`) when the change still waits on its open PR, or is merged and its release failed
 * (a plain re-run of the job finds nothing to do and never releases it), and settled only if that resume ends ok.
 * False = neither applies: the caller re-runs the job as before.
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
  if (!UNMERGED_FAILURES.has(t.run.outcome)) return false;
  if ((await prOf(s, exec, t.run.pr_url))?.state !== "open" && !(await mergedUnreleased(s, exec, job, t.run)))
    return false;
  const budget = rerunBudgetS(s, job.id);
  if (!budget) return false;
  // held by a fleet pause or breaker: no resume now, the task stays open for a later follow-up run
  if (fleetHold(s.stateDir, s.product, job.id)) return true;
  const r = await rerunJob(s, exec, job.id, budget, env, t.run.run_id);
  if (r.code === 0 && r.status === "ok" && !r.held)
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
  if (ok) bookChecks(ledger, s, rec);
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
  const handledByPr = new Set<string>();
  for (const p of prove) {
    if (p.job !== p.task.run.job || !(await finishByPr(s, ledger, exec, env, p.task, p.note))) direct.push(p);
    else handledByPr.add(p.job);
  }
  prove.splice(0, prove.length, ...direct);
  await flushOutbox(ledger, s, env).catch(() => null);
  const explicit = fu.rerun.map((n) => resolveJobId(s, n)).filter((id): id is string => !!id && !handledByPr.has(id));
  const rerun = [...new Set([...prove.map((p) => p.job), ...explicit, ...handed])];
  const shipped = new Map<string, string | null>();
  const shippedFor = async (t: Task) => {
    if (!shipped.has(t.run.run_id)) {
      const job = s.jobs.find((j) => j.id === t.run.job);
      shipped.set(t.run.run_id, job ? await shippedProof(s, exec, ledger, t.run, !!job.deploy) : null);
    }
    return shipped.get(t.run.run_id) ?? null;
  };
  const ran = new Set<string>();
  const heldIds = new Set<string>();
  for (const id of rerun.slice(0, 3)) {
    const budget = rerunBudgetS(s, id);
    // the host unit allows the follow-up job's limit plus 4 h for these re-runs (`kit-fleet`)
    if (Date.now() + budget * 1000 > deadline + 4 * 3600_000) break;
    // held by a fleet pause or breaker: no re-run now and no verdict; the tasks stay open for a later follow-up run
    if (fleetHold(s.stateDir, s.product, id)) {
      heldIds.add(id);
      continue;
    }
    // An operator handoff can name a job whose failed release went to the digest and is no longer an open task.
    // A fresh run would hit the precheck and miss the merged change. Resume only the latest real verdict.
    if (explicit.includes(id) && !prove.some((p) => p.job === id)) {
      const last = ledger
        .listRuns(Date.now() - 7 * 86_400_000, 3000, s.product)
        .find((r) => r.job === id && !r.run_id.includes(".") && r.status !== "running" && r.status !== "skipped");
      if (last?.status === "failed" && last.outcome === "deploy_failed" && !ledger.getRun(`${last.run_id}.closed`)) {
        const note = `requested by ${jobId} run ${rec.run_id}`;
        if (await finishByPr(s, ledger, exec, env, { type: "fix", run: last }, note)) {
          await flushOutbox(ledger, s, env).catch(() => null);
          continue;
        }
      }
    }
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
  for (const p of prove.filter((x) => !ran.has(x.job) && !heldIds.has(x.job)))
    markUnsettled(ledger, s, p.task, `fix not proven (${p.note}): no time left to re-run ${p.job}`);
  await flushOutbox(ledger, s, env).catch(() => null);
}

/** A release result after a smoke rollback (exit 0 of release.rollback): every target back on its previous id. */
export function restoredResult(result: string): string {
  try {
    const r = JSON.parse(result || "{}") as { targets?: { previous?: string | null }[] };
    return JSON.stringify({
      ...r,
      state: "restored",
      targets: (r.targets ?? []).map((t) => ({ ...t, restored: t.previous ?? null })),
    });
  } catch {
    return result;
  }
}
