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
- Licence keys: when the kit copy has a key server (docs/INCLUDED-TOOLS.md, Licence keys), `add` fetches the key
  that came with the kit licence by itself: just make sure `KIT_LICENSE_KEY` is set. Otherwise the keys are in the
  purchase email (or the mail saying the tools are now included) and on the download page. The owner puts them in
  the secret store or sets them in their own terminal; `add` reads `INDIEMARKETER_LICENSE_KEY` /
  `SHOWTAKE_LICENSE_KEY` from the secret store's run command, or `--key-stdin`. Never ask the owner to paste a key
  into chat, never put one on a command line, in a file or a log. No key: the free tiers work; say so. A key "still
  being issued": try again in an hour. A key the tool's maker "refused to issue": retrying does not help; tell the
  owner to write to the contact `add` names, and run `add` again once the new key arrived.
- When `add` or `kit license check` (exit 14) says a server is not one the kit trusts, do not work around it: a
  project file may have been changed. Ask the owner to set the tool's key variable instead; only the owner adds an
  origin to `~/.config/kit/licence.json` or `~/.config/kit/tools.json`, never you.
- Developer-app secrets and passwords of social networks are typed by the owner, in the owner's own terminal or
  browser. You never see or type them.
- Every command is safe to re-run. After any human step, run `kit tools doctor <name> --json` again.
- For the tool's own commands and MCP tools, read its current agent guide (`<site>/agents.md`) or `--help`; the
  tool's MCP `doctor` tool answers setup problems with their fix.

## Steps

1. `bun run kit tools list --json`: which tool runs on this machine and is installed. Ask the owner which ones they
   want, with what each needs:
   - Indie Marketer (Linux, macOS, or Windows through WSL2): ask which networks they want to post to (X, Instagram,
     Facebook Pages, Threads, TikTok; no LinkedIn or Reddit) and say before installing: X charges per post through
     its API; TikTok posts stay private until TikTok audits their app; every network needs a developer app of their
     own, and connecting one is the slow part.
   - ShowTake (macOS 26 or later only): films iOS apps in the Simulator and Mac apps, not web apps.
2. Indie Marketer: `bun run kit tools add indiemarketer --json` (`--no-service` only when the owner keeps the server
   running themselves; `--agent claude|codex|all` when the agent in use is not detected).
   - `status: error`: read `reason` (e.g. the installer's checksum is not published yet: nothing was run; try again
     later). Windows: help the owner set up WSL2, then run it inside WSL.
   - Step `service` `human`: this machine has no service manager that answers (containers, WSL without systemd):
     the owner keeps `indiemarketer-server serve` running (e.g. in tmux), or turns systemd on and you run `add` again,
     which sets the service up.
   - `data.human` lists what is left: connect accounts with `references/connect-accounts.md`, one network at a time,
     only the networks the owner chose.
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
