/** Public types of the autopilot runner. `kit.config.ts` holds an `autopilot` key of type `AutopilotConfig`. */

import type {
  AutopilotConfig,
  BlogWeekly,
  EffectSpec,
  JobConfig,
  ReportConfig,
  RequestSource,
  ServiceSpec,
  TriggerConfig,
} from "../../config/src/autopilot.ts";
import type { Advisor } from "./advisor.ts";

export * from "../../config/src/autopilot.ts";

/** Everything resolved, no optionals: what the pipeline works with. */
export interface Job
  extends Required<
    Omit<
      JobConfig,
      | "schedule"
      | "prompt"
      | "verify"
      | "effort"
      | "model"
      | "precheck"
      | "ownIdeasPerWeek"
      | "requests"
      | "watch"
      | "lane"
      | "inputs"
      | "profile"
      | "minIntervalH"
    >
  > {
  schedule: string | null;
  /** Input channels from kit.config (`JobConfig.inputs`), else unset (the kind's list, `trust/table.ts`). */
  inputs?: string[];
  /** A stricter profile from kit.config, else unset (the trust decides). */
  profile?: "contained" | "reader";
  /** What a boxed session may reach besides the model (`JobConfig.sandbox`, kind default). */
  /** Typed effects the session may request (`JobConfig.effects`, checked); empty = none. */
  effects: Record<string, EffectSpec>;
  sandbox: { hosts: string[]; prefetch?: string; services: Record<string, ServiceSpec> };
  /** Fleet lane from kit.config (`JobConfig.lane`), else unset (the kind decides). */
  lane?: string;
  /** Least hours between two shipped runs (`JobConfig.minIntervalH`), else unset. */
  minIntervalH?: number;
  /** The job's own check-in project, else null (the product's `watch.project` / `watch.keyEnv`). */
  watch: { project: string; keyEnv: string } | null;
  precheck: string | null;
  /** Own ideas a feature job may start per week (`ideas.ts`), else unset (requests only). */
  ownIdeasPerWeek?: number;
  /** Request sources of a feature job (`requests.ts`), else unset. */
  requests?: RequestSource[];
  prompt: string | null;
  verify: { url: string | null; run: string | null; timeoutS: number } | null;
  effort: string | null;
  model: string | null;
  /** Resolved allow-list: the job's own, else `agent.toolsets`. */
  toolsets: string[];
}

export interface Settings {
  product: string;
  /** Fleet lanes opt-out from kit.config (`AutopilotConfig.fleet`). */
  fleet?: { off?: boolean; lanes?: Partial<Record<string, boolean>> };
  repoDir: string;
  /** Directory of this module (`kit/core/autopilot` in a product). */
  moduleDir: string;
  jobs: Job[];
  agent: {
    command: string | null;
    /** Enforcing agent host of sandboxed sessions (`agent.contained`, host `KIT_AGENT_CONTAINED`; `security.md` rule 10). */
    contained: string | null;
    env: Record<string, string>;
    profile: string | null;
    toolsets: string[];
    quotaExitCodes: number[];
    lostQuietS: number;
  };
  /** Declared environment of this runner, or `unknown`. Cost goes to cashbook only from `production`. */
  environment: string;
  pr: { open: string; merge: string };
  stateDir: string;
  dailyBudgetUsd: number | null;
  review: Required<NonNullable<AutopilotConfig["review"]>>;
  quotaPauseMin: number;
  /** Agent-session leases of the machine (host `KIT_MAX_AGENT_RUNS`, else the product's `maxAgentRuns`, default 2). */
  maxAgentRuns: number;
  /** Leases this product may hold at once (its `maxAgentRuns`, never above `maxAgentRuns`). */
  agentShare: number;
  /** Where `maxAgentRuns` came from: the host file/environment or (no host value) the product config. */
  agentCapFrom: "host" | "product";
  hostCaps: string[];
  host: string;
  baseBranch: string;
  warmCommand: string;
  worktrees: { dir: string; owner: string | null };
  kitCommand: string;
  /** `eventsOff`: why this runner sends nothing to watch's hub feeds (run events, check-ins, job inventory), or "" when
   * it does (`config.ts` `eventsOff`: a scratch state dir without `KIT_AUTOPILOT_EVENTS=1`). */
  watch: {
    url: string | null;
    project: string;
    tokenEnv: string;
    readTokenEnv: string;
    keyEnv: string;
    eventsOff: string;
  };
  cashbook: { url: string | null; client: string; secretEnv: string; op: string; project: string };
  report: Required<Omit<ReportConfig, "quietHours">> & { quietHours: string | null };
  trigger: Required<TriggerConfig> | null;
  /** Self-handling on (`AutopilotConfig.followup`). */
  followup: boolean;
  /** Search collector entry and post-release submit (`AutopilotConfig.search`), or null. */
  search: { schedule: string | null; command: string; submit: string | null } | null;
  /** Blog image command (`AutopilotConfig.blog.imageCommand`), or null for none. */
  blogImageCommand: string | null;
  /** Folder prefixes for runner-made images (`AutopilotConfig.blog.imageDirs`) and the image unit's host binds
   * (`KIT_BLOG_IMAGE_BINDS`, env or host file). */
  blogImageDirs: string[];
  blogImageBinds: string;
  /** The weekly post numbers (`AutopilotConfig.blog.weekly`), or null when the product sets none. */
  blogWeekly: Required<BlogWeekly> | null;
  /** Decision layer (standard `security.md`): canary files (config + host `KIT_CANARY_FILES`) and the second check. */
  security: {
    canaryFiles: string[];
    secondCheck: string | null;
    firstStage: string | null;
    treeEnv: string[];
    hostSteps: string[];
  };
  /** The host's second-opinion advisor (`advisor.ts`), or null for none. */
  advisor: Advisor | null;
}

