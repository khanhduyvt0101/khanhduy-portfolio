# Clean room: a fresh web product and one autopilot bug fix with Claude Code

Ran 2026-12-08 in a throwaway Docker container (`node:24` slim image, 3 CPUs, 6 GB; removed afterwards) holding
only a clone of the Kit (branch of note 0.2.0-autopilot-any-agent-host), network, Bun 1.4.4 and Claude Code 2.1.332
logged in by a token in the environment. No host state, no skills, no git host, no deploy.

| Step | Result |
|---|---|
| `kit init product --platforms web`, `bun install`, first commit (hooks ran) | ok, 535 packages |
| `kit gate full` on the fresh product | ok, 10 steps, 16.6 s |
| Seed bug DEMO-1: a price formatter drops the leading zero of the cents; a server test shows it | test fails |
| `autopilot.agent.command` = the Claude Code driver; job `bugfix` (model `sonnet`, effort `low`, 30 turns, 1 USD, `merge: none`, no deploy); prompt override naming DEMO-1 | `autopilot run bugfix --dry-run` shows the filled command |
| `os-timers.ts --kind cron` (no systemd in the container) | the job and the digest as a crontab block |
| `autopilot run bugfix` (real session) | `ok / no_merge` in 37 s: worktree 1 s, agent 30 s, gate 5 s; 6 turns, 0.05 USD, model recorded from the usage file |
| The run's branch | one commit `fix: pad cents to two digits in formatPrice` with `Fixes: DEMO-1`, one line changed in the formatter (not the test); the test passes; `kit gate full` on that tree: 10 of 10 cached from the runner's own green gate |

Not covered here: merge and deploy (no git host or hosting in the room), watch/cashbook/hub, a real systemd or
launchd install (calendars checked by `systemd-analyze calendar` in `bun test kit/core/autopilot/schedulers`, the
units once by `systemd-analyze verify --user` by hand; it needs a user manager, so it is not a test),
a Codex autopilot job (its driver ran one small real session on the host, outside the room), and an agent that set the product up from the docs
alone (the steps above were scripted from the docs).
