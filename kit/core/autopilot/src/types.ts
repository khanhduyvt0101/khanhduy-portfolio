/** Public types of the autopilot runner. `kit.config.ts` holds an `autopilot` key of type `AutopilotConfig`. */

import type { Advisor } from "./advisor.ts";

export type JobKind =
  | "bugfix"
  | "feature"
  | "release"
  | "blog"
  | "insights"
  | "growth"
  | "keywords"
  | "security"
  | "support"
  | "support-research"
  | "kit-update"
  | "extended"
  | "followup"
  | "custom";
export const JOB_KINDS: readonly JobKind[] = [
  "bugfix",
  "feature",
  "release",
  "blog",
  "insights",
  "growth",
  "keywords",
  "security",
  "support",
  "support-research",
  "kit-update",
  "extended",
  "followup",
  "custom",
];

/** What happens to the branch after a green gate. */
export type MergePolicy = "pr" | "auto" | "controller" | "none";

export interface JobConfig {
  /** Unique per product, `[a-z0-9-]`. Scheduler entries, ledger rows and reports use it. */
  id: string;
  kind: JobKind;
  /**
   * Fleet lane that schedules this job on a host with fleet lanes (`autopilot.md` rule 19): `care`, `release`,
   * `growth`, `custom`, `digest` or `platform`. Default: from the kind (`fleet/lanes.ts laneOf`).
   */
  lane?: string;
  /**
   * UTC. `daily HH:MM` | `weekly <mon..sun> HH:MM` | `hourly :MM` | `every <N>m` (N divides 60) | a 5-field cron
   * expression.
   */
  schedule?: string;
  /** Prompt file relative to the repo root. Default: `autopilot/prompts/<kind>.md`, then the kit prompt. */
  prompt?: string;
  model?: string;
  effort?: string;
  /** Turn cap handed to the agent host as `{max_turns}`. */
  maxTurns?: number;
  /** Budget in USD handed to the agent host as `{max_budget_usd}`; a run above it is flagged in the digest. */
  maxBudgetUsd?: number;
  /** Wall-clock limit of the whole run in minutes. The runner kills the agent command when it is over. */
  timeoutMin?: number;
  /** Host capabilities the job needs: any name a gate step's `host` takes (simulator, xcode, own: `buildq`). */
  needs?: string[];
  /** Gate run after the agent finishes (default `full`; `none` for jobs that change no code). */
  gate?: "fast" | "full" | "none";
  merge?: MergePolicy;
  /**
   * Globs of paths this job may change only through a reviewed PR (never merged by the run). Default: the list in
   * `untrusted.ts` for jobs fed by outsiders' text (kind `support`), none otherwise; `[]` turns it off.
   */
  protectedPaths?: string[];
  /**
   * Input channels this job reads (`trust/table.ts` CHANNELS; standard `security.md`). Default: its kind's list. The
   * run's trust is the lowest of them; untrusted runs get the contained profile (protected paths, merge rules).
   */
  inputs?: string[];
  /** A stricter capability profile than the trust of its inputs gives (`reader`); never a looser one. */
  profile?: "contained" | "reader";
  /**
   * What a boxed session of this job may reach besides the model (standard `security.md` rule 15): `hosts` = host
   * name globs on 443 through the runner's egress endpoint (`*` = any public name; TLS end to end, no credential).
   * Default: the kind's (`growth`, `blog`: `["*"]`), else none.
   */
  /**
   * What a boxed session may reach besides the model (security.md rules 15, 20): public `hosts` through the egress
   * endpoint, and `prefetch`, a command the runner runs before the session (main checkout, the runner's environment)
   * whose output the session gets in its prompt as data.
   */
  sandbox?: {
    hosts?: string[];
    prefetch?: string;
    /**
     * Credentialed APIs the job's first boxed session may call through the runner (security.md rule 22): id ->
     * upstream, credential env names, allowed endpoints and caps. The credential never enters the box.
     */
    services?: Record<string, ServiceSpec>;
  };
  /**
   * Typed effects (standard `security.md` rule 21): actions that leave the run (a mail, a store update, a listing)
   * which the session only REQUESTS in `.autopilot/effects.json` (`[{op, args}]`). After the run the runner checks
   * each request against this table and carries out the allowed ones with the operator's command, outside the box
   * and with the runner's credentials; the session never holds them. Keys are op names.
   */
  effects?: Record<string, EffectSpec>;
  /**
   * Zero-token check before anything else: one command in the repo. A non-zero exit means "nothing to do": no
   * worktree, no agent session, no ledger row, no report, exit 0. Unset = always run, except kinds `bugfix` and
   * `feature`, which default to their real-signal precheck (`config.ts` SIGNAL_PRECHECKS); `null` = always run.
   */
  precheck?: string | null;
  /**
   * After the merge: `true` runs `kit gate deploy --strict`; `{ platforms }` adds `--platform a,b` (the packs this job
   * releases, so another pack's missing host capability does not block it); `{ run }` runs the product's own release
   * command instead, killed after `timeoutS` seconds (default 1800). `merge: "controller"` requires `{ run }` and
   * hands it the open PR and gated `KIT_PR_HEAD` before merge, with `KIT_COMMIT` blank. Its final stdout line is
   * the full merge SHA, which Kit confirms before running `verify` with that SHA as `KIT_COMMIT`.
   * `requires`: env var names and tools the release needs beyond what its command line names; the release preflight
   * (`kit doctor release`, run before the merge) fails the run as an environment problem when one is missing.
   * Release contract (exit codes, lock, merge freeze): docs/standards/release-contract.md.
   */
  deploy?:
    | boolean
    | { platforms: string[] }
    | {
        run: string;
        timeoutS?: number;
        requires?: { env?: string[]; tools?: string[] };
        /**
         * `merge: "controller"` only: command that judges the base branch alone (run in a worktree at its tip; exit 0 =
         * green) when `run` fails before the merge. Default `kit gate full`. A red base parks the run (`base_red`).
         */
        baseCheck?: string;
      };
  /**
   * After the deploy gate, with no agent session open. `run`: one command in the worktree that blocks until the
   * thing is done and exits 0 (a pack's poll script: store processing, notarization); its environment has
   * `KIT_PR_URL`, `KIT_COMMIT`, `KIT_RUN_ID`, `KIT_JOB`, `KIT_PRODUCT`. `url`: polled until it answers 2xx.
   * `timeoutS` bounds each (default 300).
   */
  verify?: { url?: string; run?: string; timeoutS?: number };
  /** Take work from the watch urgent queue (claims one issue before the agent starts). */
  source?: "watch-urgent" | "none";
  /** Tool groups this job's session may use (`{toolsets}`). Default: `autopilot.agent.toolsets`. Widen per job only. */
  toolsets?: string[];
  /**
   * Offer the host's second-opinion advisor (`KIT_ADVISOR_CMD`, standard `product-decisions.md` rule 8) in this
   * job's prompt. Default: on for kinds `feature` and `growth`; set it on a product's own marketing jobs (launch,
   * positioning, copy, retro). The prompt shows nothing when the host has no advisor.
   */
  advisor?: boolean;
  /**
   * Watch project of this job's dead-man check-in and monitor when not the product's (`watch.project`): e.g. the
   * care jobs of a shared service, whose missed slots belong in that service's project and not in the product's
   * issue queue (its bugfix job would take them). `keyEnv`: that project's ingest key, sent with the check-in; the
   * monitor is registered with `watch.tokenEnv`, which must write that project too. Run events stay in the product's.
   */
  watch?: { project: string; keyEnv: string };
}