export type RunStatus = "running" | "ok" | "failed" | "skipped" | "timeout" | "abandoned";

export interface RunRecord {
  run_id: string;
  product: string;
  job: string;
  kind: string;
  host: string;
  model: string | null;
  status: RunStatus;
  /** Short machine reason: `merged`, `pr_open`, `released`, `no_change`, `gate_failed`, `agent_error`, ... */
  outcome: string;
  /** Short reason of a failure (never logs). */
  detail: string;
  started_at: number;
  ended_at: number | null;
  timeout_s: number;
  /** Agent command invocations: 1 + fix rounds. */
  sessions: number;
  /** Usage as reported by the agent host; all 0 when the host reports none. */
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  cost_known?: boolean;
  limits?: string;
  pr_url: string | null;
  issues: string[];
  /** Bug runs: the Watch issues the session was asked to work on. An attempt counts here even when it names none. */
  inputs?: string[];
  /** Seconds per phase: worktree, agent, gate, deploy. */
  phases: Record<string, number>;
  /** One or two sentences from the agent's `.autopilot/result.json`, and what a human must do (may be empty). */
  summary: string;
  action: string;
  /** Merged commit and released version of this run (not ledger columns: they travel in the `autopilot.run` event). */
  commit?: string | null;
  release?: string | null;
  /**
   * What the follow-up job does with this run (`asks.ts` handoffOf, set when the run is recorded with self-handling
   * on): `retry` (environmental failure: re-run once), `followup` (agent session: fix it or do the operator ask),
   * `left` (a follow-up run that could not finish something: shown as failed), "" nothing.
   */
  handoff?: string;
  /**
   * Trust of what the run read (`trust/table.ts`: operator | internal | untrusted | hostile), decided by the runner
   * when the run starts, never by the agent. Asks of the run carry it to the follow-up job (lineage). "" = an older
   * row: the kind's trust (`adhoc` = a person = operator).
   */
  trust?: string;
  /**
   * Follow-up runs only: the task run ids it settled, the jobs to re-run after it and the issues that wait for a dated
   * check (result.json `done`/`rerun`/`waits`).
   */
  followup?: { done: string[] | null; rerun: string[]; waits?: DatedCheck[] };
}

/** An open issue nobody can take further before a known time (a user's next start, a vendor's date): checked at `until`. */
export interface DatedCheck {
  issue: string;
  /** ISO time of the check. */
  until: string;
  note: string;
}

/** Exit codes of the autopilot CLI. 0-5 follow the kit CLI contract; 75 = skipped (EX_TEMPFAIL), not a failure. */
export const EXIT = { ok: 0, error: 1, login: 2, human: 3, confirm: 4, checks: 5, skipped: 75 } as const;

/** Runs a command and returns its result. Injected so tests can replace commands. */
export type Exec = (
  cmd: string[],
  opts?: {
    cwd?: string;
    env?: Record<string, string>;
    timeoutS?: number;
    stdin?: string;
    /** `env` is the whole environment of the command, nothing of the runner's own is added (`trust/env.ts`). */
    cleanEnv?: boolean;
    /** Kill what the command left running in its process group when it exits (an agent session's background jobs). */
    reap?: boolean;
  },
) => Promise<{ code: number; stdout: string; stderr: string }>;
