# Claude Code driver

Runs one autopilot session with the Claude Code CLI. `driver.ts` turns the runner's placeholders into CLI flags,
gives the prompt on stdin and writes the CLI's JSON result to `{usage_file}` (turns, tokens, cost and model are read
from it). Flags verified with Claude Code 2.1.332; after an update compare them with the CLI's `--help`.

```ts
autopilot: {
  agent: {
    command:
      "bun kit/core/autopilot/agent-hosts/claude-code/driver.ts --prompt-file {prompt_file} --usage-file {usage_file} " +
      "--max-turns {max_turns} --max-budget-usd {max_budget_usd} --model {model} --effort {effort} " +
      "--profile {profile} --toolsets {toolsets}",
  },
}
```

| Runner value | Claude Code |
|---|---|
| `{max_turns}`, `{max_budget_usd}` | turn limit, spend limit of the session (the runner still kills it at `timeoutMin`) |
| `{model}`, `{effort}` | model and effort; empty = the CLI's default, no flag |
| `{toolsets}` (lean default `terminal,file`) | `terminal` = Bash, `file` = Read, Edit, Write, Glob, Grep, `web` = WebFetch, WebSearch; any other name is passed as a Claude Code tool name. Only these tools exist in the session and they run without a prompt (`dontAsk`) |
| `{profile}` | optional settings file of the unattended profile (`--settings`) |
| `--cost plan` (fixed flag, no placeholder) | the login is a subscription plan (setup token): the session books 0 USD, the CLI's list-price estimate is kept as `list_cost_usd` in the usage file; default `api` books the CLI's `total_cost_usd` |
| lean session (rule 11) | no MCP servers, no skills or slash commands, settings and `CLAUDE.md` of the repo only, no saved session |
| run profile (`KIT_RUN_PROFILE`, standard `security.md`) | `contained`/`reader`: no settings file of the repo (`--setting-sources ""`); `reader`: no Edit/Write/web tools; an unknown profile exits 78 before the CLI starts |

Extra CLI flags: append ` -- <flags>` to the command (passed through unchanged). `KIT_CLAUDE_BIN` points at
another binary. Exit: the CLI's code, or 1 when its result is an error (turn or budget limit reached). A rate-limit
stop shows as a 429 in the JSON result or a limit phrase, and the runner holds the run as `skipped / quota`.

Login for unattended runs: a long-lived token in the scheduler's environment (the CLI's own docs name the variable
and the command that creates it), never in the repo. Test: `bun test kit/core/autopilot/agent-hosts`.
