# Standard: autopilot

Applies to every scheduled agent job. The autopilot is two layers: an **agent host** (Hermes
Agent, Claude Code or Codex, reached through a generic command seam, rule 5; ready drivers in
`kit/core/autopilot/agent-hosts/`) and the kit **runner** in `kit/core/autopilot`. `autopilot` below = `bun run autopilot` (`bun kit/core/autopilot/src/main.ts`).
Commands: `run <job> [--dry-run] [--resume <run_id>]`, `schedule`, `monitors [--prune]`, `report digest [--fleet]`, `status`, `outbox flush`, `ledger`.
Contract test: `bun test kit/core/autopilot`. Setup: skills `kit-agent-host`, `kit-autopilot-setup`. Reports: `reporting.md`.

1. The kit MUST NOT rebuild what the agent host does: scheduling with run history, non-interactive runs with turn
   and time limits, accounts and their limits, per-job scheduling concurrency, message
   delivery. The runner keeps only what must be identical for every product (rules 2 to 8).
   A machine whose host has no scheduler uses the OS's own timers, written from `autopilot schedule` by
   `kit/core/autopilot/schedulers/os-timers.ts` (systemd, launchd or cron; `--check` for drift): entries only,
   never a second runner, lock or retry.
   Why: owner rule. Hand-built runners each grow their own timers, locks and back-off scripts.
   Check: `rg -n 'systemd|launchd|crontab -' kit/core/autopilot/src` returns nothing.

