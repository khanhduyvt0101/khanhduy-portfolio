# autopilot

What an agent host does not do for unattended jobs (rules: `docs/standards/autopilot.md`). The **agent host**
(Hermes Agent, Claude Code or Codex; the runner reaches it only through the generic agent command below) owns
sessions, accounts and limits; scheduling and message delivery are the host's or the OS's (timers below, sinks). This module owns what must be the same
for every product (Bun, no dependencies). One run: worktree -> prompt + `kit context` briefing -> **agent command**
-> `kit gate` (max 2 fix rounds) -> PR / merge -> deploy gate -> verify -> report.

## Commands
`bun run autopilot <command> [--json] [--repo <dir>]` = `bun kit/core/autopilot/src/main.ts`; `--json` prints
`{status, reason, data, next}`. Exit: `0` ok, `1` error or delivery failure, `3` human needed, `5` gate / deploy /
verify failed, `75` skipped (a capability in `needs` is missing); runs held on purpose (quota, `PAUSED`, spend
cap) exit `0`. The host's scheduler runs the entries of `schedule`: give each script at least its `timeoutS`
(job limit plus release time and cleanup margin; the digest has its own short timeout).

| Command | What |
|---|---|
| `run <job> [--dry-run]` | Run one job. `--dry-run` prints the prompt, the filled agent command and the precheck, deploy and verify steps (`data.steps`), runs and starts nothing |
| `schedule` | The entries a scheduler must hold (UTC cron expression, directory, command, `timeoutS`): one per job + the digest; `services`: long-lived processes the host keeps running (`listen`). No host scheduler: `bun kit/core/autopilot/schedulers/os-timers.ts [--kind systemd\|launchd\|cron] [--scope user\|system] [--env-file F] [--install\|--check]` writes the same entries as OS timers (systemd timers in UTC, launchd agents, a managed crontab block; launchd and cron in local time, so `--check` flags a daylight-saving change), removes this product's stale ones, and `--check` exits 1 on drift |
| `monitors [--prune] [--paused <job,...>] [--dry-run]` | Put every scheduled job's watch monitor config (schedule, margin, max runtime; UTC) on watch WITHOUT a check-in, and with `--prune` disable the monitors of jobs this runner started that are no longer scheduled; `--paused` disables those of jobs the scheduler holds paused (a sync without them enables them again). Run it wherever the schedule is (re)registered: watch otherwise learns a new schedule only from the job's next start and reports false `missed` slots until then. Production runner, write token; exit `1` when watch lacks the endpoint (it is never worked around with a check-in) |
| `trigger [--issue <ID>] [--dry-run]` | Start the urgent job now through the trigger guard (any push calls this); no id = zero-token check of watch first |
| `listen [--dry-run]` | Follow watch's urgent feed (outbound SSE) and trigger on each urgent issue; catch-up check on (re)connect; exits at start when the agent host or a sink command is not on the service's PATH |
| `report digest [--fleet]` | Send the daily digest of this product, or one line per product of this machine |
| `status` | Why each job did or did not run (last outcome, skips included), pause and quota state, runs of 24 h, outbox, held reports |
| `outbox flush` | Deliver now. Exit `1` when something was not delivered; it stays queued and is retried |
| `ledger [--since <ISO>]` | Run history as JSON |
| `close <run_id> --note <text>` | Settle a run that waits for the owner (`needs you`) once the ask is done or decided elsewhere, or a failed run whose cause was fixed outside a run (the hub stops showing the job failing until a newer run fails): one ledger row `<run_id>.closed` (kind `decision`, `ok / decided`, no cost) and its `autopilot.run` event, so the hub's decisions waiting drops it; the digests do not count it as a run. A run this ledger lacks (another runner's, or a scratch run with its own ledger that still sent its event) is read from watch's `autopilot.run` event (product's `WATCH_TOKEN`, else the write token) and closed the same way; `record --settles` too. Exit 1 when this runner queues no event (environment not production, events off): run it again with the runner's env |
| `record --summary <text> [--job <job>] [--issue ID,..] [--fixes-from <range>] [--pr] [--commit] [--release] [--settles RUN,..] [--key K]` | Record work done OUTSIDE the runner (an agent session, a transient unit, a manual merge or release) as one ad-hoc run (kind `adhoc`, no cost): ledger row + its `autopilot.run` event (the hub's runs/history show it), Watch work state of the issues it fixed (default from the facts: release -> `released`, commit -> `fixed`, PR -> `pr_open`; `force`, so a run's old claim does not block it) and `close` of the runs it settled. Under a kit.config job name the work counts as that job's run (an ok record clears its failing / needs-you state); under `adhoc` (default) it is shown in the runs only. `--key` makes it idempotent (backfills). Every fix made outside the runner must end with this, or the hub never learns about it |

