---
name: kit-agent-host
description: Use when setting up the agent host (Claude, Codex, Hermes).
---

# kit-agent-host

Set up the **agent host**: the tool that runs each agent session and holds the model accounts; if it can, it also
schedules the jobs and delivers messages. The kit runner (`kit/core/autopilot`) calls it through one command and
does the rest. Hosts with ready drivers: **Claude Code** (`kit/core/autopilot/agent-hosts/claude-code/`, one
clean-room run) and **Codex** (`.../agent-hosts/codex/`, one real growth job). **Hermes Agent** with a Telegram bot
(docs: https://hermes-agent.nousresearch.com/docs, index at `/docs/llms.txt`) also schedules and delivers itself.
Use the tool the user already has. Without a host scheduler the jobs go to OS timers (`kit-autopilot-setup` step 8);
without chat, reports go to a webhook or a mail command (`kit-reporting`). Rules:
`kit/core/docs/standards/autopilot.md`.

## Rules

- **Read before you run.** This skill names capabilities and outcomes, not commands. Agent hosts, chat services
  and git-host CLIs change often: open the tool's current official docs or its `--help` for every step, and use
  what you find there. If a capability below does not exist in the installed version, stop and tell the user.
- Exact commands appear here only for this repo's own CLI (`bun run autopilot ...`, `bun run kit ...`).
- You never log an account in, create a bot, change the host's scheduler, reload its gateway or apply a patch
  unless the user asked for that step in this session. Prepare, show what will change, then ask.
- Secrets (tokens, bot credentials, webhook URLs) are entered by the human or stay in the host's own store. Never
  print, copy into the repo or pass them on a command line.
- One account is enough. Do not propose several accounts unless the user's usage needs it (step 6).
- Agents leave the host clean (`docs/standards/stalls.md` rule 10): temporary files, units, `tmp-*` test monitors and
  probe issues only through the host tool `kit-tmp` (TTL, `--by <agent>`, hourly sweep); before an agent reports
  done it runs `kit-tmp clean --by <agent>` and the Hub status read shows no item it caused. Put this in every agent
  brief and job prompt that may create such things. The Hub hands any item red for 10 min to a fixer
  (`HUB_HEAL_COMMAND`); a run-log `ROOTFIX-NEEDED` line nobody owns wakes the escalation job after 2 h.

## What the host must be able to do

| Capability | Outcome the kit needs | Without it |
|---|---|---|
| Non-interactive run | one command runs one agent session in a directory and exits 0 / non-zero | not usable as a host |
| Turn and time limit per run | the run stops by itself at the job's limits | runner still kills at `timeoutMin` |
| Usage report | a JSON file with cost, tokens, turns, model after the run | runs are recorded with zero usage |
| Scheduler with run history | runs a plain command (no model) on a cron expression in UTC, keeps past runs | OS timers (`kit-autopilot-setup` step 8) |
| Limit on parallel scheduled jobs | at most N runs at once on the machine | pick schedules that do not overlap |
| Unattended approvals | tool calls are not held for a human in a scheduled run | jobs hang until the time limit |
| Message delivery from a command | text on stdin reaches a chat or topic | use the `webhook` sink, or the file only |
| More than one model account | optional, step 6 | one account |

## Steps

1. Check what is installed: the host's version and its status or doctor command (from its docs). Not installed:
   give the user the official install instructions and stop; installing is their decision.
2. Find, in the current docs, how this host does each row of the table. Write the answers in
   `.kit/agent-host.md` (which host, version, date, the doc page per capability). That file is the memory for the
   next agent; keep it under 40 lines.
3. Write the driver in `kit.config.ts`. Claude Code or Codex: copy the command from the driver's README
   (`kit/core/autopilot/agent-hosts/<host>/README.md`); it maps the limits and the lean toolset and writes the usage
   file, so steps 3 and 5 are done once its dry run (step 4) looks right. Any other host:
   ```ts
   autopilot: { agent: { command: "<the host's one-shot command>", env: { /* names only */ } } }
   ```
   The runner replaces `{prompt_file}` `{usage_file}` `{max_turns}` `{timeout_s}` `{max_budget_usd}` `{model}`
   `{effort}` `{run_id}` `{job}` `{product}` (shell-quoted), runs the command in the job's worktree and puts the
   prompt on stdin too. `{model}` and `{effort}` are an empty argument when the job sets none: a driver that
   passes them on must accept an empty value or set them per job.
   The shape that worked, **to verify against the current docs before use** (Hermes 0.23.1): the top-level
   one-shot mode with the prompt read from `{prompt_file}` and the usage report written to `{usage_file}`. Its
   turn and time limits for that mode come from the host's config; the chat sub-command's one-shot mode takes
   them as flags but wrote no usage report in that version. The runner reads cost, tokens and turns from the
   usage file under the common field names, so the seam itself is not tied to Hermes.
4. Prove it without scheduling anything: `bun run autopilot run <job> --dry-run --json` shows the filled command in
   `data.command`. Then, with the user's agreement (it spends tokens), one real run of the cheapest job:
   `bun run autopilot run <job> --json`. Expect a ledger row with turns and cost above zero
   (`bun run autopilot ledger --json`). Zero usage: the usage file was not written; fix the driver.
5. Keep the host profile for coding jobs minimal: the lean profile of `kit-autopilot-setup` step 2, passed through
   `{profile}` / `{toolsets}` in the agent command. Measure it:
   `input_tokens` of a one-turn run is the start context every run pays. Tell the user the number.
6. Optional, for heavy use only: more than one model account. This is the host's own feature: set it up from the
   host's current docs, verify with one tiny non-interactive run, never print tokens. If the kit checkout has an
   `host/` directory about your host's accounts (in a platform repo: its installed copy under `infra/`), read
   its README before this step.
7. Set the host's limit on parallel scheduled jobs from what the user chose with `kit-hosts`; set
   `KIT_MAX_AGENT_RUNS=<n>` (agent sessions per machine across products) in `/etc/kit/host.env` to the same number.
   A product's `autopilot.maxAgentRuns` only lowers its share; never raise the machine cap there. If the
   host exits with a reserved code on a rate-limit stop, list it in `autopilot.agent.quotaExitCodes` (check the
   host's current docs).
8. Messages: follow `kit-reporting`. Scheduling the jobs: `kit-autopilot-setup`.

## Stop when

- A capability in the first row is missing, or the docs and the installed version disagree.
- A step needs a login, a payment, a new bot or a gateway reload and the user has not agreed in this session.
  Unattended Claude Code or Codex runs need a login usable without a person (a long-lived token or key in the
  scheduler's environment, from the CLI's docs): creating it is the user's step.
- The real run fails twice for the same reason: report the reason, do not loop.

## Done when

- `.kit/agent-host.md` exists; `autopilot.agent.command` is set; the dry run shows the filled command.
- One real run finished with a ledger row and usage above zero, or the user declined the real run (say so).
- The user knows: how many accounts are pooled, whether a fallback exists, the parallel-job limit, and (if the
  patch was applied) that it is not active until they reload the gateway.