2. All jobs MUST run through the one runner. Per-product runner scripts MUST NOT exist. The scheduler entry of a
   job is exactly the command `autopilot schedule` prints for it; it never calls the agent tool directly.
   Why: per-product scripts drift apart, and runs end up reported twice or not at all.
   Check: the host's scheduler entries equal `autopilot schedule --json` (`data.entries`).
   Whatever (re)registers the entries also runs `autopilot monitors --prune` (watch monitor config without a run),
   so a changed schedule never shows as false `missed` slots until the job's next start. Pausing a job in the
   scheduler (a freeze, a cut-over) disables its monitor in the same step (`--paused <job,...>`) and resuming
   enables it, or every paused slot shows as `missed`. A job a fleet lane dispatches (rule 19) gets its queue time
   (the lane's TTL) on its monitor's margin, in the sync and in every check-in: the dispatcher holds low-priority
   slots while the agent leases are taken, and a slot that never starts is the reaper's freshness item, not `missed`.

3. Jobs MUST be declared in `kit.config.ts` `autopilot.jobs` (`id`, `kind`, `schedule` in UTC, `needs`, ...).
   Every run has a turn and a time limit (the kind's defaults unless the job sets its own); the runner passes them
   to the host and ends the agent command itself when the time is over.
   Why: cost grows with every turn; a few runaway sessions can cost more than all the normal ones.
   Check: doctor finding `autopilot-job`; `autopilot run <job> --dry-run --json` shows the limits in `data.command`.

4. Prompts MUST be versioned in the repo and be at most 6 kB.
   Why: prompts outside git drift and go unreviewed; every prompt byte is re-sent each turn.
   Check: doctor finding `autopilot-job` (prompt file missing or above 6144 bytes); `git ls-files` lists it.

5. The agent tool is reached through one seam: `autopilot.agent.command` in `kit.config.ts`. Source code, prompts
   and skills MUST NOT contain commands or flags of an agent tool, a chat service or a git host. They name the
   capability and the outcome; the agent reads the tool's current docs or `--help` before it runs anything.
   Why: owner rule: those tools change monthly; a stale flag in a prompt fails at night, in every product.
   The drivers in `kit/core/autopilot/agent-hosts/<host>/` are the one place that names a host's flags, each with
   the version it was verified on. The git host is reached the same way: through `kit forge` (the runner's PR
   defaults, `kit doctor release`, skills), whose drivers in `kit/core/cli/src/forge/` are the one place that names
   a git host's commands or API.
   Check: `rg -n 'hermes |claude -p|codex ' kit/core/autopilot/src kit/core/autopilot/prompts` returns nothing.

6. The pipeline is fixed: worktree -> `kit context --job` briefing -> agent command -> gate (max 2 fix rounds, each a
   fresh session that gets only the failing part) -> PR / merge policy -> deploy gate -> verify -> ledger and
   outbox -> report. A prompt MUST NOT re-implement a step. Typecheck and tests are in the gate; formatting is
   not a gate step. A repo owned by another user than the runner sets `autopilot.worktrees` (`dir` that user can
   enter, `owner`): each tree is handed to that user after warm-up and again before deploy.
   Why: most of a run's time is waiting and repeated checks, not model work.
   Check: the contract test; `phases` of a ledger row holds the seconds per step.

7. The runner MUST record the run (`run_id`, ledger, outbox), move issue state and write the report. The agent
   writes code, the trailer `Fixes: <ISSUE-ID>` and `.autopilot/result.json`; it MUST NOT report its own run, send
   messages or write costs. See `data-ownership.md`.
   Why: agents that report their own runs report some twice and undercount cost.
   The production runner (`KIT_AUTOPILOT_ENV=production`) also sends one watch event `autopilot.run` per run
   through the outbox (`tracking.md` rule 10), and one `autopilot.jobs` event (every job with schedule, policies,
   budgets, pause state) when that list changed or once a day; no prompt asks the agent to report a run, a metric or
   to a hub, and nobody edits a job registry by hand.
   Check: `autopilot ledger --json` has one row per `run_id`; `autopilot status --json` shows outbox 0; the contract
   test (`one watch event per run_id after retries`).

8. Agents MUST NOT poll in a loop or sleep. They run the one command that returns when the thing is done, or use
   the host's notification for a finished background process. Work longer than the run is started with a command that
   returns at once; its blocking poll command is the job's `verify.run` (no session), or a person follows up.
   Why: a poll loop burns hours and turns while nothing changes; each turn re-sends the whole context.
   Check: `rg -n 'sleep [0-9]|while true|tail --pid' kit/core/autopilot/prompts autopilot/prompts` is empty.

9. Account limits are the host's. The runner adds one machine-wide cap of agent-session leases (`<state>/leases/`, all
   products and start paths), set ONCE per host: `KIT_MAX_AGENT_RUNS` in the environment or `/etc/kit/host.env`. A
   product's `autopilot.maxAgentRuns` only lowers its own share; without a host value it is the cap (default 2). A
   start finding no lease waits 60 s, then ends `skipped / busy`, silently but recorded: a scheduled job's start is
   retried by `autopilot retry` (schedule entry `<product>-retry`) every 30 min until a lease frees, for up to 6 h,
   then the run is `failed / busy` (the hub shows it).
   Why: the leases are shared, so per-product caps made a product on 2 try only leases 0-1, which products on 4-6
   filled first; it ended busy while higher leases were free, and an unrecorded busy start lost that day's blog post. When a session still stops on model quota (the host's rate-limit exit code, `agent.quotaExitCodes`
   default `[75]`; a JSON result with a rate-limit reason or 429; else a quota phrase at the end of its output), the
   run is `skipped / quota`, sends no failure message (an urgent run ends its incident with `stopped`), gives an unworked urgent claim back to watch, and the machine starts
   no agent session for `quotaPauseMin` (default 60, file `<state>/QUOTA`; the trigger guard honours it like
   `PAUSED`). Every start of a scheduled job sends watch one `ok` check-in, so a job that stops running alerts once.
   A job may send its check-in (and keep its monitor) in another watch project, `watch: { project, keyEnv }`: e.g. the
   care jobs of a shared service, so their missed slots land in that service's project, not the product's bug queue.
   Why: wait and retry scripts park runs for hours; a limited pool otherwise fails every following job the same
   way, each with a failure report and a retry run.
   Check: `bun test kit/core/autopilot` (quota signals, claim release, check-ins, machine cap).