/** Where reports go besides the file log. See `docs/standards/reporting.md`. */
export type ReportSink =
  /** JSON POST `{text, content, product, job, severity}` to the URL held in the named environment variable. */
  | { type: "webhook"; urlEnv: string }
  /** The message is piped to this command's stdin (for example the agent host's own send command). */
  | { type: "command"; run: string }
  /**
   * The message as one mail: JSON POST `{to, subject, text, html}` to the mail hook whose URL is held in `urlEnv`
   * (any HTTP endpoint that sends mail, e.g. the kit's `services/watch/mail-relay`); the optional secret in
   * `secretEnv` goes in the `authorization: Bearer` and `x-watch-relay-secret` headers. No SMTP, no vendor SDK.
   */
  | { type: "mail"; to: string; urlEnv: string; secretEnv?: string };

export interface ReportConfig {
  /** Language the agent writes its summary in, and the key of the phrase table (built in: `en`). */
  language?: string;
  /** Overrides or translations of the runner's phrases (keys: see PHRASES in `report.ts`). */
  phrases?: Record<string, string>;
  sinks?: ReportSink[];
  /** Hard cap of one message in characters (default 600). The full text is in the run's detail file. */
  maxChars?: number;
  /** The same failure (product + job + outcome) is sent once per window; repeats only count (default 24). */
  dedupeWindowH?: number;
  /** Local time range without sends, `HH:MM-HH:MM`. Held messages go out on the first run or digest after it. */
  quietHours?: string;
  /** IANA timezone for `quietHours` (default UTC). */
  timezone?: string;
  /** Schedule of the daily digest, same grammar as a job schedule (default `daily 01:45`). */
  digestAt?: string;
}

