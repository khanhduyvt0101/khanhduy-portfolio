# Architecture

The contract every part of the kit is built against. If code and this file disagree, fix one in the same change.

## 1. What the kit is

One git repository (the *upstream*) with what a company needs to run many products on many platforms with agents:

- **modules** (lanes `core/` and `host/`, section 3): source every product carries unchanged by default (watch SDKs,
  cashbook client, feedback, MCP tools, autopilot runner, gates, config presets, gradual rollout, service sign-in +
  read clients, the `kit` CLI).
- **platform packs** (`kit.json` `packs`: web, mac, ios, android, discord, service, mcp, windows, actor, connector,
  browser-ext): a template plus its gate steps. `core/mcp` +
  pack `mcp`: the tools every product MCP server shares, stdio, one TypeScript codebase for macOS, Windows, Linux.
- **templates**: product root (+ kit.json `productPlatforms` packs), platform repo; **skills**, **standards**; **notes**.
- **services/{watch,feedback,cashbook,buildq}**: self-hosted services; optional platform modules `<name>-server`.

Nothing is installed from a package registry: everything is copied into the product repo as source that agents may
read and edit. Updates arrive through upstream git tags (`<kit name>@x.y.z`). **Scope rule.** A command exists only
when it is deterministic, repeated often and clearly cheaper than an agent doing it by hand (hash bookkeeping, copying
templates, cached gates); the rest is a short skill or doc. Every command is optional: plain test runner and `git`.

**No hosted CI.** Every check runs from code in the repo on the owner's own machines (section 7).
**Technology-neutral core.** `host/cli`, `host/gates` and `core/config` depend on no vendor; packs implement the
stack the kit's authors run and a product may swap any layer. **Cross-OS.** macOS, Linux and Windows (Windows 11 ran
the CLI, tests, gates and hooks). **Agent host.** Hermes Agent, Claude Code or Codex, for interactive work and the autopilot; the runner calls
it through one generic command seam with ready drivers (`host/autopilot/README.md`), scheduled by the host or by OS
timers. What was really run and what was not: `STATUS.md`.

## 2. Repositories at a company

```
<company>-platform/            one per company
  kit.company.ts         company name, domains, bundle-id prefix, legal, brand defaults
  fleet.json             the catalogue: every product, its repo, platforms, service ids, autopilot jobs
  infra/  autopilot/     self-hosted services, the company forge (infra/forgejo); company prompt notes (read by no code)
  agents/AGENTS.block.md company rules: fills the `company` block of every product AGENTS.md on update

<product>/               one per product
  AGENTS.md              <= 4 kB: commands + map; shared rules live in managed blocks (CLAUDE.md: @AGENTS.md)
  kit.config.ts          gates, services, autopilot jobs, doctor options
  .kit/manifest.json     what was installed from which kit version, with file hashes
  .kit/customizations.md why this repo differs from the kit (one line per deviation)
  .kit/managed.json      text blocks and JSON keys the kit rewrites on update; `skip`: `<file>:<id>` it must not
  .kit/packs/<id>/pack.json  copy of each installed pack contract, so gates and doctor work offline
  .kit/cache/  .kit/deploys/   git-ignored: gate cache, logs, upstream checkouts, `source`; pack deploy records
  kit/core/              core modules and docs/ (standards, GOALS, STACK); out of the search path (.rgignore)
  packages/<name>/  .agents/skills/  .claude/settings.json   product code; kit skills; optional hooks of one tool
```

A pack installs into one or more `packages/<name>` directories; the manifest records the actual paths, so an
existing repo is adopted without renaming anything. The root `package.json` uses the workspace globs `packages/*`,
`kit/core/*`, `kit/core/*/*`, so modules that are not installed do not break the install.

## 3. Kit repository layout

Four lanes plus flat notes:

