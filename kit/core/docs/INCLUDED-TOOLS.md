# Included tools

Two marketing tools made by the same team as this kit. The kit installs and checks them with one command each: the
tool's official signed build from its own download, never source. They stay optional: no gate, job or script needs
them, a product works the same without them, and the owner may use any other tool instead.

| Need | Tool | Where | Runs on |
|---|---|---|---|
| Social posting and scheduling, driven by the agent over MCP | Indie Marketer | https://indiemarketer.app | Linux (x64, arm64, glibc) with a systemd service; macOS with a launchd service; Windows through WSL2 |
| Demo videos, store previews and launch assets, filmed by the agent: iOS apps (in the Simulator) and Mac apps, not web apps | ShowTake | https://showtake.app | macOS 26 or later only |

What to know before installing:

- **Indie Marketer** posts to X, Instagram, Facebook Pages, Threads and TikTok through developer apps the owner
  creates, one per network (the agent walks the owner through it). X charges per post through its API (credits
  bought in X's developer console). Instagram, Facebook Pages and Threads need a Meta business app with the posting
  accounts added as testers. TikTok posts stay private until TikTok audits the owner's app. LinkedIn and Reddit are
  not supported. Installing takes one command; connecting a network is the slow part.
- **ShowTake** needs a Mac with macOS 26 or later, and Screen Recording and Accessibility permission to film Mac
  apps (iOS apps in the Simulator need neither).

## Install (the agent offers it; the owner decides)

```sh
bun run kit tools list --json
bun run kit tools add indiemarketer --json      # or: showtake
bun run kit tools doctor indiemarketer --json   # pass/fail per check, each with its fix
```

The agent follows skill `kit-install-tools`. Every step is safe to re-run: what is installed, activated or
registered already is skipped, and what is missing (such as the background service) is set up.

- **Indie Marketer:** downloads the official installer and runs it only when it matches the sha256 published next
  to it (`install.sh.sha256`; when that is missing nothing runs). The background service is its own step: on Linux a
  systemd service, on macOS a launchd LaunchAgent, set up only where a service manager answers. Where none does
  (containers, WSL without systemd) the owner keeps the server running in the foreground (`indiemarketer-server
  serve`, e.g. in tmux), or turns systemd on and runs `add` again. `--no-service` installs no service; a later `add`
  without it sets the service up. Windows asks for WSL2. Then it prepares the data folder, activates the licence and
  registers the MCP server for the agent in use (Claude Code: the repo's project scope; Codex: its `config.toml`,
  parsed as TOML and replaced atomically with every other line kept). Last, the owner connects at least one account
  (skill `kit-install-tools`, `references/connect-accounts.md`). Doctor: binary, server running, licence active, MCP
  registered, at least one connected account.
- **ShowTake:** on macOS 26 or later only (skipped elsewhere, with the reason). Downloads the disk image named by the
  official release list and checks its sha256, Gatekeeper's verdict (notarized Developer ID) and the signer (the
  maker's team and the app's bundle id) before it copies the app to `/Applications`. Then it registers its MCP server
  (user scope), opens it once, and asks the owner to turn on Screen Recording and Accessibility for ShowTake (macOS
  lets only a person do it). Doctor: app present, MCP registered, licence Pro.

## Licence keys

A kit copy that comes with licences delivers the keys with the purchase: in the purchase email (or the mail saying
the tools are now included) and on the download page. Never paste a key into an agent chat: keep it in the secret
store, or set it in your own terminal.

The kit takes, in this order: `--key-stdin` (the key on stdin), `INDIEMARKETER_LICENSE_KEY` /
`SHOWTAKE_LICENSE_KEY` from the environment (the secret store's run command), or, when the kit copy's `kit.json`
names a key server (`includedToolKeys: { url }`), the tool's key that came with the kit licence: `add` asks that
server with `KIT_LICENSE_KEY`, only when the tool is not licensed yet. So with `KIT_LICENSE_KEY` set, `kit tools add
<name>` needs no key at all. A key the server has not issued yet is said plainly ("still being issued; try again in
an hour or check your mail"). When the tool's maker refused to issue it (the server answers `problem`, e.g.
`key_changed` or `license_revoked`), `add` says so and whom to write to (`includedToolKeys.support`, else the kit
seller), since trying again does not help; `kit tools doctor` shows the same until an `add` gets a key.

- The kit licence key goes only to a key server whose origin is a trusted kit licence server: built into the kit
  (an edition pins its own) or listed in `~/.config/kit/licence.json` (`kit license check`, exit 14 otherwise), never
  one named only by a project's `kit.json` or manifest; a redirect is refused, never followed. A key server of your
  own on another origin is used only when you list its origin in `~/.config/kit/tools.json` (`{ "keyServers":
  ["https://keys.example.com"] }`; https, or http on loopback only): a setting of the user, never of a project. Both
  files are read from the home directory only (`XDG_CONFIG_HOME` can come from a project's `.env`).
- A tool key reaches the tool on stdin (or its own environment variable for that one process), not on a command
  line; only an older Indie Marketer server whose help shows neither gets it as an argument, and `add` says to
  update it (a server whose help does not answer gets no key: the owner runs `activate --key-stdin`). Installers and other helpers the kit runs get an environment without `KIT_LICENSE_KEY` or any
  `*_LICENSE_KEY`.
- A key never reaches output, logs or a file the kit writes; `kit tools doctor` shows where the active key came from
  (`key-source`).

Without a key both tools still work on their free tier; each tool's site sells a licence. When ShowTake's MCP server
offers no activation tool, `add` leaves one step for the owner: paste the key in ShowTake > Settings > License.