export interface AutopilotConfig {
  /** Fleet id. Defaults to the product id of `.kit/manifest.json`. */
  product?: string;
  /**
   * Fleet lanes opt-out (`autopilot.md` rule 19): `off: true` keeps every job on the product's own scheduler jobs,
   * `lanes: { growth: false }` only that lane. Read by the host's lanes at every tick and claim.
   */
  fleet?: { off?: boolean; lanes?: Partial<Record<string, boolean>> };
  jobs?: (JobConfig | JobKind)[];
  /**
   * The agent driver: one shell command that runs ONE non-interactive agent session in the current directory and
   * exits. Placeholders (shell-quoted by the runner): `{prompt_file}` `{usage_file}` `{max_turns}` `{timeout_s}`
   * `{max_budget_usd}` `{model}` `{effort}` `{run_id}` `{job}` `{product}` `{profile}` `{toolsets}`. The prompt is
   * also on stdin.
   * `profile`: the host's lean profile for unattended jobs (`autopilot.md` rule 11), also `KIT_AGENT_PROFILE`.
   * `toolsets`: tool-group allow-list, comma-joined into `{toolsets}` and `KIT_AGENT_TOOLSETS`; default
   * `["terminal", "file"]` (shell + read/write/patch/search files). Names are the host's; map them in the command.
   */
  /**
   * `quotaExitCodes`: exit codes the host uses only for a model rate-limit / quota stop (default `[75]`, EX_TEMPFAIL,
   * the code Hermes uses for a provider wall). Checked before JSON results and output phrases.
   * `lostQuietS`: after the driver lost its host connection mid-turn (Hermes: "Gateway disconnected; turn outcome is
   * unknown"), the runner waits for the turn at the host; a worktree without changes for this long and without a
   * fresh `.autopilot/result.json` counts as an ended turn and gets ONE retry session (default 600,
   * `$KIT_AGENT_LOST_QUIET_S`).
   */
  /** Decision layer (standard `security.md`): canary values and the automatic second check of untrusted changes. */
  security?: {
    /** Files whose non-empty lines are canary values (also host `KIT_CANARY_FILES`, colon-separated). */
    canaryFiles?: string[];
    /**
     * Second check of an untrusted run's diff before it merges: `{diff_file}` `{run_id}` `{trust}`; exit 0 = ok,
     * anything else (3 = suspicious, an error, a timeout) holds the PR. Unset = none (also host `KIT_SECOND_CHECK`).
     */
    secondCheck?: string | null;
    /**
     * Shadow first stage of the second check: a command (`{diff_file}` `{run_id}` `{trust}`) that prints
     * `{"scores": {"<category>": p}}` for the reviewed diff (`scripts/first-stage.ts`). Recorded next to the second
     * check's verdict in `<stateDir>/first-stage.jsonl`; never changes a decision. Unset = off (also host
     * `KIT_SECOND_CHECK_FIRST_STAGE`).
     */
    firstStage?: string | null;
    /**
     * Variable names (besides `trust/env.ts` TREE_ENV) a command in an untrusted run's worktree may see: its gate,
     * git hooks and installs run code the session wrote, so they never get the runner's whole environment.
     */
    treeEnv?: string[];
    /**
     * Gate steps that run only outside the OS sandbox (a host file, a host user, a device; standard `security.md`
     * rule 13): a boxed run never runs them, neither in the box nor on this machine. A change that touches their
     * inputs stays on its PR (held); a change that does not gates fully in the box. Steps whose `host` capabilities
     * the box lacks (docker, xcode, ...) are treated the same without being listed.
     */
    hostSteps?: string[];
  };
  agent?: {
    command: string;
    /**
     * The agent host of sessions that run in the OS sandbox (reader profile; standard `security.md` rule 10): a driver
     * command that runs its tools in its own process (the Kit's Claude Code or Codex driver), never a host whose tools
     * run elsewhere. Default: host `KIT_AGENT_CONTAINED`. Unset = such a session ends `skipped/no_contained_host`.
     */
    contained?: string;
    env?: Record<string, string>;
    profile?: string;
    toolsets?: string[];
    quotaExitCodes?: number[];
    lostQuietS?: number;
  };
  /**
   * Environment of this runner install (`docs/standards/environments.md` names). Only `production` books run cost
   * in cashbook. Default: `$KIT_AUTOPILOT_ENV` (set it in the scheduler's environment of the autopilot machine).
   */
  environment?: string;
  /** Git host commands. `open` prints the PR URL: `{base} {branch} {title} {body_file}`. `merge`: `{url} {branch}`. */
  pr?: { open?: string; merge?: string };
  /** State shared by the products of a machine: ledger, run details, report log. Default `$KIT_AUTOPILOT_STATE`. */
  stateDir?: string;
  /**
   * Spend cap of this product per rolling 24 h (USD, from the ledger). Reached = no new agent session until the
   * oldest cost leaves the window; the owner hears it once. Unset = no cap (the per-run `maxBudgetUsd` still goes
   * to the agent host).
   */
  dailyBudgetUsd?: number;
  /** Minutes this machine starts no agent session after a session stopped on model quota (default 60). */
  quotaPauseMin?: number;
  /**
   * This product's share of the machine's agent-session leases (`<state>/leases`, all products and start paths). The
   * number of leases is the host's `KIT_MAX_AGENT_RUNS` (`/etc/kit/host.env`); this can only lower the product's share.
   * Without a host value it is the machine cap itself (default 2). A start that finds no lease waits up to 60 s, then
   * ends `skipped / busy`: recorded, and retried every 30 min for up to 6 h (`autopilot retry`, `busy-retry.ts`).
   */
  maxAgentRuns?: number;
  /** Capabilities of this host. Default: `$KIT_HOST_CAPS` (comma separated), unset = detected like `kit gate`. */
  hostCaps?: string[];
  baseBranch?: string;
  /** Command run in the fresh worktree before the agent (default `bun install --frozen-lockfile`). Empty disables. */
  warmCommand?: string;
  /**
   * Run worktrees. `dir`: where they go (default `<stateDir>/worktrees`; `<dir>/<product>/<run_id>`). `owner`: user
   * (`user` or `user:group`) the runner hands each new worktree to (`chown -R`, also its git admin dir) after the warm
   * command and again before the deploy step, for a product whose repo and release tool run as another user than
   * the runner. Pick a `dir` that user can enter. Unset = the runner's own user.
   */
  worktrees?: { dir?: string; owner?: string };
  /** How the runner calls the kit CLI (default `bun kit/core/cli/src/main.ts`). */
  kitCommand?: string;
  /**
   * `tokenEnv`: write token the runner claims and moves issues with (default `WATCH_WRITE_TOKEN`). `readTokenEnv`: the
   * product's own project token the urgent precheck reads with (default `WATCH_TOKEN`, a per-project ci token reads
   * its own issues); a shared token of every project is never needed on the machine for the precheck.
   * `keyEnv`: the project's ingest key (default `WATCH_KEY`) the production runner sends one `autopilot.run` event
   * per run with; the hub's Runs page and decisions waiting read those events.
   */
  watch?: { url?: string; project?: string; tokenEnv?: string; readTokenEnv?: string; keyEnv?: string };
  /**
   * `project`: the cashbook project the run cost is booked to (default: the product id). A repo that is not a fleet
   * product (the platform repo) books to the shared project, e.g. `ops`, or cashbook rejects every booking.
   */
  cashbook?: { url?: string; client?: string; secretEnv?: string; op?: string; project?: string };
  /** Transitional name of `cashbook`. */
  spend?: { url?: string; client?: string; secretEnv?: string; op?: string; project?: string };
  report?: ReportConfig;
  /**
   * Event trigger of the urgent job (`autopilot.md` rule 14): `autopilot listen` follows watch's urgent feed and
   * `autopilot trigger` takes any other push; both start `job` at once through one guard. Unset = off (poll only).
   * Defaults: cooldown 10 min per product, 4 starts per hour per product, 2 urgent runs at once per machine, the same
   * issue not started again for 6 h.
   */
  trigger?: TriggerConfig;
  /**
   * Self-handling (owner rule: only money, identity, legal, destructive and device steps wait for the owner). On: an ask
   * without a `needs: owner(<category>)` tag and a failed run are handed to the `ops-followup` job (kind `followup`,
   * added unless a job of that kind exists), which re-runs an environmental failure once and gives the rest one agent
   * session with the host's permissions; the hub shows `needs you` only for owner asks and `failing` only after that
   * attempt. Default: `$KIT_AUTOPILOT_FOLLOWUP` = 1, or a `FOLLOWUP` file in `stateDir` (the host runner writes it
   * once its scheduler runs the follow-up job). Off: every ask is `needs you` and goes to the job's next run.
   */
  followup?: boolean;
  /**
   * Built-in `support` job (`prompts/support.md`, `support.md` rule 3): added twice a day to a product that reads user
   * reports (`services.feedback`, a `context.providers` entry whose id names feedback, or the vendored feedback module on
   * a host with `FEEDBACKCTL_URL` or `feedbackctl`) unless a job with id
   * `support` exists. Its zero-token precheck closes our own test reports and sales mail and starts a session only
   * when a real user's report waits. `false` turns it off.
   */
  support?: boolean;
  /**
   * Search numbers and submissions (`scripts/search.ts`, tracking.md rule 12). `schedule` (job grammar, e.g.
   * `daily 04:20`) adds the no-agent schedule entry `<product>-search` running `command` (default
   * `bun kit/core/autopilot/scripts/search.ts collect`; put a host wrapper that adds the search credentials in front,
   * and `--site https://<domain>` when the manifest has no domain). `submit`: a command the runner runs after every
   * release it verified (e.g. `... search.ts submit --site https://<domain>`); its failure never fails the run.
   */
  search?: { schedule?: string; command?: string; submit?: string };
  /**
   * Blog job (standard `blog.md` rule 7). `imageCommand`: the host's blog image command, named in every blog run's
   * prompt; default `$KIT_BLOG_IMAGE_CMD`, else `KIT_BLOG_IMAGE_CMD=` in the host file `$KIT_HOST_ENV`
   * (`/etc/kit/host.env`); `""` = none (real screenshots and the OG image only).
   */
  /** `imageDirs`: repo-relative folder prefixes under which a BOXED blog run's image brief may name its post and web
   * folders; the runner makes those images after the session (`blog.md` rule 10). None = no generated images there. */
  blog?: { imageCommand?: string; imageDirs?: string[] };
}