10. Exit 75 means skipped (the machine lacks a capability in `needs`). It MUST NOT be alerted as a failure.
    Why: counting skips with the failures sends false alerts.
    Check: `autopilot run <job> --dry-run` on that machine; `autopilot schedule` lists the job under `skipped`.

11. Jobs MUST run with a lean host profile: tools limited to shell and files (read, write, patch, search) unless a
    job's own `toolsets` widens them; no memory, skill index, browser, web, plugins or connectors; a system prompt
    of the job prompt plus the repo `AGENTS.md`. The runner passes it through `{profile}` / `{toolsets}`
    (`autopilot.agent.profile` / `toolsets`); a command that passes neither is flagged by the dry run.
    Why: every tool schema, memory and skill listing is re-sent each turn; a full default profile costs several
    times the job prompt on every turn.
    Check: `autopilot run <job> --dry-run` (`data.command`, no warning in the reason); `input_tokens` of a one-turn run.

12. Merge policy: routine coding jobs auto-merge on a green gate. Wire web, API, bot and service jobs to the
    product’s release command (`deploy.run`) so they automatically release the merged SHA; `deploy: true` only
    builds and plans. Auto-merge native fixes without submitting a build. Store apps and direct-download macOS
    batch merged work and publish only through the scheduled `release` job (`kit-release`). `merge: "pr"` (the
    default of `custom` and `kit-update`) leaves the PR for a later step. Changes matching `autopilot.review.pricing`
    wait for the owner to review and merge (`needs: owner(money)`, rule 17), unless the runner proves from the git
    blobs that no price can have changed (`security.md` rule 4). Other sensitive paths follow
    the second-check policy in `security.md` rule 4.
    Use `merge: "controller"` when the product's release command must qualify the gated PR head before merging.
    Follow the controller handoff contract in `host/autopilot/README.md`; Kit does not merge in this mode.
    Every production deploy path that can disconnect a bot must enforce the advance-notice gate in `kit-deploy`,
    including deploys triggered by bugfix or urgent jobs. The product's release command owns the check, not the
    agent's prompt. Once notice and normal gates pass, the autopilot proceeds without another approval.
13. A run fixes what fails on its way (a broken command, a missing dependency, a flaky setup step) and reports
    only what it could not fix. Schedule `bugfix` several times a day, bounded by `autopilot.dailyBudgetUsd`
    and the run limits. Each run fixes as many open user-affecting bugs as fit, one commit per root cause; use
    a merge method that preserves those commits. Read errors, events and feedback first; leave the rest for
    the next run. No bulk-email jobs (`support.md` rule 8). Social posting and community replies run only as an
    owner-enabled `custom` job through a `growth.md` extension point (rule 6), off by default; a product blog is
    not a social job.
14. A production outage starts a fix within seconds of watch marking it urgent, not at the next tick: the product
    sets `autopilot.trigger` and the agent host keeps `autopilot listen` running (it follows watch's urgent feed over
    an outbound connection; `schedule` lists it under `services`). Every start passes one guard: `PAUSED` files, one
    run per job (lock), the same issue not again for 6 h, a cooldown per product (events in it are re-checked after
    it), caps per hour and per machine. The same `bugfix` job keeps a schedule (`every 30m`) with the zero-token
    urgent `precheck` as the net for lost events; any other push calls `autopilot trigger`, never the agent tool.
    The owner hears two messages per incident, both from the runner: detected (agent fixing, or no agent started
    and why) and the outcome (`reporting.md` rule 6). Why: owner rule (fix at once); dispatchers that ignored pause files or had a second start path re-ran fixed
    issues. Check: `bun test kit/core/autopilot` (trigger guard); `autopilot schedule --json` `data.services`.
