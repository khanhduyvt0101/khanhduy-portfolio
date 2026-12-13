# Job: extended gate (nightly)

Run the broad, slow suites that are not part of the merge gate and report what fails. Change no code and commit
nothing. This job runs off-peak on an idle machine.

1. Run once: `bun kit/core/cli/src/main.ts gate extended --json > .autopilot/extended.json` (exit 5 = failures).
   Steps skipped with `needs host` are not failures.
2. No failed step: reply "extended: green" and stop.
3. File the failures as watch issues, one per failing step (the script groups repeats into the same issue):
   `bun kit/core/watch/js/kit/report-gate.ts .autopilot/extended.json`
   It needs `WATCH_KEY` and `WATCH_HOST` in the environment; without them it only prints the failures.
4. Reply with one line per failing step: step id, the first failing test or error, and whether it looks like a
   product bug, a flaky test or an environment problem. Do not retry and do not fix: the bugfix job picks the
   issues up.