export interface TriggerConfig {
  /** The job to start (a `bugfix` job with `source: "watch-urgent"`). */
  job: string;
  cooldownMin?: number;
  maxPerHour?: number;
  maxConcurrent?: number;
  dedupeHours?: number;
  /**
   * watch projects whose urgent issues start the job (default: the product's own `watch.project`). A platform repo
   * lists the projects of the services it hosts; the run claims the issue in the project it came from. The read token
   * (`watch.readTokenEnv`/`tokenEnv`) must read every listed project.
   */
  projects?: string[];
}

export function defineAutopilot(config: AutopilotConfig): AutopilotConfig {
  return config;
}

/** Everything resolved, no optionals: what the pipeline works with. */
export interface Job
  extends Required<
    Omit<
      JobConfig,
      "schedule" | "prompt" | "verify" | "effort" | "model" | "precheck" | "watch" | "lane" | "inputs" | "profile"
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
  /** The job's own check-in project, else null (the product's `watch.project` / `watch.keyEnv`). */
  watch: { project: string; keyEnv: string } | null;
  precheck: string | null;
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
  pr_url: string | null;
  issues: string[];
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
  /** Follow-up runs only: the task run ids it settled and the jobs to re-run after it (result.json `done`/`rerun`). */
  followup?: { done: string[] | null; rerun: string[] };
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

