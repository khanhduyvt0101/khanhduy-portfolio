# Adopting the kit in existing repos

How to bring an existing product repo, and then a whole fleet, under the kit. This page is the overview for
people; the procedure an agent follows is the skill `kit-adopt` (`skills/kit-adopt/SKILL.md`). Why the kit
exists and which measured problems it removes: `GOALS.md`.

Three things hold during and after adoption:

- **The repo keeps its stack.** Adoption never asks a product to change its framework, host, auth, payments,
  email or git host. Each difference from the default stack is one line in `.kit/customizations.md` (skill
  `kit-stack`, `STACK.md`). Packs are tested only on the default stack, so a repo on another stack takes the
  core modules, gates, skills and standards, and treats pack change notes as advice.
- **The repo keeps its layout.** `kit adopt` writes `.kit/*` only. Directories are not renamed: the manifest
  records the real paths.
- **Kit commands stay optional.** The repo's own test, typecheck and git commands remain valid. Checks are
  enforced locally (`standards/gates.md`). Which machine runs what is decided with the owner (skill
  `kit-hosts`, `RESOURCES.md`).

External tools (the hosting provider, the git host, the scheduler of a machine) change over time. Before using
one, check its current official docs or `--help`; this page names outcomes, not their commands.

## 1. Before the first product

Do these once for the fleet. They do not need the kit.

- **Source in git.** Every script, schedule entry, prompt and collector that runs on a machine exists in a git
  repo. Done when: no `.bak` copies in script directories; leftover worktrees removed; every checkout is clean
  and on its default branch (`standards/repo-layout.md` rules 8-10).
- **One catalogue.** Create the platform repo (`kit init platform`) and list every product in `fleet.json` with one id.
  Done when: each id is the same string in every system that knows the product (`standards/naming.md` rule 1).
- **One writer per kind of data.** Remove from prompts every instruction to write metrics, costs or issue
  state; close run records that are stuck. Done when: the run count of the runner and of the cost owner agree
  for one week (`standards/data-ownership.md`).
- **Pick the order.** Start with the simplest web product; it also proves the kit. Go on only when it is done.
  Products that need a pack that does not exist yet go last.

## 2. Steps for each product

One step is one change on a branch. No adoption change carries a database migration. Each step can be reverted
on its own.

| # | Step | Done when |
|---|---|---|
| 1 | **Manifest and modules.** `kit adopt` from a kit checkout (`--dry-run` first), then `kit add modules` (new files only); add the product to `fleet.json` | `.kit/manifest.json` exists and `product.id` equals the fleet id; `bun run kit doctor --json` runs |
| 2 | **Map packages.** `bun run kit adopt platform <id>` per platform; record every deviation, including each swapped stack layer, in `.kit/customizations.md` | every path under `platforms.*.paths` exists; `bun run kit map` writes `.kit/map.md` |
| 3 | **Replace copied SDKs.** Delete vendored copies of the watch SDKs and the cashbook client (old spend / spend-guard copies; `SPEND_*` names are still read); import from `kit/core/`. A product's own feedback store or kit moves: reports to `services/feedback` through `core/feedback`, signals (thumbs, cancel reasons, corrections) to watch events | no copy outside `kit/core/`; every `kit/core/*/contract.test.*` passes; a preview deploy delivers one event |
| 4 | **Replace wrappers.** One kit entry per runtime instead of the product's own init wrappers; keep product-specific behaviour as a recorded customization | one init call site per runtime; events and the cron check-in arrive after deploy; no new error for 48 h |
| 5 | **Gates and tests** (skill `kit-testing`). Four gates in `kit.config.ts`; the old check entry point calls `bun run kit gate full`; lint steps and coverage settings leave the gates; essential flows listed in each package `AGENTS.md`; broad or slow suites move to `gates.extended`, none is deleted | `bun run kit gate fast` under 30 s; a second `bun run kit gate full` on the same tree is all cache hits; `bun run kit gate deploy` re-runs none of them; a broken test exits 5 |
| 6 | **Agent docs.** Root `AGENTS.md` at most 4 kB, package docs at most 2 kB, the managed rules block, `.rgignore`, bulk data in ignored directories | doctor has no `agents-too-large`, `package-agents-too-large`, `claude-md` or `rgignore-missing` finding |
| 7 | **Local enforcement.** `lefthook.yml` extends `kit/core/config/lefthook.base.yml`; `AGENTS.md` tells the agent to run `gate:fast` before it finishes; format and bug-catching rules run at commit | doctor has no `fast-gate-rule-missing`, `git-hooks-missing` or `git-hooks-not-installed` finding (`bun install` installs the hooks); a push with a failing test is refused |
| 8 | **Autopilot on the kit runner, one week in parallel** (skill `kit-autopilot-setup`). Jobs in `kit.config.ts`, prompts in the repo, one job at a time, `bugfix` first. A job is never enabled in the old and the new runner at once | after 7 days: one ledger row per run, none stuck; run count and cost agree with the cost owner within 1%; only the runner changes issue state; failure rate not above the old baseline |
| 9 | **Switch off the old runner.** Disable its schedule entries; remove them, the scripts, prompts outside git and local ledgers one week later | the scheduler holds only the entries the runner prints |