15. Hard limits and recovery are the runner's, so no run needs a person to clean up: the agent command runs in its
    own process group and at its limit the whole tree is killed (TERM, KILL 10 s later); a job lock older than the
    job's limit plus 15 min is taken over; the next run closes a dead run `abandoned`, reports it and removes its
    worktree; local run branches older than 14 days go. Before the PR the branch is rebased on the newest base and
    gated again when the base moved: housekeeping commits that no longer apply (lessons, regenerated files) and
    commits the base already holds are dropped (nothing left = `no_change`); a real conflict gets one agent session
    to rebase, then the gate; only then `merge_conflict`, nothing merged. The run's full gate checks only the steps
    the change since the base touches (`--affected --base origin/<base>`: the base carries its own green gate, so a
    content change waits on no device lane) within the run's time left minus landing (push, merge; at least
    10 min; deploy and verify have their own time on top of `timeoutMin`); no verdict by then (remote lanes still queued) = the change waits on its PR, `skipped` /
    `gate_queue`, resumed by `autopilot retry` (30 min, 6 h), never a killed run. `PAUSED` is checked again
    before PR, merge and deploy; `autopilot.dailyBudgetUsd` caps a product's spend per 24 h (default 5 USD, `over_budget`, the
    owner hears it once). The run event lists the time limit and any turn and USD limits passed to the driver.
    When no session reports a cost, the event and run report show unknown. Only reported costs count toward the cap.
    Agent output, details and summaries are scrubbed of credential shapes. `autopilot status`
    says why each job did or did not run (last outcome, skips included). Every run ends by recording 0 to 3
    lessons in its branch (`working-style.md` rule 21).
    Why (12-15): owner decisions: approvals were asked for green fixes; one bug per run left the rest for days.
    Hung children kept runs and their locks alive for hours; runs gated on an old base merged untested trees.
    Check: `bun test kit/core/autopilot` (failure injection: hang, kill mid-run, duplicate start, quota, base moved,
    pause mid-run, spend cap; feature default merges); the shared prompt asks for lessons.

16. The platform repo runs a daily `service-care` job (prompt `autopilot/prompts/service-care.md`, kind `custom` with
    `merge: auto` and a `deploy.run`) for the services it hosts: it reads the new buildq feedback items, the open
    watch issues of the service projects (`watch` itself, cashbook, feedback, buildq) and the services' recent
    error logs, fixes them on its branch through the gate, and marks a buildq item fixed with the deployed
    version only after the deploy; watch issues move through `Fixes:` trailers. A `bugfix` run also reads the
    product's own server logs. Every run given Watch issues, of any kind, resolves (result.json `resolve`) an issue it
    closes with evidence and no change; one it leaves open as an outside cause with no failed user action goes in
    `external` (Watch note `external, no failed user action: ...`); its precheck names them on a `KIT_INPUT_ISSUES:` line. Product agents file gaps instead of working around them (`working-style.md` rule 2).
    Why: owner decision: users of a service report its gaps, and the agents fix them without a person relaying.
    Check: `bun test kit/core/autopilot` (the platform template ships the prompt); `autopilot run service-care --dry-run`.

