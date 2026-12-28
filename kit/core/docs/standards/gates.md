# Standard: gates

Applies to every product repo. Contract: `docs/ARCHITECTURE.md` sections 6, 7 and 10. `kit gate` is an optional
shortcut: the package's own test and typecheck scripts and plain `bun test` always remain valid ways to check a
change. Why the tiers are this small: `docs/GOALS.md` in the kit.

## Enforcement is local

No hosted CI, no hosted check service and no hosted runner. Checks run on the owner's own machines, from code in
the repo. This is the only place the rule is stated.

| When | What runs | Defined in |
|---|---|---|
| `git commit` | Biome on the staged files (repos with a `biome.json(c)`): format plus a small group of bug-catching rules with safe auto-fix. Never part of a gate | lefthook pre-commit (`kit/core/config/lefthook.base.yml`) |
| `git push` | `kit gate fast` (instant when cached) | lefthook pre-push (same file) |
| The agent finishes a task | `bun run gate:fast` | the rule in `AGENTS.md`, which every agent tool reads |
| Autopilot merge | `kit gate full`, at most 2 fix rounds | the runner (`kit/core/autopilot`) |
| Every gate | No security.txt with a fixed `Expires`: no tracked `security.txt` file, no source that hard-codes its `Expires` date or ties it to a calendar year (step `security-txt`; app-security.md row 47) | `kit gate` (`host/cli/src/security-txt-lint.ts`) |
| Every gate | No SDK of the Kit taken from a tarball in the repo (`"@acme/watch": "file:…/acme-watch-0.2.0.tgz"`): no `kit update` reaches it. An exception is one line in `.kit/customizations.md` naming the tarball and that package.json (step `frozen-sdk`) | `kit gate` (`host/cli/src/frozen-sdk-lint.ts`) |
| Every gate but `fast` | `bun.lock` matches the package.json files (`bun install --frozen-lockfile --dry-run`; only bun's "lockfile had changes" fails it, step `lockfile`) | `kit gate` (`host/cli/src/lockfile.ts`) |
| `kit gate full` | Security check of what the change adds: gitleaks over the commits since the base; osv-scanner only when a lockfile changed, failing only on a new high/critical vulnerability with a same major.minor fix (rest: warning lines). Pinned scanners; missing scanner or network = warning. Cached per base and head (~1 s; ~2 s with a lockfile change) | `kit gate` (`host/gates/src/security/gate-check.ts`) |
| After `kit gate full` on a clean commit | commit status `kit/gate-full` (success/failure, duration, link) on the repo's git host; branch protection may require it | `kit gate` + `kit forge` (`host/cli/src/forge/gate-status.ts`) |

The git host only receives the verdict: `kit gate full` posts `kit/gate-full` for the exact commit it proved (clean
tree only; nothing when the commit is not pushed yet: the verdict is recorded and `kit forge pr merge` posts it for the
PR head before merging). No forge, no login or no remote = a warning, never a failed gate. `--no-status` /
`KIT_GATE_STATUS=0` skip it; `--status` posts for another gate (`kit/gate-<name>`). A repo that wants the forge to
refuse unproven merges requires the `kit/gate-full` status on its default branch. A buyer who still wants hosted CI
can copy the optional `host/forge-ci/gate.yml` from the kit repo (off by default, never shipped into a product).

Agent host: Hermes Agent, Claude Code or Codex, for interactive work and for the autopilot (drivers:
`host/autopilot/agent-hosts/`). Enforcement still uses only the tool-neutral paths above, so no rule depends on a host's hooks. The
product template also ships `.claude/settings.json` (an edit hook running `kit/core/cli/scripts/hook-format.ts`,
a stop hook running `hook-stop.ts`) as an optional convenience for users of that tool; nothing depends on it.

Check: `bun run kit doctor --json` has no `fast-gate-rule-missing`, `git-hooks-missing` or `git-hooks-not-installed` finding.

1. Every repo MUST expose four gates and no other merge or deploy check (`bun run kit gate <name>`). Steps
   come from the packs and from `gates.fast`, `gates.full`, `gates.deploy`, `gates.extended` in `kit.config.ts`.
   - `fast`: related tests and a cheap typecheck of what changed. Under 30 s. Never a native build or a native
     unit suite (Xcode, Gradle, Simulator, emulator): those run in `full`; the ios and android packs have no
     `fast` steps.
   - `full` (before merge): typecheck, unit tests, at most one smoke per platform.
   - `deploy`: reuses what `full` proved for the same tree (cache hit); build, upload, switch only. No tests.
   - `extended` (optional): broad, slow or edge-case suites. Large existing suites move here, none is deleted.
     A new end-to-end runner (the packs' `maestro` step) starts here and replaces the `full` smoke of its platform
     only after 3 green runs in a row on the build host, so `full` keeps one smoke per platform.
   Why: re-running the whole check at deploy and test matrices at merge cost far more than they catch; four
   fixed tiers replace per-repo check scripts and their variants.
   Check: `bun run kit gate full --plan --json` shows at most one smoke step per platform; `bun run kit gate
   deploy` after a green `gate:full` reports the shared steps as `hit`.

2. `gate:extended` MUST NOT be part of a hook, a merge or a release. The autopilot runs it nightly on an idle
   machine and files failures as watch issues (job kind `extended`).
   Why: owner rule. Slow suites at merge make agents wait on gates instead of working.
   Check: `rg -n 'gate.extended' lefthook.yml .claude/settings.json packages/*/scripts` returns nothing.

3. A merge or deploy MUST follow a green `gate:full` on that tree. `gate:fast` alone is not enough. A merge gate
   (`kit forge pr merge` on a head with no green `kit/gate-full`, the autopilot) runs `gate full --affected --base
   origin/<base>`: every step whose declared inputs the PR touches, so a server-only PR skips the native lanes.
   Why: changed-only test selection misses fixture and workspace-import inputs; a fresh clone has no passes, so a
   plain full gate there re-ran a 58 min simulator lane for a server-only PR.
   Check: `git push` runs the pre-push hook; `bun test kit/core/autopilot/contract.test.ts` covers the runner.

4. Every step MUST declare `inputs`, or it always runs. `kit.config.ts`, `.kit/packs/**`, the root lockfile and the
   `workspace:` packages its package depends on (transitively) are inputs of every step; of the kit itself a step's key holds only the files it reaches (`host/gates/src/kit-reach.ts`:
   imports, `@kit/*` packages, `kit/core/...` paths named by its files, command and package scripts, transitively;
   data next to a reached file; a whole module on a non-literal dynamic import) plus the pin (`.kit/manifest.json`)
   when it runs pinned code (a thin-vendoring stub, `kit-release`) or reads the manifest. A kit update re-runs only
   the steps that read a changed file; comments, Markdown and kit docs are no read. A step that reads Kit files in a
   way no file of it names (a path built from variables, an environment variable) MUST list them in `inputs`. A pure kit module test (`bun test kit/core/<file>`,
   kit inputs only, no package import) proven on byte-identical module files in another product counts as passed
   where the fleet sync sets `KIT_GATE_SHARED_PASSES`. A gate MUST NOT be re-run to "make sure": an unchanged
   tree is a cache hit (Git common directory `kit-gate/`, or `.kit/cache/gate` without Git). A gate offloaded to
   the build queue sends only the steps this machine has not proven, keeps the job's passes here (the deploy gate
   and a re-gate after a rebase reuse them) and runs its own build-queue steps beside the job. A recorded full pass
   proves fast only if full proved every matching fast step; full names the checks its plan does not cover.
   Why: an uncached step re-runs unchanged work on every call; a cached, affected-only gate is much faster.
   Check: a second `bun run kit gate full` on the same tree reports every step as `hit`.

