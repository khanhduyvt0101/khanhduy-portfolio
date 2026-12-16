# Codex driver

Runs one autopilot session with the Codex CLI (`exec`, non-interactive). `driver.ts` gives the prompt on stdin, reads
the JSON events and writes their summed token counts to `{usage_file}`. Flags verified with codex-cli 0.174.0; after
an update compare them with `exec --help`.

```ts
autopilot: {
  agent: {
    command:
      "bun kit/core/autopilot/agent-hosts/codex/driver.ts --prompt-file {prompt_file} --usage-file {usage_file} " +
      "--model {model} --effort {effort} --profile {profile} --toolsets {toolsets}",
  },
}
```

| Runner value | Codex |
|---|---|
| `{model}`, `{effort}` | model and reasoning effort; empty = the CLI's default |
| `{toolsets}` (lean default `terminal,file`) | Codex's own shell and patch tools; `web` adds live web search |
| `{profile}` | a Codex config profile (`--profile`); without one the user's config is not loaded (no MCP servers or connectors from it) |
| sandbox | `workspace-write` with network on, writes limited to the worktree and its git dirs (a linked worktree keeps its index under the common dir's `worktrees/<name>`); no approval asks (`approval_policy="never"`); `KIT_CODEX_SANDBOX` overrides the mode (any other mode gets no network flag), for operator runs only: a run whose `KIT_RUN_PROFILE` is `contained` or `reader` (standard `security.md`) never gets more than `workspace-write` and loads no user config, a reader without network, unless the runner started it inside an OS sandbox (`KIT_RUN_SANDBOXED=1`); an unknown profile exits 78 |
| `{max_turns}`, `{max_budget_usd}` | no Codex flag: the runner's `timeoutMin` bounds the session; `dailyBudgetUsd` still caps the product |

Usage: `turns` = completed items (commands, edits, messages; not model calls), `input_tokens` includes the cached
part (`cache_read_tokens`), cost 0 (Codex reports none; plan runs are allocated by run count). The events name no
model: the ledger shows one only when the job sets `model`. Exit: the CLI's code, or 1 on a failed turn; a
usage-limit message makes the run `skipped / quota`. `KIT_CODEX_BIN` points at another binary. Login: the CLI's own
login or key in the scheduler's environment. Test: `bun test kit/core/autopilot/agent-hosts` (a stand-in CLI).

Real runs (codex-cli 0.174.0, plan login, CLI default model, job effort `low`), one weekly `growth` job of a web
product, against the same job run the same day by another host on the same model family:

| | other host | Codex, first driver | Codex, this driver |
|---|---|---|---|
| turns | 16 | 21 items | 14 items |
| input / cached / output tokens | 680k / 617k / 5.2k | 1.00M / 965k / 3.2k | 651k / 612k / 2.3k |
| agent time | 153 s | 120 s | 76 s |
| result | 10-row table committed, 2 proposals, `gate fast` passed | same numbers; commit refused (git dir read-only), no network | same numbers, 5-row table (dropped the earlier zero rows), 1 proposal, committed; `gate fast` refused in the sandbox (offload packing: cross-device link) |

Limits: no turn or budget cap inside the session (only the runner's time limit). The sandbox still blocks writes
outside the worktree and its git dirs, and its separate mounts break tools that move files across them (a gate
offload that packs git objects failed with "cross-device link"); the runner's own gate after the session is not
affected. A job that must do that inside the session needs `KIT_CODEX_SANDBOX=danger-full-access` on a host that is
itself the boundary.