17. Self-handling: the owner is asked only for pricing changes or extra spending (`needs: owner(money)`: a purchase, a paid plan or
    service, a budget raise, a paid listing or ad). He approves nothing else: outreach mail and DMs, public posts,
    drafts, listings and logins are decided by the job against its quality gate and sent (`outreach-send`). The other
    tags below parse but are agent work: the follow-up job takes them, and a step no agent can pass (his own passkey
    or Touch ID, a cable) is an `owner-fyi:` summary line in the digest, nothing waits on it. Tags: money, identity (a check only he passes: his passkey or
    biometric/"Verify it's you" prompt, his personal account, ID documents; never a team account's password,
    2FA/TOTP, SMS or email code the host's documented vault, company phone or team mailbox provides, never a form a
    signed-in team session can submit), legal, irreversible destructive and device steps (his hands on a machine:
    a cable, a phone tap; a macOS privacy switch is the follow-up job's: it clicks it from a screenshot and hands a
    login-password sheet to the agent on that Mac, the owner's only when that agent cannot or Touch ID is asked), tagged `needs: owner(<category>)` by the agent. A
    scoped token or key an agent can create in a team console, a console permission, config or a retry is always
    the agent's (the follow-up job's when the run cannot reach it), never an owner step. A job prompt that tells the run to release or deploy
    something itself overrides the shared "never deploy" line for that step. With
    `autopilot.followup` on (`$KIT_AUTOPILOT_FOLLOWUP=1` or `<stateDir>/FOLLOWUP`, written by the host runner) the
    runner decides once per finished run (`asks.ts` `handoffOf`): an untagged ask, a real failure (`followup`) and an
    environmental failure (`retry`: exit 75/76, a held lock, network, time limit, lost or killed session, abandoned
    run, base moved) go to the product's `ops-followup` job (kind `followup`). It re-runs a `retry` job once without
    an agent session, gives the rest one session with the host's permissions (prompt `followup.md`: wire existing
    secrets without printing or rotating, fix runner env or Kit through a PR with hooks and gate, re-run releases
    through the job via result.json `rerun`), closes what it settled (`<run_id>.closed`) and records what it could
    not as `<run_id>.unsettled` (the job shows `failing`). A failed run with a PR is never left "fix not proven"
    behind a re-run that finds nothing to do: merged (and, for a deploying job, its merge commit inside a release
    recorded since) settles it from history; a change still on its open PR (`deploy_failed`, `merge_failed`,
    `merge_conflict`, `base_red`, `gate_queue`) is resumed (`run <job> --resume <run_id>`: no session, no precheck; rebase, gate,
    merge, deploy) and settled only when that ends ok. A `precheck_failed` run is settled by the job's next precheck
    that answers (`nothing_to_do` writes no run, so it writes the `.closed` rows). A precheck the machine failed
    (time limit, network words, a 429/5xx answer) is `skipped` / `precheck_infra` until that lasts 2 h, then
    `precheck_failed` (a job whose next slot is over 6 h away is started again every 30 min meanwhile, up to 6 h).
    A job with `merge: "none"` that must deliver something SHOULD name `verify.run`, a zero-token check of the result
    itself: not 0 = `failed` / `check_failed`, exit 75 = re-run once. A build queue that returns no gate JSON (exit 75/76/255) parks the change like `gate_queue`.
    A change parked on a red base is ONE `fix` task per red base commit for the follow-up job (fix the base, then
    resume), never 6 h of idle retries. The hub shows a failing job `fixing` (amber, no attention) while the failures
    are under 2 h old and the product runs a follow-up job, or a self-heal fixer works on it (`HUB_HEAL_COMMAND`),
    and only that long: once the follow-up let go of it (`<run>.unsettled`: tried once, or given to the digest) or the
    fixer's hand-off is settled, it is attention at once and says so. An open issue whose proof only comes at a known
    time gets a dated check, never fixer after fixer: the follow-up session names it in result.json `waits` (issue,
    time at most 14 days ahead, what to check), the runner records it in Watch (`blocked` with `eta`), the hub shows
    the job waiting with that time, and 2 h after it the issue is unfixed again. A leftover of the hub's own hand-off
    (`hub-heal:<job>`) is never a `followup_stuck`: the item it is about is still on the hub. The hub event says `ok` for a handed-off ask and
    `skipped` for a handed-off failure, so `failing` appears only when the retry or fix did not help: the second
    failure in a row is never handed off. Asks recorded before self-handling (no `handoff`) are re-classified the
    same way on the follow-up job's first run. One rule everywhere (`asks.ts` `waitsForOwner`; runner result, hub
    event, chat report, digests, and the hub re-applies it to every event it reads): `needs you` is ONLY an
    owner-tagged ask, and every owner-tagged ask is reported to the owner. With `autopilot.followup` off an untagged
    ask is handed to the job's next run (`handoff` `next_run`, event `ok`), never shown as waiting. A run with a
    `<run_id>.closed` row never waits. Proposals for other jobs (growth, insights, retro, custom marketing jobs) are
    untagged asks.
    Why: owner rule: things an operator can do never wait for the owner; eight `needs you` cards in one day were
    all operator work (read tokens, DB read access, a lock, a release re-run).
    Check: `bun test kit/core/autopilot/self-handling.test.ts`; `autopilot run ops-followup --dry-run --json` lists
    the open tasks.