## Configuration (`kit.config.ts`, key `autopilot`; types in `src/types.ts`)

```ts
autopilot: {
  agent: { command: "<one agent session; see below>", env: {} },
  jobs: [
    { id: "bugfix", kind: "bugfix", schedule: "13 */6 * * *", deploy: false },
    { id: "ios-release", kind: "release", schedule: "weekly mon 20:30", needs: ["xcode", "signing"],
      maxTurns: 150, timeoutMin: 150, deploy: { run: "<scheduled store release command>" } },
  ],
  report: { language: "en", quietHours: "22:00-07:00", timezone: "<IANA zone>",
            sinks: [{ type: "command", run: "<command that reads the message on stdin>" }] },
}
```

- Job: `id`, `kind` (`bugfix|feature|release|blog|insights|growth|keywords|security|support|support-research|kit-update|extended|custom`), `schedule` (UTC: `daily
  HH:MM`, `weekly <day> HH:MM`, `hourly :MM`, `every <N>m`, or a cron expression), `prompt`, `model`, `effort`,
  `maxTurns`, `maxBudgetUsd`, `timeoutMin`, `needs`, `gate` (`full|fast|none`), `merge` (`pr|auto|controller|none`),
  `precheck`, `deploy`, `verify`, `source`. A bare kind (`"bugfix"`) is a job with the kind's defaults.
- `growth` kind (weekly channel review + market research, `prompts/growth.md`): its briefing adds real people per
  first-touch channel and funnel step from watch (`src/growth.ts`; settings `growth: { site, visit, stages, days }`)
  and a `research` section (`growth.research`: competitors, queries, communities, guarded data providers).
- `security` kind (daily, `prompts/security.md`, `gates.md` "Security check"): the precheck `src/security/precheck.ts`
  scans (gitleaks, osv-scanner, host `KIT_HOST_SECURITY_CHECK`), writes a redacted report for the digest and opens an
  agent only for same major.minor fixes of vulnerable dependencies; a secret matching a live one is one urgent message.
- `keywords` kind (weekly, `prompts/keywords.md`, `growth.md` rule 17): fills the blog's queue `docs/seo/keywords.json`
  with two new items that pass the keyword rule always open (`src/keywords.ts`; settings `keywords: { langs, markets, seeds,
  newPerWeek, perWeek, file }`); `scripts/keywords.ts` checks the file (both jobs), takes and marks items, and keeps the
  weekly paid-data tally: the host's data command (`KIT_KEYWORD_DATA`) or a host data tool with notes
  (`KIT_KEYWORD_DATA_GUIDE`), cap `KIT_KEYWORD_DATA_CAP_USD` (default 1 USD).
