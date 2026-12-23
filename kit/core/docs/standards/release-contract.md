# Standard: release contract

How every product release (an autopilot job's `deploy.run`, `kit gate deploy`, a person's `autopilot release`) talks
to the runner and the machine, so a release fails early, for one stated reason, and can simply be run again.
Why: in 14 days of fleet runs (2026-11-23..12-07) 33 % of failed runs were the machine (credentials, git dir owner,
PATH, temp dir), 6 % a merge landing in the middle of a release, and release tools exited `1` for all of them, so
the owner saw "deploy failed" for problems no code change could fix.

1. **Preflight before the merge.** The runner runs `kit doctor release --job <id>` (host/cli
   `doctor-release.ts`) after the gate and before it merges a job that deploys. It checks, in seconds and
   without side effects: `HOME` and the temp dir are writable, free disk (`KIT_RELEASE_MIN_FREE_GB`, default 3), git
   accepts the checkout (no dubious ownership), the git identity, the git dir (objects, refs, worktrees) is writable
   by this user, `origin` is readable with this user's credentials, the repo's forge has a login (`kit forge auth`: the GitHub
   CLI's login for GitHub, a token for Forgejo; when the PR commands use `kit forge` or `gh`),
   every tool the deploy command line starts is on `PATH`, the script it runs exists, `deploy.requires.env` names are
   set, and for `from-main-checkout.sh` the release checkout is on the base branch, clean and not ahead of origin.
   A failure ends the run `preflight_failed` (the PR stays open, nothing merged); the host fixes the machine and the
   next run (or the follow-up job) merges and ships. The host's nightly fleet sync runs the same command for every
   product and reports drift before a release meets it. Check: `bun run kit doctor release --json` in the runner
   checkout with the runner's env.
   **Gate proof on the forge.** Before the merge (and before a `controller` handoff) the runner reads commit status
   `kit/gate-full` of the exact PR head (`kit forge status get`). Green: merged without gating again. Missing, pending
   or red: it runs `kit gate full` on that head (passes of the same tree come from the cache, so a proven tree takes
   seconds), which posts the status with a link to the run (`KIT_HUB_URL` set: the hub's run page); a red gate ends
   the run `gate_failed` before anything is merged. A forge the runner cannot read (no remote, no login, an older
   kit) requires nothing here; branch protection that requires `kit/gate-full` then refuses the merge on the forge.
   A job that tags or releases a commit calls `kit forge status require <sha>` first (exit 5 unless it is success).
   **Red base is not this change's failure.** When a `controller` release command refuses the unmerged change, the
   runner judges the base tip alone in a throw-away worktree (`deploy.baseCheck`, default `kit gate full`). Red: the
   run ends `skipped` / `base_red` naming the changes that landed since its base, and `autopilot retry` resumes it every
   30 min once the base is green (6 h, then `failed` / `base_red`); the follow-up job gets one task to fix the base
   itself. Green: the failure is the change's own. A base gate with no verdict (queue) never counts as red.
   Check: `bun run kit forge status get <sha> --context kit/gate-full --json` on a merged PR's head is `success`.
2. **One release at a time, and a merge freeze while it runs.** The runner takes the product release lock
   (`<state>/locks/<product>._release.pid`) BEFORE its merge and holds it through deploy and verify; a job that only
   merges takes it for the merge. It waits for a running release as long as its own time limit allows, then ends
   `deploy_failed` / `merge_failed` "lock busy" (environmental: retried). The kit pre-push hook
   (`hook-release-freeze.ts`, lefthook preset) refuses a push to the base branch while the lock has a live holder,
   except from the release itself (a descendant of the holder, or `KIT_RELEASE_HOLDER`, which the runner exports to
   deploy and verify commands). A product release tool that does not run under the runner takes the same lock or
   runs through `autopilot release`.
3. **Ship what was merged, from a clean checkout.** Releases run from the base branch at the merged commit
   (`from-main-checkout.sh` fast-forwards the product's main checkout under its own flock and refuses a checkout that
   is not on the branch, dirty, or does not contain `KIT_COMMIT`). A gate never leaves tracked files changed: the
   runner commits what a green gate regenerated once ("files the gate regenerated", housekeeping, not the PR title)
   and re-proves that tree; a gate that rewrites files again goes to a fix round. A dirty tree made the release
   refuse to ship and a rebase onto a moved base fail as a false `merge_conflict`.
4. **Exit codes say whose problem it is.** Release commands exit:

   | code | meaning | runner detail tag | retried |
   |---|---|---|---|
   | 0 | released (or booked: `KIT_DEPLOY_SCHEDULED: <when>` on stdout -> `scheduled`) | | |
   | 1 | the release itself failed (build, test, upload) | | follow-up looks at it |
   | 3 | a precondition is not met (checkout, lock, input) | `env` | after the host fix |
   | 4 | nothing to release / input not a release (e.g. not a `release:` commit) | | no |
   | 5 | went out and was rolled back (health, smoke) | `rolled back` | no: code |
   | 75 | a resource was busy (queue, lock, build host) | `transient` | once |
   | 76, 78 | impossible needs / configuration (e.g. build-run: no host has the RAM) | `env` | after the host fix |
   | 77 | permission denied | `env` | after the host fix |
   | 126, 127 | a command is not executable / not on PATH | `env` | after the host fix |

   The runner appends the tag to the run's detail (`... exit 127 (env: a command was not found on PATH)`), so the
   hub, the report and the follow-up job tell environment from code without reading logs.
5. **Idempotent and resumable.** Every release step can run again on the same commit and does nothing that is
   already done (per-part state such as `<part>.sha`, upload-if-missing, tags created only once); a re-run of a failed
   release continues where it stopped. A release never needs a person to clean up a lock, a half-written file or a
   dirty checkout: locks are flocks or pid files taken over when their holder is gone or past its limit.
6. **Heavy steps go through the host's resource gate.** Builds inside a release run through `heavy` /
   `run-heavy` on a shared host (the release passes `HEAVY` to `from-main-checkout.sh`); `kit gate deploy` is not
   wrapped: it offloads itself, its declared build outputs come back (`deploy.md` rule 2). Builds started by a deploy or
   release script stay on the host (their output is shipped from there) and wait for headroom before they start;
   everything else offloads to the build queue while the host is busy. Test timeouts are sized for a loaded machine
   (no 5 s defaults on subprocess-heavy suites), never raised to hide a real hang.
7. **`kit release` is the one release entry.** `bun run kit release run` (host/cli `release/frame.ts`) runs the
   product's release under the same product release lock as the runner, in this order: plan -> proof -> lock ->
   journal -> the release command -> verdict -> verify -> close. Levels: **T0** the pack's release (`deploy: true`),
   **T1** the same with typed options (`release.with` in kit.config.ts, only keys a pack release reads), **T2** the
   product's own command (`deploy.run` + `timeoutS` + `verify` + `reason`; `proof: "app"` when the command checks its
   own receipt against the merged tree). A new product on a platform with a pack starts at T0/T1; T2 carries a `reason`.
   - **Plan:** `kit release plan [--json]` prints level, command, proof source, lock and journal without side effects;
     `kit release plan --check` (exit 5) runs in `gate fast` and `gate full` as step `kit:release-plan` (keyed by
     kit.config.ts, the runner and the scripts the release names): a kit or config change that breaks the release
     fails before the merge. `--strict` also fails on warnings (no `reason`, no `timeoutS`, no verify).
   - **Proof binding:** a complete full-gate pass stands for the release only when tree, gate config, lockfile,
     toolchain (`bun <v> <os>-<arch>` + host `KIT_TOOLCHAIN`) and Kit version match (host/cli `proof.ts`); else a
     complete `kit gate full` runs first (its step cache keeps unchanged steps). A red gate exits 4 before anything
     mutates; under the lock the frame checks again that HEAD and tree are the proven ones. Only the checkout's HEAD
     is released. No tests run inside the release.
   - **Journal before mutation:** one new row per attempt in the runner ledger (`releases`) before the command
     starts, then the command's process group; it survives the runner's death. The command runs in its own process
     group: a timeout stops the whole group before the verdict.
   - **Result contract:** the command writes JSON (at most 64 KB) to `$KIT_RESULT` (`writeResult` in
     `kit/core/rollout/src/release-result.ts`, self-contained; the CLI keeps a byte copy, since rollout is not a base module); only the contract's fields
     are kept in the journal and events. Exit 0 counts with `targets[].current` (or `receipt`) or `state: "noop"`; 3 with `human[]` and
     no target moved; 4 with `state: "unchanged"` and every target `previous == current`; 5 with every target back on
     `previous` (`restored`). Exit 1, any other code, a timeout, a signal, a missing file or evidence that does not
     match is **unknown**: the product is put on **hold**, nothing is rolled back a second time and `kit release run`
     exits 1. A verify failure after a counted 0 is a hold too (the command that switched traffic owns its restore).
   - **Hold:** never expires by time. Every later `kit release run` refuses (exit 3) until `kit release reconcile
     --clear <run> --live "<target>=<id> ..."` records what is live; clearing refuses while the release process or its
     command group still runs and takes the release lock first. An open row whose writer is gone is a hold. A split
     live id (a canary left at 10/90) refuses: restore or finish it first. `--commit <sha>` records the commit
     production serves as released (the next release diffs from it); a cleared hold alone never moves what is live.
     Clearing also settles the held run (its `.closed` row quotes the live ids); a hold not cleared is an item-SLA
     item until it is (stalls.md rule 9).
     A rollout that gets SIGTERM/SIGINT/SIGHUP while traffic may be split sends it all back to the previous version
     before it exits (5).
   - **Events:** `release.start` / `release.end` to Watch (level, commit, outcome, targets, seconds per phase; the
     frame's own seconds as `frame`) from a production runner only, like `autopilot.run`. Frame overhead target: 5 s.
   - **What to deploy** is the difference from what is LIVE: `KIT_LAST_DEPLOYED` = the newest commit released from
     this machine BY THE SAME RELEASE PATH (journal rows closed as released, by `kit release` or a runner run, whose
     job's `deploy` is the same command; `releaseTarget` in the ledger), so a web release never diffs from the commit
     an app release shipped and skips the server changes merged before it. A path with no release of its own yet falls
     back to rows written before paths were recorded, never to another path's row. Never the release checkout's
     previous HEAD (an earlier run may have fast-forwarded it and shipped nothing). `from-main-checkout.sh` exports it as
     `KIT_RELEASE_FROM` when it is on HEAD; without it, merge-base(previous HEAD, `KIT_COMMIT^`).
   - **Several targets from one artifact** (a server and a bot on slots, static sites on Pages, own commands; staging
     before production): the product declares them in `release.json` and its `deploy.run` is
     `bun kit/core/rollout/product-release-cli.ts run release.json` (rollout README "Product release"), never its own
     release script. Each target diffs from the commit it last went live with (`<state>/<env>.json`); a target with
     no record falls back to `KIT_LAST_DEPLOYED`. Tier A hooks are its `backup`, `rollback`, `rollback --check` verbs;
     host wiring its `install` verb. The verify step and the tier A probe reach a host name the release just created
     through public DNS over HTTPS when the local resolver still caches its NXDOMAIN (`release/reach.ts`).
   - **Autopilot runs** refuse every release of a product with an open hold (`human_needed`), and take the same
     contract for a T2 command that carries `reason`: journal before the command, `KIT_RESULT`, the exit judged by the
     table above (unknown or a failed verify = hold). Without `reason` a command keeps the older rule (exit 0 =
     released): add `reason` and the result JSON together.
   - Command environment: `KIT_PRODUCT`, `KIT_JOB`, `KIT_RUN_ID`, `KIT_COMMIT`, `KIT_REPO_DIR`, `KIT_RELEASE_HOLDER`,
     `KIT_PROOF` (proof key, or `app`), `KIT_RESULT`, `KIT_LAST_DEPLOYED`. Stdout stays the command's own; run in the foreground.
   Check: `bun run kit release plan --check` exits 0; `bun run kit release run --dry-run --json` shows
   `data.proof.state` `reused` on a proven tree.

8. **Production downtime tiers** (owner 12-18). `release.tier` in kit.config: **B** (default; web or no real users yet):
   a few minutes down is acceptable, failures still roll back. **A** (products with real users: any product whose Watch
   shows daily active users): user-visible downtime target 0, hard cap 60 s per change. The drop
   may happen only right after the update, once the new version is fully built, staged and verified ready (the
   command touches `$KIT_READY` at that point; never down while building or waiting), one drop per change, no repeated
   restarts. `kit release run` enforces it: `release.rollbackCheck` (rollback tested) and `release.backup` (fresh
   backup / PITR point) before anything moves (failure = exit 4, nothing released); one tier A change at a time across
   the fleet (`<state>/locks/_tier-a.pid`; `kit release run`: busy = 75; a runner release waits for it up to
   `KIT_AUTOPILOT_RELEASE_WAIT_S`, its change is merged by then); an outside probe of `verify.url` every second during the
   command; a probe failing 30 s in a row stops the command and runs `release.rollback` once. Down > 60 s, a drop before
   ready, a second drop or an automatic rollback is an incident: the product is held (`kit release reconcile`, root
   fix before its next tier A change) and the report's `downtime` names it. Autopilot runner releases of a tier A
   product apply the same checks (they need `deploy.reason`; the runner stops the command through `KIT_RELEASE_MARK`).

9. **Critical flows after every release** (owner 12-18, after two sign-in outages released on HTTP health alone). A
   product with sign-in or payments declares 1-3 critical user flows (sign-in, sign-up, checkout start) in
   `release.smoke` of kit.config, plus `release.rollback` (every tier). After a release put something live (`kit
   release run` and the runner's own release path alike) they run in a headless Chrome on the releasing machine with a
   test account from the release env (`$VAR`; a sign-up flow deletes its account in `cleanup`). A flow failing twice
   (fresh browser each time, screenshot kept under `<state>/smoke/<product>/`) runs `release.rollback` once with
   `KIT_SMOKE_FAILED` and `KIT_ROLLBACK_TARGETS` (the release's targets and previous ids): exit 0 = outcome
   `rolled_back` (exit 5, the commit is never recorded as live), otherwise a hold. A missing secret or no Chrome skips
   the smoke (said in the report), never a rollback. Products with staging run `kit release smoke --staging` between
   staging and production. Turnstile: with `KIT_SMOKE_KEY` in the release env and in the product's `verifyTurnstile
   ({ smokeKey })`, the product's own widget code runs and its callback gets a signed 15-minute smoke token, checked
   through the real siteverify call with Cloudflare's test secret; only the bot check itself is left out. Workers
   products restore with `bun kit/core/rollout/release-workers-cli.ts rollback --worker <name>@<dir> ...`.
   Check: `kit release plan --check` (flows need a rollback); `kit doctor` warns `release-smoke-missing`.

10. **Release inputs come from the import graph.** A deployable unit's inputs are its build's real reads: the import
    closure of its entry files (`importClosure` / `derivedInputs` in `kit/core/rollout`, Bun's resolver over workspace
    links, type-only imports erased) mapped to workspace packages, plus config files. A hand list only adds to it.
    The web pack names `workerEntries` next to `workerInputs` / `sharedInputs`; `kit doctor` reports
    `release-inputs-missing` (error) when a Worker imports a workspace package its list lacks.
