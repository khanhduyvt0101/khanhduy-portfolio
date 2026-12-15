---
name: kit-install-tools
description: Use when installing the included marketing tools. Add, check.
---

# kit-install-tools

Install the two included marketing tools (Indie Marketer for social posting, ShowTake for demo videos;
`kit/core/docs/INCLUDED-TOOLS.md`, `docs/INCLUDED-TOOLS.md` in a kit checkout) for the agent in use, then walk the
owner through the steps only a person can do. Offer it; never install without the owner's yes.

## Rules

- Pass `--json` to every `kit tools` command; read `status`, `data.steps`, `data.human` and `next`.
- Licence keys: from the purchase (the owner gives them, or they sit in the secret store). Give a key to the kit
  through `INDIEMARKETER_LICENSE_KEY` / `SHOWTAKE_LICENSE_KEY` set by the secret store's run command, never on a
  command line you show, never in a file, chat message or log. No key: the free tiers work; say so.
- Developer-app secrets and passwords of social networks are typed by the owner, in the owner's own terminal or
  browser. You never see or type them.
- Every command is safe to re-run. After any human step, run `kit tools doctor <name> --json` again.
- For the tool's own commands and MCP tools, read its current agent guide (`<site>/agents.md`) or `--help`; the
  tool's MCP `doctor` tool answers setup problems with their fix.

## Steps

1. `bun run kit tools list --json`: which tool runs on this machine and is installed. Ask the owner which ones they
   want. ShowTake runs only on macOS 26+; Indie Marketer on Linux, macOS, or Windows through WSL2.
2. Indie Marketer: `bun run kit tools add indiemarketer --json` (`--no-service` only when the owner keeps the server
   running themselves; `--agent claude|codex|all` when the agent in use is not detected).
   - `status: error`: read `reason` (on macOS before the official installer supports it: a clear message; offer the
     tool's Mac app instead, or wait). Windows: help the owner set up WSL2, then run it inside WSL.
   - `data.human` lists what is left: connect accounts with `references/connect-accounts.md`, one network at a time.
3. ShowTake: `bun run kit tools add showtake --json`. Then ask the owner to turn on ShowTake in System Settings >
   Privacy & Security > Screen Recording and > Accessibility (only for filming Mac apps; iOS apps in the Simulator
   need neither). If `data.human` says the key must be pasted in the app, tell the owner: ShowTake > Settings >
   License.
4. Start a new agent session when the new MCP tools do not show up (most agents load MCP servers at start).
5. `bun run kit tools doctor --json` until every check of each chosen tool passes. A `fail` carries its `fix`.
6. Record the result: a line in the product's `docs/growth.md` tools list (tool, date, doctor green or what is
   open); open human steps go to `.kit/human-checklist.md` with `verify: kit tools doctor <name> --json`.

## Pitfalls

- An MCP server registered for one agent is invisible to another: `--agent all` when the owner uses both.
- Claude Code project scope writes the repo's `.mcp.json`: commit it only if the whole team uses the tool.
- Indie Marketer counts this machine as one device of the licence: deactivate it there before moving the server.
- Never approve, retry or delete posts for the owner unless the owner turned that on; drafts wait for approval.