- Weekly blog floor (`src/blog-week.ts`, `blog.md` rule 3; settings `autopilot.blog.weekly: { new, extra, refresh,
  maxDifficulty, paths, site, sitemap }`): counts this ISO week's new posts on the live site. It is the precheck of
  `blog` (names the run's task) and `keywords` jobs, the check after a blog release, and `sla --fleet <host runner
  config>` prints the Sunday items for `kit-sla` (`KIT_SLA_SOURCES` entry `cmd:bun .../blog-week.ts sla --fleet ...`).
- Second-opinion advisor (`src/advisor.ts`, standard `product-decisions.md` rule 8): the host names a command
  (`KIT_ADVISOR_CMD`) and the JSONL log it appends one row per call to (`KIT_ADVISOR_LOG`: at, product, job, cost_usd,
  verdict). Feature and growth prompts (and jobs with `advisor: true`) name it with the product's use in the last 7
  days; Monday's digest adds one line `advisor, last 7 days: N calls, K of R rated kept (P%), $C`.
- `support-research` kind (built-in, never scheduled, no kit.config entry): the live-chat responder's second tier.
  `run support-research --input <question.json> --out <answer.json> [--at <released sha>]` puts a worktree on the
  released commit, runs one read-only session (`prompts/support-research.md`: no shared commit/gate rules, no
  briefing, git without the host's credentials) that writes `.autopilot/answer.json` {answer, language, confidence,
  citations, findings, draft, actions, learned}; the runner copies it to `--out` and drops the worktree and branch.
  Outcome `answered`, or `agent_error` without a usable file. Defaults: 10 min, 80 turns, gate/merge none. The
  caller starts it with a clean environment (no deploy credentials) and owns budget and concurrency.
- `precheck`: zero-token command first; exit 1 = nothing to do (no session, row, report), else `precheck_failed`
  (a machine failure, e.g. a timeout or 5xx, is `skipped/precheck_infra` for its first 2 h; a job whose next slot is
  more than 6 h away is then started again by `autopilot retry` every 30 min for up to 6 h).
- `merge: "none"` with `verify`: the session ships its own work, so this command (host, runner checkout, no session)
  decides whether the run is done. Not 0 = `failed/check_failed`; exit 75 = safe to start again, the follow-up job
  re-runs it once. It gets the precheck's words in `KIT_PRECHECK_OUTPUT`. Without `verify` such a run ends `ok` on the
  session's word, also when it stopped at its first step.
  A precheck that exits 0 with a `KIT_RELEASE_PENDING: <why>` line says the base branch holds merged work that was
  never released (a release that failed after its merge, a hand merge): the run ships the base's newest commit as it
  is through the job's `deploy` + `verify` under the release lock (no agent session, no gate re-run, no PR; outcome
  `released`, the release sweep marks its fixes). A product compares its served commit with the base in such a
  precheck (e.g. a `release` job every hour) so a merged fix never waits for a person.
  Outage path (rule 14): `bun kit/core/autopilot/src/urgent-precheck.ts [--health <url>]` exits 0 only for an
  unclaimed urgent watch issue of the product or a failing health URL; the bugfix run then claims the issue.
  `deploy: true` runs `kit gate deploy --strict` after the merge (pack steps build and plan, roll nothing out; `deploy:
  { platforms }` adds `--platform`); `deploy: { run }` runs the product's own release command instead (`timeoutS`,
  default 1800). Then `verify: { run?, url?, timeoutS? }`, no session: `run` blocks until done, `url` is polled
  until 2xx. Both `run`s get `KIT_PR_URL`, `KIT_COMMIT`, `KIT_JOB` and `KIT_REPO_DIR` (the runner checkout; their cwd is
  the run worktree). Deploy + verify hold the product's release lock (one
  release per product across jobs; waits `KIT_AUTOPILOT_RELEASE_WAIT_S`, default 1800 s); a release run by hand takes the
  same lock with `autopilot release -- <command...>`, so a product needs no lock script of its own. A release that must
  ship from the clean main checkout at origin/main (not the run worktree on the PR branch) needs no wrapper either:
  `deploy: { run: "bash kit/core/autopilot/scripts/from-main-checkout.sh <release command>" }` (lock, clean + on main,
  fast-forward, `KIT_COMMIT` on it, install when the lockfile moved, `KIT_RELEASE_FROM` for partial deploys;
  `KIT_MAIN_CHECKOUT` when the main checkout is not the runner checkout).
- `merge: "auto"` and `merge: "controller"` require a gate (no merge without `kit/gate-full` on the exact head, read
  back from the forge; unreadable = held); `controller` also needs `deploy.run`. Kit opens the PR, then calls the product's controller under
  the release lock, without running `pr.merge`. The controller gets `KIT_PR_URL`, `KIT_PR_HEAD` (the exact gated PR
  head), and an empty `KIT_COMMIT`. It owns qualification, merge and release; on success its last stdout line must
  contain only the full merge SHA. Kit fetches the base, checks that the SHA is on it and matches the gated tree,
  then records `fixed` and verifies at that SHA (`KIT_COMMIT`). Only successful verification records `released`.
- `trigger: { job, cooldownMin?, maxPerHour?, maxConcurrent?, dedupeHours?, projects? }` (rule 14, `src/trigger.ts`;
  `projects`: watch projects to follow, default the product's own; a platform lists its hosted services' projects and
  the run claims the issue there, `run --watch-project`; the read token must read them all): `listen` and
  `trigger` start `run <job> --issue <ID>` detached through one guard: `<state>/PAUSED` or `PAUSED.<product>`, one run
  per job (lock `<state>/locks/`, also held by scheduled runs), same issue not again for 6 h, cooldown 10 min per
  product (events in it are re-checked after it), 4 starts per hour, 2 triggered runs per machine
  (counted with the agent-session leases, capped by `maxAgentRuns` too). Decisions:
  `<state>/trigger/<product>.log`. `run --issue` claims that issue first.
- Prompt lookup, first hit wins (an override replaces the kit prompt): `job.prompt`, `autopilot/prompts/<job-id>.md`,
  `autopilot/prompts/<kind>.md`, `kit/core/autopilot/prompts/<kind>.md`. The kit's `_shared.md` is always appended.
- `pr.open` / `pr.merge`: git-host commands (default: `kit forge pr create` / `kit forge pr merge`, GitHub or Forgejo
  picked from the repo's origin, see `src/config.ts`; `open` must print the PR URL; a refused rebase merge falls
  back to squash on the stable error `merge-style-not-allowed`; the merge names the decided head with `{head}` and
  `KIT_PR_HEAD`, a command without `{head}` gets the forge branch compared first, security.md rule 12). A product `pr.merge` that hands the merge to its own validator (the PR merges itself once the product's checks pass) prints `KIT_MERGE_QUEUED: <who merges>` (stdout or stderr, any exit code): the run ends `ok` / `merge_queued` (never `merge_failed`), no deploy, issues stay `pr_open`; the product records the merge later with `kit-record ... --settles <run>`. `stateDir` or `KIT_AUTOPILOT_STATE` (default `~/.local/state/kit-autopilot`, shared by the products
  of a machine), `dailyBudgetUsd` (spend cap per product per 24 h), `quotaPauseMin` (default 60), `maxAgentRuns` (this product's share of the machine's agent sessions; the machine's number is the host's `KIT_MAX_AGENT_RUNS`, else this, default 2), `agent.quotaExitCodes` (default `[75]`), `agent.lostQuietS` (default 600), `KIT_HOST_CAPS`, `warmCommand`, `worktrees` (`dir`, default `<stateDir>/worktrees`; `owner`: `chown -R` of each run tree after warm-up and before deploy, for a repo and release tool run as another user than the runner), `kitCommand`, `watch`, `cashbook`. Secrets by environment variable
  name only: `WATCH_WRITE_TOKEN`, `WATCH_KEY`, `CASHBOOK_SECRET`, the `urlEnv` of a webhook sink; the urgent precheck reads the
  product's own `WATCH_TOKEN` (`watch.readTokenEnv`) first.
- A runner on a scratch state dir (`KIT_AUTOPILOT_STATE` set to anything but `~/.local/state/kit-autopilot`, with no
  `stateDir` in kit.config: a driver trial, an experiment on a copy) sends no `autopilot.run` events, check-ins or job
  inventory to watch, so the hub never shows runs no ledger of the machine can settle; `KIT_AUTOPILOT_EVENTS=1`
  sends them anyway, `KIT_AUTOPILOT_EVENTS=0` stops them for any runner.

## The agent driver (`autopilot.agent.command`)

One shell command that runs **one** non-interactive agent session in the current directory (the worktree) and
exits: `0` = the agent finished, anything else = the run failed. The runner fills these placeholders, shell-quoted:
`{prompt_file}` `{usage_file}` `{max_turns}` `{timeout_s}` `{max_budget_usd}` `{model}` `{effort}` `{run_id}` `{job}`
`{product}` `{profile}` `{toolsets}`; the prompt is also on stdin. `agent.profile` names the host's lean profile and
`agent.toolsets` (default `terminal,file`; a job's `toolsets` widens it) the tool groups (rule 11); both are also in
`KIT_AGENT_PROFILE` / `KIT_AGENT_TOOLSETS`, and a dry run warns when the command passes neither. A usage report written to `{usage_file}` is read by common key names
(`src/agent.ts`); without it usage is zero. At `timeoutMin` plus 10 % (at most 60 s) the runner kills the command's whole process tree. Ready drivers:
`agent-hosts/claude-code/` and `agent-hosts/codex/` (README + `driver.ts` each: limits, lean toolset mapping, usage
file); Hermes and other hosts: skill `kit-agent-host`. `.autopilot/result.json` is the same for every host.

## What the runner guarantees

- **Worktree**: `<state>/worktrees/<product>/<run_id>` on branch `ap/<job>/<run_id>` from the base branch; leftover
  work is committed, the directory is removed, the branch is kept unless the run merged or changed nothing.
- **Gate**: `kit gate <full|fast>`; on failure a fresh agent session gets the failing part, at most twice. Before
  the PR the branch is rebased on the newest base; if the base moved it is gated again (conflict: `merge_conflict`).
- **Lost host connection**: a session whose driver exits non-zero after losing its link to the agent host mid-turn
  (Hermes: "Gateway disconnected; turn outcome is unknown", a gateway event-loop stall) is not failed at once: the
  turn usually goes on at the host, so the runner waits until the worktree is still. A fresh `.autopilot/result.json`
  = the turn finished, the run carries on; no change for `agent.lostQuietS` (default 600 s) without one = the turn
  ended, ONE retry session continues from the worktree; lost again = `failed / agent_error`.
- **Held, not failed**: a session that stops on model quota (host exit code in `agent.quotaExitCodes`, a JSON result
  with a rate-limit reason or 429, else a quota phrase at the end of the output) ends `skipped / quota` (no message)
  and no agent starts on the machine for `quotaPauseMin`; with all leases (`<state>/leases/`) taken a
  start waits 60 s, then ends `skipped / busy` (silent, recorded; `autopilot retry` starts a scheduled job again every
  30 min for up to 6 h, then `failed / busy`); `PAUSED` is re-checked before PR, merge and deploy; `over_budget` asks the owner once.
- **Recovery**: SIGTERM, SIGINT and SIGHUP stop the active command and record `failed / killed`. After an uncatchable
  kill, the next run that acquires a job lock records the orphan as `abandoned`, before its own precheck. A lock older
  than the job's limit + 15 min can still be taken over. Output and summaries are scrubbed of credentials.
- **Ledger**: `<state>/ledger.db` (SQLite). One row per recorded `run_id` (ULID). The terminal row, detail report and
  queued deliveries are saved before delivery is attempted. `<state>/export/runs.json` is a local copy (35 days).
- **Outbox**: agent cost goes to cashbook (`POST /v1/op` op `agent-run`, HMAC-signed, uuid derived from the run id;
  only when a cashbook url is set and the runner's environment, `autopilot.environment` or `KIT_AUTOPILOT_ENV`, is
  `production`; otherwise the cost stays in the ledger), issue transitions go to watch, and the production runner
  sends one `autopilot.run` event per run to watch `/v1/batch` (key `watch.keyEnv`, default `WATCH_KEY`; uuid from
  the run id, so a retry stays one event; the hub reads runs there). Each start also sends the job inventory as one
  `autopilot.jobs` event when it changed (hash in `<state>/jobs/<product>.json`) or is a day old: the hub's
  Autopilot page lists every job from it, never from a hand-kept registry. Retry with back-off (1 min doubling to 1 h), per-issue order kept.
- **Issue state**: single writer. The agent writes `Fixes: <ISSUE-ID>` in commits; the runner posts `claimed`,
  `pr_open`, `fixed` (merged), `released` (deploy + verify passed), `blocked` (claimed, not fixed). A release also
  marks `released` every other issue still `fixed` on watch whose fix commit (work state commit, PR merge commit or
  a `Fixes:` trailer) is in the released history (`src/release-sweep.ts`; `record --release --commit` does the same), then
  runs the host's release hooks (`src/release-hooks.ts`: executables in `KIT_RELEASE_HOOKS_DIR`, default
  `/etc/kit/release-hooks.d`, get `<product> <commit> <release>`; they queue work and never fail a release). A claim never
  worked on (quota, pause, killed, time limit before a commit, dead run) is given back (`POST /v1/urgent/release`;
  an older watch without it: `blocked`). Every start of a scheduled job sends one `ok` check-in (monitor
  `autopilot-<product>-<job>`, production runner): a job that stops running raises one watch `missed` alert. The
  same config goes to watch without a run through `monitors` whenever the schedule is (re)registered.
- **Report** (`src/report.ts`; rules: `docs/standards/reporting.md`): built from run data, 0 tokens. Project first:
  `[<product>] <job> · <ok|needs you|failed>: <what happened>`, at most 6 lines and 600 characters (`maxChars`),
  details in `<state>/runs/<product>/<run_id>.md`. No-change runs and non-urgent bug fixing send nothing at once;
  non-urgent failures count in the digest (`×N`). An urgent incident uses up to two messages,
  `[<product>] urgent · <title>: agent fixing (run <id>)` / `no agent started: <why>`, then the outcome (rule 6);
  PRs to review and what shipped go into the daily digest. Sinks: file (always,
  `<state>/reports/<product>.log`), `webhook` (JSON POST), `command` (message on stdin: a chat CLI, the machine's mail
  sender for email, or the owner's router); no chat is needed. The agent adds only `.autopilot/result.json` `{summary, action}` (bugfix may add `resolve: [{id, note}]`: issues closed with evidence and no code change, resolved by the runner).
- Not here (the agent host or the OS): timers (`schedulers/os-timers.ts` only writes the OS's own entries), model accounts and their limits, per-host job concurrency (the runner only caps agent sessions per machine). Test: `bun test kit/core/autopilot`.
