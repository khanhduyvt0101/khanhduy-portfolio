# Standard: release contract

How every product release (an autopilot job's `deploy.run`, `kit gate deploy`, a person's `autopilot release`) talks
to the runner and the machine, so a release fails early, for one stated reason, and can simply be run again.
Why: in 14 days of fleet runs (2026-11-23..12-07) 33 % of failed runs were the machine (credentials, git dir owner,
PATH, temp dir), 6 % a merge landing in the middle of a release, and release tools exited `1` for all of them, so
the owner saw "deploy failed" for problems no code change could fix.

1. **Preflight before the merge.** The runner runs `kit doctor release --job <id>` (core/cli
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
   wrapped: it offloads itself (`deploy.md` rule 2). Builds started by a deploy or
   release script stay on the host (their output is shipped from there) and wait for headroom before they start;
   everything else offloads to the build queue while the host is busy. Test timeouts are sized for a loaded machine
   (no 5 s defaults on subprocess-heavy suites), never raised to hide a real hang.