| Lane | Holds |
|---|---|
| `core/<module>/` | the SDKs products import (watch, feedback, feedback-native, cashbook client, attribution, support-chat, config, identity, service-read, mcp) |
| `host/<module>/` | runner (`host/autopilot`), `kit` CLI (`host/cli`), gate engine (`host/gates`), rollout (`host/rollout`); host tools (`host/host-tools`, `host/hermes-fast-rotation`, `host/forge-ci`) and the repo skeletons (`host/templates/product|platform`) |
| `services/<name>/` | self-hosted services (watch, hub, cashbook, buildq, feedback, support-chat, support-desk, host-security, webmail) |
| `packs/<id>/` | platform packs: `pack.json`, `template/<package key>/`, `AGENTS.md`, `README.md` (no version of their own: a pack is the one in its kit version); beside them shared layers `packs/layers/<id>/` and channel adapters `packs/channels/<id>/` (section 10) |
| `notes/<id>.json` | one note per change; the id starts with the version line (`0.2.0-<slug>`), never the patch: the first tag that contains the file shipped it |

Every module, whatever its lane, is copied FLAT to `<product>/kit/core/<module>/`, so module code
imports across lanes with flat paths (`../../config/src/index.ts`). Inside the kit those paths resolve through lane
shims: a directory holding `SHIM.md` (`core/autopilot`, `core/cli`, `core/gates`, `core/rollout`, `host/config`,
`host/feedback`, `host/cashbook`) carries one-line re-exports and the old entry points (`core/cli/src/main.ts`,
`core/autopilot/src/main.ts`) that host tools and older kit CLIs call. A shim is never a module and never installed.
`skills/` goes to `.agents/skills/` (pseudo-module `skills`); `docs/` to `kit/core/docs/` (pseudo-module `docs`).
`host/cli/schemas/` is the source of the JSON Schemas (root `schemas/` is a synced copy). `kit.json` holds the name
(release tags are `<name>@<version>`), the version, `baseModules`, `platformModules` and the order of modules and packs.
Modules are discovered from disk: `core/<dir>` is one module unless `kit.json` lists `<dir>/<sub>` ids (then each
subdirectory is a module and files directly in `core/<dir>` form module `<dir>`); a `host/<dir>` is a module only when
`kit.json` `modules` lists it. The CLI reads both this layout and the older one (every module in `core/`, `platforms/`,
root `templates/`, `releases/<version>/notes/`), so it updates from and to either. SDK code (`core/watch`,
`core/cashbook`) is never reformatted; `UPSTREAM.json` records its state and `verify:vendored` compares.
**Services.** `services/<name>/` is the self-hosted half of `core/<name>` (watch, cashbook, feedback): never in
products; platform module `<name>-server` (`kit/services/<name>`, `module.json` gates); its installer copies modules in
the flat layout too. Optional modules are data: kit.json `installable` maps id -> `{from, to}` (services, platform
`host-runner`, `host-resources`, `forgejo`, `host-tools`, `channels` = the store channel adapters as `kit/packs/channels/` for a
product's release command). Host tools: no kit code, gate or job uses them (installable
only; a kit copy may ship without them).

