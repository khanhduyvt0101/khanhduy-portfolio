3. Declare each job under `autopilot.jobs`. Start from the jobs the installed packs suggest:
   ```ts
   { id: "bugfix", kind: "bugfix", schedule: "13 */6 * * *", maxTurns: 100, timeoutMin: 60 }
   ```
   - `kind`: `bugfix`, `feature`, `release`, `blog`, `insights`, `growth`, `keywords`, `security`, `support`, `kit-update`, `extended` or `custom`.
     `support`: daily user-report intake behind its own precheck (skill `kit-support`).
   - `schedule`: `daily HH:MM`, `weekly <day> HH:MM`, `hourly :MM`, `every <n>m` or a cron expression.
     Off-round minutes; spread jobs so that fewer overlap than the host's parallel-job limit and
     the host's `KIT_MAX_AGENT_RUNS`. A start with no free lease is retried every 30 min (entry `<product>-retry`,
     install it with the others). Each start sends watch a check-in, so a job the scheduler stops firing alerts once.
   - `precheck`: optional command that costs no tokens. Exit 1 means nothing to do: the run ends silently before
     any agent session (an empty queue, a kill switch). Any other failure is reported as a failed run, so a broken
     check is seen. Use it on frequent schedules.
   - `needs`: capabilities (`xcode`, `simulator`, `signing`, `android-emulator`, `windows`, `docker`). The
     runner uses `KIT_HOST_CAPS` (or `autopilot.hostCaps`) when set, else the same detection as `kit gate`; a
     machine without one skips the job.
   - `merge`: `pr`, `auto` or `none`. Unset = the kind's default (`auto` + deploy for `bugfix`, `feature`,
     `release`, `blog`, `support`, `security`, `keywords`, `growth` (no deploy); `none` for `insights`, `extended`; `pr` for `kit-update`, `custom`). Keep the
     default; set `pr` only where the owner wants to review (money, pricing) (`autopilot.md` rule 12). Outage path: see
     "Urgent issues: fix at once" below (rule 14; it replaces any separate urgent-issue dispatcher, which must be
     turned off for the product). `deploy: true` only with
     `verify: { url: "<health-url>", timeoutS: 300 }` and/or `verify: { run: "<a pack's blocking poll script>" }`.
     Set the owner-approved `dailyBudgetUsd`. For web/API/bot/service jobs set `deploy: { run: "<release command>" }`
     to release the merged SHA. For store and direct-download macOS jobs set `deploy: false` on routine fixes;
     only the scheduled `release` job publishes a batch. Preserve individual bugfix commits when merging.
     Do not configure bulk-email jobs; see `kit-support` for transactional mail. Social posting or community
     replies only when the owner asks for them in writing: a `custom` job with `merge: "pr"` that calls the posting
     tool the owner chose (`growth.md` rules 6-8, skill `kit-growth`).
     `deploy.run` and `verify.run` find `KIT_PR_URL`, `KIT_COMMIT` and `KIT_JOB` in their environment; set
     the total post-release check budget to at most 300 seconds, including canary time (`kit-deploy`). Keep
     external store processing separate from that budget (`kit-release`). `deploy: true` runs
     `kit gate deploy --strict` (`deploy: { platforms }` adds `--platform`).
   - `maxTurns`, `maxBudgetUsd`, `timeoutMin`, `model`, `effort`: the kind's defaults apply; set them only to
     tighten or widen. They reach the host through the placeholders of the agent command.
   - Nightly extended gate, when `bun run kit gate extended --plan --json` lists steps:
     `{ id: "extended", kind: "extended", schedule: "daily 19:00" }` (an off-peak hour on an idle machine; add
     `needs` for its steps). It changes no code and files failures as watch issues; the scheduler's environment
     needs `WATCH_KEY` and `WATCH_HOST` (checklist item). Policy: `kit-testing`.
