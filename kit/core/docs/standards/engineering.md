# Standard: engineering

Applies to every repo of the fleet by its declared `kind` (`product`, `actor`, `tool`, `marketing`, `platform`,
`kit`, `edition`) and its packs' capabilities: smoke only for runnable targets, installer rules only for hosted
parts, product layout only for product repos. A buyer never needs the company's hosts, services or reviewers to pass
a rule here. This standard is the umbrella over `repo-layout.md`, `naming.md`, `testing.md`, `agents-context.md` and
`working-style.md` 21-25; those files keep their rule numbers (links stay valid) and this file wins where they
differ. It links, never restates, `gates.md`, `deploy.md`, `security.md`, `autopilot.md`, `reporting.md` and
`environments.md`.

**Ratchet** (used below): a change may not add a new failing `kit doctor` finding on the paths it touches (`kit
check` at pre-push, compared with the base). Old debt is listed as legacy and never blocks.

## 1 Repos and layout

1. One repo per fleet id; repo name = fleet id = workspace scope `@<id>/*` = the id in every company service. A new
   client of an existing backend (extension, node, connector, native app) is a package and pack in that product's
   repo, never a new repo. Check: `doctor:fleet-invalid`; review.
2. Every repo has `AGENTS.md`, `CLAUDE.md` (`@AGENTS.md`), `.rgignore` and `lefthook.yml`; kit consumers add
   `kit.config.ts`, `.kit/manifest.json`, `.kit/customizations.md`. Check: doctor `agents-missing`, `claude-md`,
   `manifest-invalid`.
3. New package directories use the role names `web api site ios android mac desktop ext editor bot actor mcp node
   zapier embed shared`; adopted repos keep their paths, recorded in the manifest. Naming: `naming.md`. Branches:
   `ap/<job>/<run_id>` (autopilot), `ag/<slug>` (interactive), by convention.
4. Company services live in kit `services/<id>/`; an internal tool is `tools/<id>/` in the platform repo unless it
   has its own state and release. Bulk data, fixtures and generated code live in `.rgignore`d directories.

## 2 Code style and languages

1. Every repo with TS, JS, JSON or CSS has a `biome.json` that only `extends` the kit base
   (`kit/core/config/biome.base.json`: format, lint rules, organize-imports off) and sets `files` (plus `vcs` at the
   root); a package config is `"root": false, "extends": "//"` with its `files`. No local rule changes, no disabled
   linter. Biome and TypeScript are one exact version each in the Bun catalog. Check: doctor `biome-local-rules`,
   `catalog-drift`.
2. Biome runs only at commit on staged files, never in a gate, gate script alias or push hook (`gates.md`).
3. TypeScript on Bun is the default for everything. Swift and Kotlin only for native app targets; Rust only for the
   generated desktop shell; no Go of our own. No new Python unless `kit.config.ts` declares `python` with a reason;
   existing Python is deleted when a kit function replaces it, else ported when its behaviour changes. Shell only for
   glue under 60 lines. Every script has an extension. CLIs follow `cli.md`.
4. Size: hand-written files under 500 lines (`doctor:file-too-long`); root `AGENTS.md` 4096 B, package 2048 B;
   kit and product skills: description at most 100 characters, `SKILL.md` body 120 lines, reference or script 300
   lines; README 80, `docs/lessons.md` 60, postmortem 40, runbook 60 lines; fixtures 200 kB per file, 5 MB per package.

## 3 Testing

1. `testing.md` stays: tests for essential flows, money and data-loss code, or a bug seen twice; never weaken a
   test; one rerun, then the flaky test moves to extended with an issue; no fixed waits; one database per worker.
2. No coverage in gates; coverage thresholds are removed on adoption. Check: doctor `coverage-thresholds`.
3. Every package `AGENTS.md` has an `Essential flows` section of at most 5 lines (`none yet` is valid). Check:
   doctor `essential-flows-missing` on changed packages.
4. Smoke = one invocation per runnable target that starts the built artifact and runs Essential flow #1 against
   local or recorded backends; at most one per platform in `full`. Check: doctor `smoke-missing`.
5. No pixel or visual snapshots in any gate; snapshots only for serialised contracts. One simulator and one
   emulator, no device farm. The Windows desktop channel stays disabled until a pilot app needs it and a $0 host
   proves build, smoke and update; `incomplete` never ships.
6. Compat cases for shipped clients: the client's tests write scrubbed cases to
   `compat/clients/<client>@<version>/*.json` before the client change merges; `gate full` replays them
   against the candidate and the previous server when either side changes. The previous server is the commit the
   live release record names (`previous` target), fetched when the checkout lacks it; when it cannot be had the step
   fails, never replays the current tree under that name. Check: doctor `compat-missing`.