Rollback for steps 1-7: revert the change (they add or edit files only; for 3 and 4 also roll the deploy back).
Step 8: disable the new job and re-enable the old one. Step 9: during the week, re-enable the old entries.

## 3. What to check per product before starting

- Repo name against product id: the fleet id wins; renaming the repo is optional and separate.
- Checkout state: detached, stale or dirty main checkouts are cleaned first.
- Default branch is `main` (`standards/naming.md` rule 5).
- Stack layers that differ from `STACK.md`: write them down in step 2, do not migrate them.
- The size of the agent docs and of the largest source files: step 6 is the long one when they are big.
- Whether its gates need a machine capability (`xcode`, `simulator`, `signing`, ...) and which machine has it.
- Bundle and application ids keep their current values, recorded as a customization.

## 4. What changes on a machine

Removed after step 9: per-product runner scripts and their schedule entries, prompt directories outside git,
stub directories that only hold an agent doc, local bug or run ledgers and the scripts that ship them.

Added: the schedule entries the runner prints, held by the agent host's scheduler; one agent-host profile for
unattended runs; the runner's state
directory, one per machine; a root-only env file per product (`standards/secrets.md`).

Stays: one clean checkout per product on `main`; whatever build queue, proxy, tunnels and secrets tool the
company already runs; watch, cashbook and the hub where they are, with their config moved into platform `infra/`.

## 5. Fleet exit checklist

- [ ] `bun run kit fleet status --json`: every product listed, on the same kit version, no unknown id.
- [ ] `bun run kit doctor --json` exits 0 in every product.
- [ ] Every machine that runs gates or autopilot has `KIT_HOST_CAPS` set as agreed with the owner.
- [ ] Only the schedule entries the runner prints are enabled, and they cover the jobs in `fleet.json`.
- [ ] No run record is stuck; run count and cost agree between the ledger, the cost owner and the hub within 1%.
- [ ] No prompt outside git, no local bug ledger, no `.bak` script, no SDK copy outside `kit/core/`.
- [ ] Every swapped stack layer has its line in `.kit/customizations.md`.
- [ ] One kit release rolled out with `bun run kit fleet update` leaves a green `gate:full` in every product.
- [ ] Re-measured for one week and compared with the numbers in `GOALS.md`: start context, gate times, queue
      time, turns spent waiting.

## Rebuild a shipped iOS app from the template

Use this only if you have chosen to replace the scaffold; otherwise adopt in place. Keep the shipped commit and a
Release archive as your baseline. Do not mix the rebuild with a change of billing provider or a data migration.

1. On a branch of the existing repo, replace the scaffold with a fresh iOS product generated with
   `kit init product --id <id> --dir <scratch-dir> --platforms ios --bundle-id <shipped-bundle-id>`.
   Copy the scaffold, not its Git history. Restore the shipped minimum iOS version with
   `scripts/min-ios.sh <version>` in the generated iOS package if it differs from the default.
   The script keeps one floor for the app and its package; a package floor kept lower on purpose is the
   product's own check (iOS pack README, next to the minimum iOS).
2. Port the app code, data models and resources unchanged first. Carry over the signing team, capabilities and
   Release identities of the app and each embedded target. Keep the app's existing storage locations, product IDs
   and purchase/restore behaviour; record deviations from the template in `.kit/customizations.md`.
3. Before uploading, compare the shipped and candidate Release archives: bundle IDs, effective signed entitlements,
   minimum OS versions, and the bundle layout and resources for the app and every embedded target. Explain each
   difference before proceeding. Check the actual signed artefacts, not just the settings in `project.yml`. Print
   the values of keys the build injects into Info.plist (ingest keys, SDK keys) only masked: set or empty plus a short
   hash, so the comparison can sit in release logs that are kept and shared.
4. Prove an in-place upgrade without uninstalling. On a simulator, use builds from the shipped and candidate
   sources with the same Release bundle identity (not the Debug `.dev` identity): create representative data and
   preferences in the old build, install the candidate over it and verify that the app can read them. A store IPA
   cannot run on the simulator; use a device with the shipped app and a distribution-signed candidate when checking
   actual signing-dependent behaviour such as shared keychain access. Stop if anything is lost or inaccessible.

### App-owned extensions and companions

Add share extensions, widgets or a watchOS companion as separate targets in `project.yml`, not in the generated
project. Use the current XcodeGen target types, build dependencies and embedding settings for each target's
platform. Preserve each Release bundle ID and target relationship, including the companion's link to its iOS app.

Point each participating target's `CODE_SIGN_ENTITLEMENTS` at its own entitlements file. Match
`com.apple.security.application-groups` and `keychain-access-groups` values across the targets that actually share
data. Enable the corresponding capabilities on the App IDs and preserve the shipped group identifiers and team
prefixes. Verify the entitlements on the signed bundles; a valid provisioning profile alone does not prove that
group access survived an upgrade. Run the iOS package's `scripts/release.sh --verify-signing <version> <build>`
before upload to check distribution profiles on embedded apps and extensions without changing the gates.