18. Maintenance runs only on a real signal: a real user's report or request, a watch issue whose errors hit a real
    user (an errored distinct id with production events that are not `non_user`), or a failing health URL. A
    `bugfix` or `feature` job without its own precheck gets a zero-token one (`bugfix-precheck.ts`,
    `feature-precheck.ts`; `precheck: null` turns it off); the urgent precheck keeps only urgent issues that hit a
    real user (`--all-issues` for jobs that keep our own machines running). Reports from internal installs and the
    host's team installs (`KIT_TEAM_INSTALLS`) do not count. A feature job builds requests only, never ideas of its
    own, unless the product's owner opted in: `ownIdeasPerWeek: N` on the job (default 0) lets a day without a waiting
    request start ONE own idea while fewer than N were started this week (Monday to Sunday in `report.timezone`). An
    idea counts once, when a session starts building it (result.json `idea`), however many runs it takes; requests
    never count and are never capped; the runner keeps the count (`<state>/ideas/<product>.json`). Users who ask
    somewhere else than in the Feedback service or the issue book (a community forum, a product's own feedback table,
    store reviews) are read too: the job names each such place once (`requests: [{ id, name, run }]`, readers in
    `scripts/requests.ts`, contract in `src/requests.ts`). The precheck and the runner read it on the host: a waiting
    item opens the run, a place nobody could read is `NOT READ` and exit 2, never "nothing to do", and an item waits
    until the session settles it (result.json `requests`) or the issue book names its key. Live chat and support mail
    need no entry: they are Feedback reports. A bug job never sweeps logs for work nobody reported. A watch issue the loop already owes is a signal
    without a real user: a failed fix (it came back after a recorded fix: urgent at once), an urgent issue nobody
    took for 15 min (the 30-minute urgent net starts its run before the Hub calls it an incident at 60 min), an issue
    open > 2 h with nobody on it (the host's `kit-sla` wakes the product's bugfix job for it then, not at its next daily slot), and a
    claim or PR with no work update for 24 h (`signal.ts` `agedIssues`). No issue stays open
    > 24 h unless it is `blocked` with a note naming the owner's step: the product digest checks it daily
    (`autopilot issue-age`) and hands a breach to the follow-up job as ONE task a day. A valid dated check (rule 17)
    keeps the issue open but suppresses duplicate handoffs and scheduled bugfix runs until two hours after the
    check. A fix names its repro and how
    it was verified; a close without a code change names the fix that shipped and the proof; watch records a resolve
    only with its note and counts a return after such a close as `reopened`, never as a failed fix. An issue that
    took 2 agent runs in 7 days gets no third: `kit-sla` hands it to the escalation run at once and the daily digest
    lists it for the owner. A run counts for every issue
    its session was asked to work on (ledger `inputs`), named in its result or not. An issue whose PR from an earlier run
    is still open gets no new run (`claimable`, checked after any precheck that names issues). The follow-up job re-runs
    (`retry`) any job, but gives an agent session only to failures and asks of signal jobs (kinds `bugfix`,
    `support`, `release`); those of other jobs go to the digest. A run whose PR is merged and whose release failed
    is finished by a resume that releases the base (a plain re-run finds nothing to change), never closed unreleased.
    Why: owner rule: tokens go to finding users; 89 % of maintenance tokens were spent on own ideas, log sweeps and
    autopilots working on each other's asks, and one issue with 3 affected users took 33 runs. Owner target (later):
    no issue open > 24 h; a boxed feature job skipped for ten days as "no request" while nobody read the forum its
    prompt named; server and job errors without a user sat open for days, and closes without a fix
    ("one-off") made two thirds of the 30-day "regressions after fix".
    Check: `bun test kit/core/autopilot/signal.test.ts kit/core/autopilot/requests.test.ts`; `autopilot run feature --dry-run --json` names the precheck;
    `autopilot issue-age`.