7. Fixtures are recorded from a provider sandbox or preview, never production, scrubbed by the recorder, stored in
   `packages/<name>/test/fixtures/` (`.rgignore`d) as `<provider>.<case>.json`, with the re-record command in the
   package `AGENTS.md`. Never hand-edit a fixture to turn a test green.

## 4 Gates

1. Budgets (warm): `fast` 30 s (no build, native suite, browser or network); `full` 180 s web/service, 600 s native
   (no lint, coverage, matrix, visual tests or live third-party calls). Native builds and unit suites run in `full`.
2. Every gate run prints one line `wall <N>s, slowest <step> <N>s`; budgets are measured from the runner ledger,
   never from the gate cache. A target stays a target until measured (`gates.md` 13).

## 5 Merging and review

1. Every merge to `main` (auto, controller, interactive or human) needs a green `kit/gate-full` on the exact PR head;
   missing or unreadable proof holds; `gate: "none"` is invalid for a merging job; `--no-gate` only for a docs-only
   diff. One request = one PR; one release per product.
2. PR body keys: `What`, `Why`, `Tested`, `Risk`, `Rollback`, `Tests-reason`. Every `Fixes:` trailer survives into
   `main`, also through a squash; the branch is deleted at merge.
3. Trust first: `security.md` reader and contained rules apply to every file type, docs and tests included.
4. A diff touching `review.paths` (defaults: billing, pricing and entitlements; auth and session; secret handling;
   destructive migrations; backup and restore; kit runner, trust, gates and release) goes through the configured
   reviewer (`secondCheck` or a boxed reviewer); `hold` gets one fix round, then the PR stays open with a digest line.
   No reviewer configured: merge on the gate with the digest line `risky diff unreviewed`, unless the company config
   sets `review.required: true`, which holds the PR. A diff in the pricing subset (price, plan or catalog config) is
   tagged `needs: owner(money)` by the runner from the path, unless the edit provably changes no price
   (`security.md` rule 4).
5. Only `owner(money)` waits for the owner (a price or plan change, new paid spend, a budget raise). `custom` and
   `kit-update` jobs merge by 5.1-5.4.

## 6 Agent jobs

1. Every job has an elapsed-time limit the runner enforces for every driver; each driver declares which of turn and
   USD limits it supports; an unknown cost is recorded as `unknown`, never 0.
2. `dailyBudgetUsd` per product is the only money cap, checked at dispatch against the prior 24 h; the kit default is
   5 USD per product per day when a product sets none.
3. Escalation: 2 fix rounds, then the follow-up job, then `failing` on the board plus one digest line.
4. A job prompt (at most 6 kB) states Goal, Inputs, Scope, Done, Stop conditions and skills to read; no pipeline
   steps, gate or report instructions, restated rules, tool flags or poll loops.

## 7 Docs and skills

1. `docs/` is a closed list: `features.md`, `claims.md`, `support.md`, `lessons.md`, `architecture.md` (optional,
   at most 120 lines), `incidents/`, plus files a kit standard names (`data.md`, `market.md`, `plan.md`,
   `growth.md`, `growth-decisions.md`, `seo/`, `support-noise.md`, `capabilities.md`, `team-ids.md`,
   `signing-keys.md`). Procedures
   and runbooks are skills. Check: `kit doctor` finding `docs-extra` (pillar docs).
2. Kit and product skills follow https://agentskills.io/specification: `name` equals the directory
   (`[a-z0-9-]`, at most 64), description and body caps of 2.4, links resolve, `references/` one level deep. A skill
   names a rule by number and never restates it. Check: the skill validator in `kit check`.
3. Three homes: kit skills `kit-<topic>`, product skills `.agents/skills/<product>-<topic>/`, host skills for
   cross-product operator work. A name exists in one home.

## 8 Incidents and runbooks

1. A postmortem is written only for a material incident; format and triggers: skill `kit-host-ops`
   (`references/postmortem.md`). At most 3 actions, each a tracked issue.
2. A runbook is a reference of the product's `<product>-ops` skill; rollback and restore are required, other
   scenarios after they happened once; `Last drill` links the drill receipt. Format: `kit-host-ops`
   (`references/runbook.md`).

## 9 Scorecard

`kit doctor --score` prints one JSON line per repo: `{product, kitSha, summary: "x/8 pillars pass", pillars:
{<name>: {pass, new: {<code>: n}, legacy: {<code>: n}}}}`. Pillars: style, build, testing, docs, dev environment,
code quality, observability, security and governance. A pillar passes with zero failing findings. Display only: no
weights and no levels; the only teeth are the ratchet. A new repo starts at 0 failing findings (`kit-bootstrap`).