Thin vendoring (opt-in: `kit update --vendor sdk --apply-pristine`, `kit.vendor: "sdk"` in `.kit/manifest.json`): the
modules in `LINKED_MODULES` (`host/cli/src/lanes.ts`: autopilot, cli, docs, skills) are not copied; their
manifest entries stay with no files. The product's pinned revision on the host (`kit-release install --repo .`,
`/opt/kit/releases/<sha>`) provides them: Kit files run through `bun kit/core/config/bin/kit.ts kit/core/<module>/<file>`
(`kit-release exec --kit-path`, exit 78 when the pin is not installed, never another revision), the runner through
`kit-fleet` (`runner: "pinned"` required), Kit docs and skills are read under `$KIT_HOME` (exported to agent sessions). Store channel adapters run through the pinned CLI: `kit channel <adapter> [args]`
(`bun kit/core/cli/src/main.ts channel app-store publish ...`), never by a `kit/packs/channels` path. A thin copy keeps a stub at every module command (`kit/core/rollout/*-cli.ts`)
and channel adapter it leaves out: the stub runs the pinned revision (the rollout file, or `kit channel <id>`), so any path
still runs; importing a stub throws (a product that imports a command names its path, which keeps the real file).
Channel library files (`kit/packs/channels/common.ts`, `sparkle/feed.ts`) and rollout's `src/` always stay.
No symlinks. `gates`, `rollout` and the SDKs stay vendored, trimmed: no Kit tests, fixtures or docs, no package entry
point nothing imports, and a native module reached only by path (`feedback-native/*`, `watch/swift|kotlin|jvm|python`,
`mobile/ios|android`) only when a product file names `kit/core/<module>` (its manifest entry stays; naming it and
`kit update --apply-pristine --vendor sdk` copies it). A module's contract test runs from the pin (gate step `bun test
kit/core/<module>/contract.test.ts` -> `kit/core/config/bin/contract.ts`, which first refuses when the product's copy of
any file the test loads differs from the pin) unless it needs installed dependencies; a module with its own gate steps
(an installable service) keeps its whole copy.

Modules from the pin (opt-in on top of thin vendoring: `kit update --apply-pristine --from-pin watch/js,mobile/ios,...`,
`kit.fromPin` in the manifest; `host/cli/src/from-pin.ts`): the product keeps no copy of those SDK modules at all. One
committed symlink `.kit/pin` -> `/opt/kit/releases/<kit.commit>` (the one exception to "no symlinks"; `kit update`
moves it with the pin, doctor `pin-link` fails when it differs) is the only way in: native code by path (XcodeGen
`path: ../../.kit/pin/core/mobile/ios/KitMobile`; Gradle needs a writable project directory, so the product's build script keeps a
copy of the pinned Gradle projects per revision on the build host and `projectDir` points there; the release is
read-only), JavaScript as an installable package. `kit-release install` builds those for every
revision (`host/host-tools/kit-release/packages.ts` -> `<release>/packages/@kit/<name>`: the package's own files plus
what they import by relative path, at their tree paths, so imports between Kit modules keep working) and the update
points the product's `@kit/*` dependencies at them (`"file:<to root>/.kit/pin/packages/@kit/watch"`); the package
manager copies the package into `node_modules`. Every host that installs or builds the product needs the revision at
`/opt/kit/releases` (build machines get it from `kit-release peers`). A pack's contract test of such a module runs in
place (`bun test --preserve-symlinks ./.kit/pin/core/<module>/contract.test.ts`); gate reach keys every step that
reads through the link or imports a `@kit/*` package the tree has no copy of by the manifest (the pin). Not
allowed: config, gates, rollout, channels, the linked modules and installable services.

## 4. Module classes

| Class | What | On update |
|---|---|---|
| `core` | `kit/core/**` and `.agents/skills/**` | A file whose hash equals the installed hash is replaced by script. An edited file is `customized`: the agent re-applies the change's intent |
| `scaffold` | Everything a pack or template generated under `packages/**` and the repo root | Never synced. The product receives change notes; the agent applies or skips each with a reason |
| `managed-block` | Text between a line containing `kit:begin <id>` and one containing `kit:end <id>` (any comment syntax), and the JSON keys listed in `.kit/managed.json` | Rewritten by script. Everything outside is never touched |

Agents may edit core files: `kit doctor` reports them as customized and the editor adds a line to
`.kit/customizations.md`. Every core module ships one contract test that must keep passing however it was edited.

## 5. Files the CLI owns

### `.kit/manifest.json`

```json
{
  "schema": 1,
  "kind": "product",
  "kit": { "version": "0.1.0", "upstream": "<git url or path>", "tagPrefix": "<kit.json name>@", "commit": "<sha>" },
  "product": { "id": "acme-notes", "name": "Acme Notes", "domain": "notes.example.com" },
  "modules": { "gates": { "version": "0.1.0", "files": { "kit/core/gates/src/run.ts": "sha256:<hex>" } } },
  "platforms": { "web": { "version": "0.1.0", "paths": { "server": "packages/server" } } },
  "changes": { "applied": ["0.1.0-001"], "skipped": { "0.2.0-004": "no bot in this product" } }
}
```

`files` holds the hash of each core file **as shipped by the installed kit version**: equal = pristine, different =
customized, missing = deleted. After an update it holds the hashes of the new version, so an edited file stays
customized. `product` may also carry `bundlePrefix` and `company` (needed to re-render tokens).
`.kit/managed.json`: `{ "blocks": ["AGENTS.md", ".rgignore"], "json": { "package.json": ["scripts.gate:fast"] } }`.

### `notes/<id>.json`
```json
{
  "id": "0.2.0-flush-check-ins", "title": "Flush check-ins before the handler returns",
  "class": "core", "modules": ["watch/js"], "platforms": [],
  "intent": "Await the check-in flush so scheduled handlers do not drop the final event.",
  "why": "Check-ins were lost when the process was frozen right after the handler returned.",
  "verify": ["bun test kit/core/watch/js/contract.test.ts"],
  "risk": "low", "touches": { "db": false, "env": false, "secrets": false }, "optIn": false
}
```

Use a unique topic slug; keep migrated numeric ids. The CLI sorts notes by id, also reads legacy `changes.json`
and rejects duplicates. `class`: `core`, `scaffold`, `platform` (new pack: `optIn: true`), or `agents` (skills and
managed blocks). `touches.db/env/secrets = true` stops the update for a human (exit 3) until `--yes` (`env` = a value the product or its host must set or change; env the Kit's own runner/gate sets for its child processes is not a touch); an `optIn` note that touches only env is `optional` instead (nothing changes until someone sets it). While such a note naming a pack is open, the copy `.kit/packs/<id>/pack.json` keeps the repo's env declarations for the names it changes (`envHeld`): `--done <id>` writes the target's, `--skip` keeps the repo's through later updates. A human-class note is closed with `--done <id>` only after a person approved it (the agent names who in the update PR); a runner note's env is the host's (product: nothing). Optional: `audience` (`fleet`, `edition`, `both` = default), `breaking: true` with a required non-empty `migration` text.

`fleet.json` (platform):
`{ "schema": 1, "company": "acme", "products": [{ "id", "name", "repo", "host", "platforms", "services",
"autopilot", "provides", "uses" }] }`. `id` is the only identifier any system may use for a product: lowercase
`[a-z0-9-]`, the same string everywhere. `provides`: the one production interface for other products; `uses`: ids.

## 6. CLI contract

`kit <command> [--json] [--yes] [--dry-run] [--offline] [--dir <repo>] [--kit <kit checkout>]`. TypeScript for Bun,
no runtime dependencies; in a product it is `kit/core/cli/src/main.ts` (root script `kit`).

With `--json` every command prints one object: `{ "status", "reason", "data", "next" }`. `status` is `ok`,
`action_required` or `error`; `next` lists ready-to-run commands. Without `--json`: one line on success, only the
failing part on failure. Exit codes: `0` ok (also `action_required` an agent can continue alone), `1` internal
error, `2` login or network needed, `3` a human must act, `4` confirmation needed, `5` checks failed.

| Command | What |
|---|---|
| `kit init product\|platform` | Create a repo from the templates, write the manifest; a product gets kit.json `productPlatforms` unless `--platforms` |
| `kit add platform <id>`, `kit add modules [ids]` | Install a pack and the core modules it requires, record paths and hashes; `modules`: core modules into an adopted repo, new files only, root wiring returned as a list |
| `kit adopt [platform <id>] [--map pack.key=dir]` | Bring an existing repo under the kit: writes `.kit/*` only, detects packs, lists deviations |
| `kit check`, `kit update --plan` | Is there a newer `<tagPrefix>x.y.z` tag (reads tags only); changes per release, each core file pristine / customized / deleted |
| `kit update --apply-pristine` | Replace pristine core files, managed blocks and keys; advance the manifest |
| `kit update --done <id>` / `--skip <id> --reason <text>` | Close a change the script left for the agent |
| `kit doctor` | Cheap checks: drift, manifest, AGENTS.md size, long files, hooks, pack paths, jobs, environments |
| `kit gate fast\|full\|deploy\|extended` | Run a gate: cached, quiet, exit 5 on failure |
| `kit schema`, `kit license check`, `kit feedback send`, `kit services list\|install\|check\|uninstall`, `kit tools` | The command and option catalogue; the licence check and the feedback channel of a kit copy that configures them (`kit.json` `license`, `feedback`, off by default: `kit/core/cli/README.md`); the kit's own services, each installed on its own (`standards/service-installers.md`); `kit tools add\|doctor\|list`: the included marketing tools (`INCLUDED-TOOLS.md`) |
| `kit map`, `kit context --job <id>`, `kit fleet status\|update\|run`, `kit forge pr\|status\|release\|repo` | Conveniences: code map, autopilot briefing, the same across a fleet, the git host (Forgejo by default, or GitHub; from `origin`; `kit doctor` warns when the default branch does not require `kit/gate-full`) |

Kit source: `--kit <dir>` (or `KIT_SOURCE`) or `update --to main|<sha>`, else the CLI's own kit checkout, else the
upstream tag of the installed version (`.kit/cache/upstream/<version>/`); if it cannot be fetched, the checkout the
repo was created from (`.kit/cache/source`, or a local upstream path) at the same version, else asks for `--kit`.

Three-way inputs for a customized file, reported by `update` as repo-relative paths: `ours` is the product file,
`base` is `.kit/cache/upstream/<installed>/core/...`, `theirs` is `.kit/cache/upstream/<target>/core/...`.
`kit adopt` never edits an existing file; its deviations: packages no pack covers, pack steps the repo cannot run,
own copies of kit modules, direct SDK imports, coverage thresholds, missing gate scripts, oversized notes, hosted CI.

## 7. Gates

Speed and low token use beat exhaustive coverage. Four gate names everywhere; packs and `kit.config.ts` add steps.

- `fast`: under 30 s. Affected-only: related tests and a cheap typecheck of the affected packages.
- `full` (before a merge): typecheck, unit tests, at most one smoke per platform. Steps whose inputs did not change
  since the last pass are cache hits (Git common directory `kit-gate/` per OS user, keyed by command, cwd and input bytes).
- `deploy`: the `full` steps (cache hits on the same tree) plus build and plan steps. Never re-runs tests.
- `extended` (optional): broad or slow suites (device matrices). Never part of a merge or release; run nightly.

No gate has a lint step: Biome formats and applies a few bug-catching rules with safe fixes at pre-commit (and on
edit where a tool has a hook); it never blocks a gate. Tests: no coverage runs or thresholds; one exists for an
essential user flow, for code that moves money or can lose data, or for a bug that came back. A release never
holds an agent session open on external processing: pack scripts have a submit half and a blocking poll half, which
is the autopilot job's `verify.run` (standards `testing.md`, `deploy.md`). Enforcement is local and tool-neutral:
pre-push runs `gate fast`, `AGENTS.md` tells every agent to run `gate fast` before it finishes, the runner runs the
gate before a merge. Output: one line per step; on failure only that step's trimmed output (`data.steps[]`).

Hosts: capabilities come from `KIT_HOST_CAPS`, or are detected when it is unset (`signing` never). A step whose `host`
the machine lacks is skipped (`incomplete`, exit 5 with `--strict`), or runs through the optional `gates.remote` command.

## 8. Data ownership

Agents never write metrics. Errors, events, signals and issue state belong to watch; user reports (text, screenshots,
status) to `services/feedback`; cost and revenue to cashbook; run history to the autopilot ledger; the hub only reads
from these (`hub.md`). Telemetry from production only, cost from every environment (`environments.md`); UTC times.

## 9. Agent context budget

Root `AGENTS.md` at most 4 kB, a package's at most 2 kB; a shared rule is written once, in a managed block.
`kit/core/` and generated data are in `.rgignore`; each core module has a short `README.md` with its public API.
Hand-written source files stay under 500 lines. Kit scripts are quiet. Knowledge is pulled on demand.

## 10. Platform pack contract

`packs/<id>/pack.json` (schema `pack.schema.json`), shown with made-up values:

```json
{
  "id": "ios", "version": "0.1.0", "title": "iOS app",
  "packages": { "ios": { "default": "packages/ios", "role": "the app project and its scripts" } },
  "requires": { "modules": ["watch/swift", "gates", "config"] },
  "detect": { "files": ["packages/*/project.yml"], "contains": "platform: iOS" },
  "gates": {
    "fast": [{ "id": "unit", "run": "scripts/unit.sh {changed}", "cwd": "{ios}", "inputs": ["{ios}/**/*.swift"] }],
    "full": [{ "id": "unit", "run": "scripts/unit.sh", "cwd": "{ios}", "inputs": ["{ios}/**"], "host": "xcode" }],
    "deploy": [{ "id": "archive", "run": "scripts/archive.sh", "cwd": "{ios}", "host": ["xcode", "signing"] }],
    "extended": [{ "id": "matrix", "run": "scripts/matrix.sh", "cwd": "{ios}", "host": "simulator" }]
  },
  "wire": { "env": [{ "name": "WATCH_KEY", "kind": "var", "required": true, "package": "ios" }], "checks": [] },
  "human": [{ "id": "store-account", "title": "A store account that can publish", "url": "https://example.com" }],
  "autopilot": { "jobs": ["bugfix", "release"] }
}
```

- `packages.<key>.default` is where `packs/<id>/template/<key>/` is installed; every key is installed. `{key}`
  in a step resolves to the manifest path. The pack `AGENTS.md` is copied into a package whose template has none.
- `detect`: `kit adopt` takes the pack as present when a file matches `files` and, if given, holds `contains`.
- A step is `{ id, run, cwd?, inputs?, outputs?, host?, timeoutSec?, after?, fallback? }`. Pack step ids get
  `<pack>:`, so a step id must not start with the pack id. `inputs` are globs (`!` negates) for the cache key and
  affected-only selection; without them a step always runs, except in `deploy` for steps `full` passed on the same
  tree. `outputs`: paths a build step produces; a hit needs all present. `{changed}`: changed files.
- `host` is one capability or a list (the machine needs all): `simulator`, `xcode`, `signing`, `android-emulator`,
  `windows`, `linux`, `docker`, `wine` (x86_64 Linux that builds and runs Windows apps without Windows: Xvfb +
  `makemsix`; the windows pack fetches a pinned Wine), `flatpak` (Linux that builds Flatpaks: flatpak-builder with a
  working bubblewrap sandbox, or Docker), `chrome` (a full Chrome or Chromium that loads extensions, not the headless
  shell; `CHROME_PATH`). `gates.deploy` holds build and plan steps only: no tests, no device matrix. No lint steps.
- `human[]`: what only a person can do, as capability and outcome: no external command, click path or price (the
  reader checks the tool's current docs). `verify`, when present, is a script shipped in the repo that exits 0 once
  the item is done; give one wherever a check exists.
- `extends` (optional): a shared layer `packs/layers/<layer>/` (`layer.json` + `template/`), laid into the package
  after the pack's own template, so a file in both is the pack's. A string for a one-package pack, else
  `{ "<key>": "<layer>" }`. Layers today: `bun-service` (service, discord), `swift-app` (ios, mac), `kotlin-desktop` (windows, linux). A file shared by
  two packs moves into a layer; no byte-identical file twice under `packs/` (test). New layer only when a second
  pack needs the same files.
- `requires.packs` (optional): `<pack>` or `<pack>:<key>` that must be installed first (a thin client on the web
  pack's server: `web:server`). `kit add platform` refuses without it; doctor reports `pack-requires-missing`.
- `channels[]` (optional): where a release goes (store, marketplace, host): `{ id, adapter, artifact?, money?,
  requires?, credentials?, human?, checklist? }`. `adapter` names `packs/channels/<adapter>/adapter.json` `{ id,
  title, rollback, run }`; `rollback` is the class an agent plans with: `pointer` (move back, minutes), `republish`
  (old code, higher version), `rereview` (a new store review, days). `run` takes `<publish|status|rollback> --channel
  <id> --dir <product> [--json]`, prints the CLI output shape and exits 0 done, 3 a human must act, 4 waiting
  (review), 5 failed. `credentials[]` `{ env, kind, expiresDays? }` are publish keys, kept apart from `wire.env`
  (they never ship in the artifact); `expiresDays` feeds the credential-expiry warning. `requires`: store
  conditions such as `public-source`, `gh-provenance`. Adapter `manual` (stores with a UI-only publish): `publish`
  and `rollback` print `checklist` plus the named `human` items and exit 3; `status` runs those items' `verify`
  and exits 0 only when every item passes. An adapter is built only for a real pilot app.
- `kit doctor` validates each pack copy (`.kit/packs/<id>/pack.json`) against the schema (`pack-invalid`).
- Template tokens, replaced at install in file contents and in file and directory names: `__PRODUCT_ID__` (fleet
  id), `__PRODUCT_NAME__` (display name, may contain spaces), `__PLATFORM_NAME__` (name + ` platform` unless it ends so),
  `__PRODUCT_IDENT__` (id without hyphens), `__PRODUCT_MODULE__` (PascalCase identifier), `__SCOPE__` (workspace
  scope without `@`, equals the id), `__DOMAIN__`, `__BUNDLE_PREFIX__`, `__BUNDLE_ID__` (`--bundle-id`, else prefix.id), `__COMPANY__`. Values are XML-escaped in `.xml` and `.plist` files.