19. A host with many products schedules by fleet lanes, not one scheduler job per product job: six lanes (`care`,
    `release`, `growth`, `custom`, `digest`, `platform`) queue the entries whose own cron fired (zero tokens), ONE
    `dispatch` starts them by priority under the host's lease cap (2 leases kept for urgent/support/platform-lane
    work, one writing run per product; a waiting item gains a rank per 30 min or third of its TTL, and once aged to
    rank 2 it needs only the reserved leases free, so low work starts before its TTL and one lease stays for urgent),
    looking again every 2 s within its tick while work waits for a slot (most starts are prechecks that end in seconds),
    and a separate `reap` settles runs, opens breakers per (product, job, failure
    class; infra never counts, a release on its first `deploy_failed`) and checks per-product freshness. Ownership is per (product,
    lane): `legacy` | `shadow` | `fleet` (`<state>/fleet/owners.json`), re-checked at claim time; kit.config
    `autopilot.fleet` opts out. An agent host that shuts down under a session (exit 130) is `interrupted`: retried,
    never a failure. A claimed issue that still hurts real users after the claim, or whose claim went stale, is a
    signal again. Every run counts at dispatch whoever started it (urgent listener, review watcher, a person): its
    unit, trigger pid or job lock holds a lease and the product's writer slot. The status reaches the Hub as one
    `autopilot.fleet` Watch event (on change, else every 15 min) with the scheduler's real job count.
    Breakers hold at least 1.5 job periods from the last failure (a daily job skips one slot, the next is the
    trial) and close on a newer ok run or once the failure is settled (`autopilot close`, `record --settles`, which
    also settle the job's earlier failed attempts on the same PR or issues); `autopilot retry` and the follow-up
    job's re-runs obey the same pause flags and breakers. Freshness
    also names each entry whose due slot neither started (`<state>/started/<p>.<job>`, touched at run start) nor
    was queued or decided ("expected step did not run"), so a job that silently stops shows after its own monitor
    is purged. A run opened for a named urgent issue claims only that one (`exact`). A lane a fleet product gains
    later starts in `fleet` (`kit-fleet install`).
    Why: ~180 scheduler jobs raced for 6 leases (83 busy skips in 14 days), each read Watch on its own, and every job
    added a monitor; one admission point fixes the races and keeps every product's history in the same ledger.
    Check: `bun test kit/core/autopilot/fleet.test.ts`; `autopilot fleet diff` is clean before a lane leaves shadow.
20. Freezes (a migration, a cut-over, an incident) pause only through the host runner, never the scheduler's own
    pause, a bare `PAUSED` file or a hand-disabled timer: `kit-fleet pause <product> [lane|job...] --until <date>
    --why <text>` (scheduler jobs or fleet flags, and their Watch monitors off in the same step) and `kit-fleet pause
    --sync --until <date> --why <text>` (the fleet's Kit sync: flag + its timers off; its installer keeps them off,
    its timer runs sync nothing, a hand sync passes `--frozen-ok`). Thaw with `kit-fleet resume` of the same
    target. Freeze only what collides with the work: the lanes and jobs that write the repos being changed; keep
    monitoring, backups, security scans, digests and support running. Every pause has a `--until` (the date its
    work should end) and a `--why` naming the resume condition; the operator also writes it in the work's status
    log (who, what, since, resume condition). Owner requests that arrive for a paused job are kept in its queue or
    issue and run after the resume. Before freezing a product, check its release lock: never pause in the middle
    of its release. Daily `kit-fleet paused --check` (`kit-fleet-paused.timer`) fails when a pause has no
    `--until` or outlived it: resume it, or pause again with a new date and reason.
    Why: a pause behind Watch's back shows as `missed` on every slot, a timer turned off by hand comes back with
    the next install, and a pause nobody records outlives its wave.
    Check: `kit-fleet paused` lists every pause with its record; `bun test test/fleet-lanes.test.ts`.

One model account works. Heavy use: skill `kit-agent-host`.