/** One string field of an effect's args (security.md rule 21). Unknown fields are refused. */
export interface EffectField {
  /** longest allowed value in characters (required: also bounds `pattern`) */
  max: number;
  /** the request must name it */
  required?: boolean;
  /** newlines allowed (a mail body); every other field is one line */
  multiline?: boolean;
  /** an anchored regular expression the whole value must match */
  pattern?: string;
  /** one mail address; a list = only those domains */
  email?: true | string[];
  /** one https URL without credentials; a list = only hosts matching those globs (`*.name`) */
  url?: true | string[];
}

/** One declared effect op (`JobConfig.effects`). */
export interface EffectSpec {
  /** the operator's command (one shell line from kit.config.ts); gets the args as JSON on stdin, never in its line */
  run: string;
  /** requests of this op per run (default 1, at most 20) */
  max?: number;
  /** carried out per product and UTC day at most (counted from the effects log) */
  perDay?: number;
  /** args whose values make a request unique: the same values are carried out once, ever (default: all args);
   * `$day` adds the runner's UTC day (once per day) */
  key?: string[];
  /** `merged`: only when the run's change merged (default: any run that ended ok and not held) */
  when?: "ok" | "merged";
  /** the args the op takes */
  args: Record<string, EffectField>;
}

/** One credentialed service of a boxed session (`JobConfig.sandbox.services`, security.md rule 22). */
export interface ServiceSpec {
  /** https base URL of the API (no path query) */
  url: string;
  /** where the credential comes from (env names of the runner; never values) */
  auth:
    | { basic: [string, string] }
    | { bearer: string }
    | { header: string; env: string }
    /** a runner command that prints the header's whole value (e.g. read from a secrets store); run per session */
    | { header: string; command: string };
  /** `METHOD /path` entries (`*` = one plain path segment); nothing else passes */
  allow: string[];
  /** requests per run (default 30, at most 500) */
  maxRequests?: number;
  /** one request body in bytes (default 8192, at most 65536) */
  maxBodyBytes?: number;
  /** one answer in bytes (default 2 MiB, at most 16 MiB) */
  maxResponseBytes?: number;
  /** stop once the answers' `costField` adds up to this (the vendor's own price per call) */
  maxCostUsd?: number;
  costField?: string;
  /** body keys refused anywhere (case-insensitive): callback/postback URLs and the like */
  denyKeys?: string[];
  /** run by the runner after the session when the run spent anything: env KIT_SERVICE_COST, KIT_SERVICE_REQUESTS */
  book?: string;
}