5. Gate output MUST be one line per step and, on failure, only the failing step's trimmed output. Gates exit
   `0` on pass and `5` on failed checks; callers MUST NOT hide the exit code behind a pipe.
   Why: tool output kept in context is a large share of agent token cost; a pipe hides the gate's exit code.
   Check: `bun run kit gate full` exits 5 on a failing tree; `rg -n 'kit gate.*\|'` over prompts is empty.

6. An agent MUST stop after two fix rounds on the same gate and report the blocker.
   Why: agents that keep re-running a failing gate burn tokens without converging.
   Check: `bun test kit/core/autopilot/contract.test.ts` (the run ends `failed` / `gate_failed`).

7. A step that needs a special machine MUST declare the weakest `host` capability that works. A step skipped
   for a missing capability is not a pass: run it on a machine that has it. See `hosts.md`.
   Such a gate exits 0 on a dev machine but says `passed, incomplete (N steps need: ...)` (`data.incomplete`,
   `data.needs`). A release MUST call `bun run kit gate deploy --strict --platform <pack>`, which exits 5 instead
   when a skipped step belongs to that pack or to the product itself (no `--platform`: any skipped step); other
   packs' skipped steps stay `incomplete` and their `deploy`-gate steps are left out (their `full` steps run). Pack
   release scripts expect it and the autopilot runner calls it.
   A gate that posts its verdict (`kit/gate-full`) MUST cover the change: `passed, incomplete` and a pass with no
   step run or cached post `failure`, except a docs-only change (`DOCS_ONLY` in the CLI) posted as `docs-only`;
   steps needing a declared-only capability (`buildq`) run on the calling machine that declares it, not in its job.
   A run placed for a capability (`BUILDQ_CAPS`, the build-queue job's `--cap` list, or `KIT_GATE_REQUIRE_CAPS`)
   that skips a step needing it fails (exit 5, `data.required`): the placement and the machine disagree. Passes are local to the checkout and OS user, shared only by linked worktrees on that machine, so each host proves its own steps and the release host must have the capabilities of what it ships.
   Why: a check that declares signing is pinned to the few hosts that can sign; a skipped native step that
   reads as green hides unchecked code.
   Check: `bun run kit gate full --json` lists skipped capabilities in `data.needs`; with `--strict` it exits 5.
   Steps run in parallel over one `node_modules`: each step gets `KIT_GATE_STEP` (its id), and a tool that keeps an
   on-disk cache there keys it by that id (vitest `fsModuleCachePath: node_modules/.vitest-cache/<step>`, as the web
   pack's server template does). Why: two vitest steps sharing `.vitest-cache` failed one run with ENOENT on a file the
   other pruned.

8. Gates MUST NOT contain a lint step, a style check or a fixed sleep. Typecheck is the safety net in the
   gates; formatting and the bug-catching rules run at commit (and on edit, where a hook exists) and never block a
   gate. Native style linters are not part of the kit. What a test
   run may contain: `testing.md` rule 1.
   Why: owner rule: lint in the gates slowed every change.
   Check: `bun run kit gate full --plan --json` lists no lint or format step.

9. "Merge it" means see it through: open the PR, wait for its checks with one blocking command, merge on
   green, confirm the release or deploy that follows ran, then clean up (`working-style.md` rule 14).
10. One request is one PR, and changes ready for the same product at the same time ship as few PRs and one
    release: fold them into one PR instead of releasing each. Split only what cannot merge together (one migration
    per PR, a separate release train, a part still red) and say why in the PR. A change across repos is linked PRs
    released in dependency order (skill `kit-release`).
    Why (9-10): owner rules: merges were left waiting for a person; one request arrived as several PRs; one release
    per small change multiplied lock waits and observe windows.
    Check: review of the PR list per request.

11. Steps run as a dependency graph. Give independent steps their own `cwd` (one per workspace or platform folder;
    steps sharing a `cwd` run one at a time) and name in `after` only steps whose output the step reads: a step
    starts when its `after` steps are done, and `after` on a build-queue job step waits for the whole job.
    Build-queue steps run beside local steps.
    Why: root-folder steps and needless `after` made gates serial (one monorepo gate 635 -> 332 s once coverage and
    typecheck got their own folders).
    Check: `bun run kit gate full --plan --json`: independent steps have different `cwd` and no `after` between them.

12. A native or device job builds in a git-ignored folder of its synced checkout, not in the job's temp folder (the
    build queue runs one job per checkout, so the folder stays warm and unshared). A project whose Simulator jobs
    name their devices per `$BUILDQ_SIM_SLOT` passes `--sim-slot` so its jobs run side by side. One build-queue
    label per job kind (learned RAM and run time are per label).
    Why: a cold per-job build cost minutes per gate (216 s -> 14 s warm); one project's Simulator jobs queued 38-61
    min behind each other.
    Check: the product's gate-remote scripts use no `TMPDIR` build root.

13. A speed fix measures first (pass records `kit-gate/`, build-queue jobs, release logs), removes the measured cause
    with the smallest change (product config before kit code, no new setting, flag, retry or watchdog) and measures
    again on the same host. Safety and old clients stay as they are (`deploy.md` rule 19).
    Why: owner rule: simple and effective; knobs and watchdogs added upkeep without speed.
    Check: the PR states before and after seconds from the same host.

## Pack steps next to own steps

A pack update can add a step the product already runs under its own id: pack step ids carry the pack prefix
(`web:website:test`), the product's own do not (`website:test`), so both run and nothing reports the overlap. After a
`kit update` that adds pack steps, read `bun run kit gate full --plan --json` (and `deploy`): two steps with the same
`run` and `cwd` are one check run twice. Keep one: drop the own step from `gates.full`/`gates.fast` and give the pack
step the files it also reads with `gates.steps["web:website:test"].inputs` (without `run`, `inputs` is added to the
pack's list, never replaces it: shared code the bundle imports, e.g. a content package); or keep the product's lane
under the pack id with `gates.steps["web:website:test"].run` (+ `cwd`, `inputs`: replaced together); or drop the pack
step with `gates.disable`. Check: the plan lists each check once, and a second gate on the same tree is all `hit`.
The packs' default steps stay as they are.

## Security check

The gate never fails on an old finding: it looks only at the commits and lockfile changes of this branch. The daily
`security` job (`host/autopilot/prompts/security.md`) scans everything, sends findings to the owner's digest, and
applies through this gate same major.minor fixes of vulnerable dependencies and, for High/Critical ones, a fix in a
later minor of the same major (never `0.x`, held 72 h after first seen, one package per run in every lockfile it sits in, with only
what its new version itself requires, 2 tries per fixed version, no
code change; majors stay a digest line and become an SLA item on the Hub, `stalls.md` rule 9). Host drift of the confirmed sshd/firewall/upgrades files is put back by the
`host-security` module's hourly `heal` (listed once as "auto-fixed"); an unknown open port or a certificate within a
week of expiry is urgent (never closed or renewed automatically). Container images and host packages
are scanned once per host by the `host-security` module's daily timer (grype + syft, pinned, unprivileged, no
network); its result reaches that digest through the host owner's `--check` items. A false positive goes in the
scanners' own allowlists at the repo root: `.gitleaksignore` (fingerprint from the gate line) or `.gitleaks.toml`,
and `osv-scanner.toml` `[[IgnoredVulns]]` with `reason` and `ignoreUntil`. Install the pinned scanners with
`bun kit/core/gates/src/security/tools.ts install` (versions and sha256 in `tools.json`; raise a pin only to a
release at least 14 days old). osv-scanner sends package names and versions to the public OSV API. `KIT_GATE_SECURITY=0`
turns the check off for one run.

Where the scanners are found (`host/gates/src/security/tools.ts`): a tool is the file `<name>-<version>` of its pin
(`gitleaks-<v>`, `osv-scanner-<v>`, `age-<v>`), looked up in `$KIT_SECURITY_BIN` alone when it is set, else
`/usr/local/lib/kit-security/bin` (the `host-security` module installs there as root), then
`~/.cache/kit/security-tools`. Copies on `PATH` (a package manager's gitleaks, even of the same version) are never
used: only the pinned file, checksum-checked at install, runs. `bun kit/core/gates/src/security/tools.ts install`
writes into the first writable one of those dirs (`--dir <dir>` to choose), `... tools.ts check` exits 1 while one is
missing. Which paths need them: the pre-commit hook (gitleaks; missing = one warning line, the commit goes on);
`kit gate full` on the machine that calls it (a gate offloaded to the build queue runs the security check on the
calling machine, not in the job; missing = a `... is not installed` warning line in a green gate, so read the gate
output or run `tools.ts check` on every machine that gates); the autopilot runner's scan of an untrusted change (strict:
a missing scanner, a scanner error or a timeout holds the change; a boxed gate leaves it to the runner); the daily
`security` job (a missing scanner is a line of the owner's digest). Gate defaults stay as they are.
