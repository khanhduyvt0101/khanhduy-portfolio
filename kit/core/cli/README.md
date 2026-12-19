# cli

The `kit` CLI: `bun kit/core/cli/src/main.ts <command>` (root script: `bun run kit <command>`). No dependencies.
Runs on macOS, Linux and Windows (Windows 11 run: `docs/STATUS.md`). Every command is an optional shortcut: plain
`bun test`, tsc and git stay valid, and nothing breaks when a kit command was not used.

Every command takes `--json` and then prints exactly one object: `{ status, reason, data, next }`.
`status` is `ok`, `action_required` or `error`; `next` lists commands to run next.
Exit codes: `0` ok (also `action_required` when an agent can continue alone), `1` internal error or wrong usage,
`2` login needed, `3` a human must act, `4` confirmation needed, `5` checks failed.

| Command | What |
|---|---|
| `kit init product\|platform --id <id> --dir <dir> [--name --domain --bundle-prefix --company --upstream --platforms a,b\|none --no-git]` | create a repo from the templates (product default: kit.json `productPlatforms`) |
| `kit add platform <id> [--path key=dir]`, `kit add modules [<id>...]` | install a pack and the core modules it needs; `modules`: core modules into an adopted repo (default: base + what its packs require), new files only; `data.wiring` and `data.rootFiles` list what to add by hand |
| `kit adopt [platform <id>] [--id <id>] [--map pack.key=dir]` | write `.kit/*` for an existing repo; edits no product file |
| `kit check [--offline]` | newer `<tagPrefix>x.y.z` tag upstream? (`kit.tagPrefix` of the manifest). `kit.upstream` may be `~/<path>` (under the user's home); an address the owner chose (`--upstream`, `--set-upstream`) is kept when a newer kit's `kit.json` names another |
| `kit update --plan [--to <version>]` | releases, changes, every core file as pristine / customized / deleted, and `data.merge` |
| `kit update --apply-pristine [--yes]` | replace pristine core files, rewrite managed parts, advance the manifest |
| `kit update --done <id>` / `--skip <id> --reason <text>` | close a change the script left for the agent |
| `kit update --set-upstream <url\|path>` | record where this repo fetches kit updates from (`kit.upstream` of the manifest: a git URL, a path or a bundle file). A kit handed out as files names it once in its `kit.json` `upstream`: `kit init` uses it when `--upstream` is not given, and `--apply-pristine` from such a kit moves the manifest to it |
| `kit update --check` | off unless `latestReleaseUrl` is set in the kit's `kit.json` (kept as `kit.latestReleaseUrl` in the manifest): one GET (no key, nothing about the machine) of JSON `{ version, date, breaking, notes }`; prints one line when a newer version exists (`kit doctor` prints the same line, finding `kit-update-available`, info), nothing when up to date or unreachable; always exit 0. `kit update --update-check off` turns it off for this repo (manifest `kit.updateCheck: false`, kept across updates); `on` undoes it |
| `kit doctor [--fleet <fleet.json>]` | cheap checks only (finding ids below) |
| `kit doctor --support` | the same run as text for a support message (exit 0): OS, Bun version, kit name / version / commit, packs, modules, findings; env values, URLs, host and user names and paths outside the repo are replaced by placeholders, the upstream and the product's name are left out |
| `kit gate fast\|full\|deploy\|extended [--all] [--affected] [--no-cache] [--plan] [--base <ref>] [--jobs <n>]` | run a gate (`kit/core/gates/README.md`); exit 5 on failure |
| `kit services list`, `kit services install\|check\|uninstall <name> [--purge] [-- <installer args>]` | the kit's own self-hosted services (kit.json `installable.<module>.services[]`): `list` prints what each does, what it needs (RAM, ports, accounts, OS, tools) and, from its installer's `--check`, whether it is installed and healthy; the verbs run that one service's installer (`check`: not installed = `action_required`, drift or unhealthy = exit 5; `uninstall` needs `--yes`) |
| `bun kit/core/cli/src/service-install.ts --spec <service.json> [install \| --check \| uninstall [--purge]]` | not a `kit` command: the shared installer behind each service's `deploy/install.sh` (Linux, systemd; `docs/standards/service-installers.md`) |
| `kit forge status require <sha> [--context <c>]` | exit 0 only when the commit carries a `success` status of the context (default `kit/gate-full`), else exit 5 with the state found; for taggers and release jobs (the other `kit forge` verbs: `--help`) |
| `kit tools list`, `kit tools add <name> [--key <licence>] [--agent claude\|codex\|all\|none] [--no-service]`, `kit tools doctor [name]` | the included marketing tools (`docs/INCLUDED-TOOLS.md`, catalogue `src/tools/catalog.ts`): `add` installs the official signed build, activates the licence (`--key`, the tool's env var, or, when `kit.json` sets `includedToolKeys: { url }` (manifest `kit.includedToolKeys`), the key included with the kit licence fetched with `KIT_LICENSE_KEY`; never printed or written; contract `src/tools/keys.ts`), registers the MCP server for Claude Code / Codex, and lists what is left for a person in `data.human` (`action_required`, exit 0); `doctor` = pass/fail/warn/skip per check with `fix`, exit 5 on a fail, plus `key-source` (where the activated key came from); every step is safe to re-run |
| `kit license check`, `kit license notice [--write]` | off unless configured (`license` in `kit.json`, `kit.license` in the manifest); see Licence |
| `kit feedback send\|list\|flush` | off unless configured (`feedback` in `kit.json`, `kit.feedback` in the manifest); see Feedback |
| `kit events check\|gen\|audit` | the event catalogue `telemetry/events.json`: rules + release diff + ratchet, typed `events.gen.ts`, daily Watch audit (tracking.md rule 2) |
| `kit stripe catalog plan\|apply` | the product's Stripe catalogue (`stripe-catalog.ts` spec: products, prices by lookup key, tax codes, portal, webhook) against its account: plan = changes, apply = idempotent (skill kit-billing) |
| `kit telemetry on\|off\|status` | opt-in usage events, offered only when `kit.json` has `telemetry`; see Usage events |
| `kit map` | regenerate `.kit/map.md` |
| `kit context --job <job id>` | briefing for an autopilot job (`data.briefing`); missing services are reported, not fatal |
| `kit fleet status\|update\|run --fleet <file> --root <dir> [--only a,b] [-- <kit command>]` | the same across every product checkout |
| `kit schema` | this catalogue with every option, as JSON |

Global options: `--json`, `--yes`, `--dry-run`, `--offline`, `--dir <repo>`, `--kit <kit checkout>`.

## Doctor findings
`manifest-invalid`, `config-invalid`, `customization-undocumented`, `core-customized` (info), `core-deleted`,
`customizations-missing`, `agents-missing`, `agents-too-large` (> 4096 bytes), `package-agents-too-large` (> 2048
bytes), `claude-md`, `rgignore-missing`, `rgignore-core`, `managed-missing`, `update-pending`, `pack-copy-missing`,
`pack-path-missing`, `file-too-long` (> 500 lines of hand-written source), `fleet-unreadable`, `fleet-invalid`,
`fleet-unknown-id`, `wire-check-missing` (a pack `wire.checks` file does not exist), `watch-key-nonprod` (error:
`WATCH_KEY` set in a non-production config of a pack path: a non-production `wrangler.jsonc` env, `.dev.vars`,
`.env.example|development|preview|staging|test`, a debug/preview `*.xcconfig` or `*.properties`; native and `vars`
also the cashbook secret), `deploy-no-target`, `env-store-shared`, `env-alias` (warn: `APP_ENV=prod`),
`foreign-nonprod` (warn), `store-unused` (warn: a declared store binding no source names; `standards/storage.md`),
`autopilot-job` (bad or duplicate id, unknown kind, malformed capability name in `needs`, prompt missing or > 6144 bytes),
`autopilot-agent` (jobs but no agent command), `autopilot-report` (a webhook sink holds a URL instead of an env name),
`fast-gate-rule-missing` (`AGENTS.md` does not name `gate:fast`), `git-hooks-missing`, `git-hooks-not-installed` (warn: the checkout's
hooks dir lacks the kit stub, or this worktree has no lefthook), `hooks-prepare-missing` (warn: `prepare` does not run
`scripts/hooks-install.ts`, so fresh clones get no hooks), `company-block-stale`, `adopt-debt`/`customization-stale`
(a `kit adopt` line open/fixed), `license` (error, only with a licence configuration). Not checked: env vars or secrets being set, stale docs, map freshness, gate status.
Environment rules: `standards/environments.md`.

## Files the CLI owns

- `.kit/manifest.json`: installed kit version, per core file the hash the kit shipped, package paths per platform.
- `.kit/packs/<id>/pack.json`: copy of each installed pack's contract (gate steps, wiring).
- `.kit/managed.json`: which text blocks and JSON keys the kit rewrites on update.
- `.kit/manifest.json` `changes.pending`: what an update left for the agent (customized files, scaffold changes). Gone when done (an old `.kit/update-pending.json` is folded in and deleted by the next update command).
- `.kit/map.md`, `.kit/cache/` (ignored by git).

## Update

Updates read `notes/` and legacy `changes.json`. For the first plan from an older
CLI, run the target checkout’s CLI with `update --plan --kit <target> --dir <product>`. Apply already switches.

For every customized file the agent must merge, the CLI gives three repo-relative paths: `ours` (the product
file), `base` (the file at the installed kit version, `.kit/cache/upstream/<installed>/core/...`) and `theirs`
(at the target version, `.kit/cache/upstream/<target>/core/...`). `--plan`: in `data.merge[<path>]`. After
`--apply-pristine`: in `data.left.customized[]` and the manifest's `changes.pending`. No upstream clone is needed.

`data.left` also holds `deleted` files, `changes` (intent + verify commands), `optional` (opt-in packs) and
`human`. Re-apply each intent, run its `verify` commands, then `kit update --done <id>`. A change with `touches.db`,
`touches.env` or `touches.secrets` stops with exit 3 until `--yes`. `--apply-pristine` also refreshes the `company`
block of `AGENTS.md` from `<platform>/agents/AGENTS.block.md` when a platform checkout is known (env `KIT_PLATFORM`, else `platform` in
`kit.config.ts`, else the directory of the configured `fleet`); `data.company.state` reports it. A target kit with
another CLI applies through its own CLI; an up-to-date apply rewrites old-layout `.kit/*.json` (`data.normalized`).

## Licence (extension point, off by default)

A kit copy turns it on with `license` in its `kit.json`: `validateUrl`, `notice`, `purchaseUrl`, optional
`organizationId` (sent as `organization_id`), `productNotice` (a line for the `rules` block of AGENTS.md; `{order}` =
`order` of `.kit/license.json`), `match` (licence-file field -> path in the validate answer, default `order:
order_id`; a field the answer lacks is not compared) and `valid` (`{ path, values }`: a 200 counts only when that
answer field is one of the values, e.g. `valid: ["true"]` or `status: ["granted"]`). `kit init` copies it to
`kit.license` of the manifest, with `.kit/license.json`. Unset: nothing runs. `kit license check` reads the key from
env `KIT_LICENSE_KEY` and POSTs `{ key }` (plus `organization_id` when configured, nothing else) to `validateUrl`:
200 = valid (unless `valid` says otherwise), 404 = not valid. Exit 0 valid, 10 no key, 11 not valid, 12 `.kit/license.json` of
another order, 13 server unreachable and no good answer cached, 14 licence server not trusted. Trust comes from
outside the project (`src/licence-trust.ts`): the key goes only to an https origin (http only on loopback) pinned in
`src/licence-pin.json` (`{ "origins": [] }` here; an edition sets its own when it is built) or listed in the user's
`~/.config/kit/licence.json` `origins` (always under the home directory, never `XDG_CONFIG_HOME`, which a project
`.env` can set; ignored when others may write it). The first `kit init` from a kit checkout writes that file once
(0600) with the checkout's licence origin when it is pinned (an unpinned origin is never recorded: the user lists it);
only the user changes it later. A
project `kit.json`/manifest naming any other origin is refused before the key is read; the same rule guards the
feedback server (`auth: license`) and the included tool key server. A good answer is kept 24 h (re-checked in the background
after an hour) and, when the server cannot be reached (or `--offline`), accepted for 30 (env `KIT_LICENSE_CACHE`, default the user cache directory;
a hash, never the key). `kit init` and `kit update` refuse with the same codes and print `notice`; `kit doctor`
reports `license`. `kit license notice [--write]` checks (exit 5) or writes the `kit:begin license` block in a kit
checkout: root `AGENTS.md`, `CLAUDE.md`, `README.md`, five entry skills, the shared autopilot prompt.

## Seats (extension point, off by default)

An edition turns it on by setting `url` in `src/seats-pin.json` (empty here) to its seat API base. Then
`kit login --email <address> [--invite <token>]` gets a code mailed by that server (`POST <url>/login/start` with the
licence key, then `/login/verify`; without a terminal `kit login --code <digits>` finishes it), `kit logout` ends it
and `kit seats [list|invite <email>|remove <id>|buy [n]|upgrade]` manages seats. Tokens (15-minute access, 30-day
rotating refresh) live in the credential store (macOS Keychain via `security`, Linux Secret Service via
`secret-tool`), else `~/.config/kit/seat-session.json` (0600); `KIT_SEAT_STORE=file:<path>` forces a file. Requests
of `kit tools add` and `kit feedback` to the pinned origin carry `x-kit-protocol: 2` and `x-kit-session` when logged
in; without a login they go as before, and an answer with `x-kit-seat: login` prints a one-time suggestion
(`src/seat-session.ts`). The pin is a file next to the CLI, not a manifest field, so older CLIs never see it.

## Feedback (extension point, off by default)

A kit copy turns it on with `feedback: { url, auth? }` in its `kit.json` (`auth`: `license`, the default, or
`none`); `kit init` and `kit update` copy it to `kit.feedback` of the manifest. Unset: `kit feedback` says feedback is
not configured and exits 1; nothing is sent or written. `kit feedback send --kind bug|feature|question|other --title
<line> [--body <text>]` (body from stdin when `--body` is missing) POSTs `{ id, kind, title, body, attachments,
client, created_at }` to `url`; `client` = kit name and version, edition, packs, OS, runtime and `key_id` of
`.kit/license.json`. With `auth: license` the key from `KIT_LICENSE_KEY` goes in header `x-license-key` only; env
values of 12+ characters (the key among them) are redacted from title, body and attachments. `--attach-doctor` adds
`kit doctor --support` (already scrubbed), prints everything first and sends only with `--yes` (exit 4 before).
Unreachable, 429 or 5xx: the item waits in `.kit/feedback-outbox/` (git-ignored, no key) and every later `kit
feedback` run sends it first. Exit 10 no key, 11 key refused (401/403). `kit feedback list` merges the local log with
the server's `GET <url>` `{ items: [{ id, status, note?, ... }] }`. An explicit public `note` appears in text and
JSON and is not written to the local log; `flush` only retries. Wire contract: `src/feedback.ts`.

## Usage events (extension point, opt-in)

A kit copy offers them with `telemetry: { url, licenceLink? }` in its `kit.json` (copied to `kit.telemetry` of the
manifest like `feedback`). Nothing is sent until the person says yes: `kit init` asks once on a terminal (Enter = no;
without a terminal the result carries the question for the agent to relay), `kit telemetry on|off|status`
(`--anonymous`: without the licence link) changes it. The decision, the agreed address and a random install id live
in `~/.config/kit/telemetry.json` (0600); events go only to that address. Sent: `kit_installed`,
`kit_install_failed`, `autopilot_first_run_completed|failed` (once each), `kit_update_applied|failed`,
`kit_telemetry_opted_in`, each with kit name and version, OS family, CPU arch and its listed codes and counts (step,
error code, packs, duration). Never code, paths, product names, content or keys. `licence_ref` (HMAC keyed with the
key's SHA-256) only when `licenceLink` was in the agreed wording and the address is a trusted licence server.
`KIT_TELEMETRY=0` / `DO_NOT_TRACK=1` stop every send. One try, 3 s, never fails a command. Contract: `src/telemetry.ts`.

## Managed parts

- Text: lines between `kit:begin <id>` and `kit:end <id>` markers (e.g. `<!-- kit:begin rules -->`).
- JSON: dotted key paths per file in `.kit/managed.json` (e.g. `scripts.gate:fast`, `hooks`).
- Everything else belongs to the product and is never rewritten; so is each `<file>:<key or block id>` under `skip`.

## Hooks (`scripts/`)

Optional, for an agent tool with edit and stop hooks (the template wires them in `.claude/settings.json`):
`hook-format.ts [file]` (Biome formats the file and applies safe bug-catching fixes) and `hook-stop.ts` (runs
`gate fast`, sends failures back at most twice per session). Nothing depends on them. Enforcement with any tool:
git hooks from `kit/core/config/lefthook.base.yml` (pre-commit: Biome on staged files; pre-push: `kit gate fast`),
installed by `prepare` (`scripts/hooks-install.ts`: stubs that run the lefthook of the worktree in use and refuse when it
is missing, never a `lefthook install` path bound to one worktree),
the `gate:fast` rule in `AGENTS.md`, the autopilot runner's gate before a merge (`docs/standards/gates.md`).
Schemas: `schemas/*.schema.json`. Contract: `contract.test.ts`.
