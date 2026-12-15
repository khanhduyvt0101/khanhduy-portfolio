# Included tools

Two marketing tools made by the company that wrote this kit. The kit installs and checks them with one command
each: the tool's official signed build from its own download, never source. They stay optional: no gate, job or
script needs them, a product works the same without them, and the owner may use any other tool instead.

| Need | Tool | Where | Runs on |
|---|---|---|---|
| Social posting and scheduling, driven by the agent over MCP | Indie Marketer | https://indiemarketer.app | Linux (x64, arm64, glibc) with a systemd service; macOS with a launchd service; Windows through WSL2 |
| Demo videos, store previews and launch assets of iOS and Mac apps | ShowTake | https://showtake.app | macOS 26 or later |

## Install (the agent offers it; the owner decides)

```sh
bun run kit tools list --json
bun run kit tools add indiemarketer --json      # or: showtake
bun run kit tools doctor indiemarketer --json   # pass/fail per check, each with its fix
```

The agent follows skill `kit-install-tools`. Every step is safe to re-run: what is installed, activated or
registered already is skipped.

- **Indie Marketer:** runs the official installer with a systemd service on Linux (`--no-service`: none; the owner
  then keeps the server running), on macOS with a launchd service (until the official installer supports macOS the
  step fails with a clear message), and on Windows asks for WSL2. Then it prepares the data folder, activates the
  licence and registers the MCP server for the agent in use (Claude Code: the repo's project scope; Codex: its
  `config.toml`). Last, the owner connects at least one account with their own developer app, one network at a
  time (skill `kit-install-tools`, `references/connect-accounts.md`). Doctor: binary, server running, licence active,
  MCP registered, at least one connected account.
- **ShowTake:** on macOS 26 or later only (skipped elsewhere, with the reason). Downloads the notarized disk image
  named by the official release list, checks its sha256 and the notarization, copies the app to `/Applications`,
  registers its MCP server (user scope), opens it once, and asks the owner to turn on Screen Recording and
  Accessibility for ShowTake (needed to film Mac apps; macOS lets only a person do it). Doctor: app present, MCP
  registered, licence Pro.

## Licence keys

A kit copy that comes with licences delivers the keys with the purchase. The kit reads `--key <licence>` or, better
(no key on a command line), `INDIEMARKETER_LICENSE_KEY` / `SHOWTAKE_LICENSE_KEY` from the environment or the secret
store's run command. A key never reaches output, logs or a file the kit writes. Without a key both tools still work
on their free tier; each tool's site sells a licence.

When ShowTake's MCP server offers no activation tool, `add` leaves one step for the owner: paste the key in
ShowTake > Settings > License.
