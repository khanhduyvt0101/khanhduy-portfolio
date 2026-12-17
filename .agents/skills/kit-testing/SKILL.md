---
name: kit-testing
description: Use when writing or running tests. What to test, gates.
---

# kit-testing

Use when you write, run, move or judge tests, or split a large suite between gates. The rules are not
repeated here: `kit/core/docs/standards/testing.md` (what may be tested, what is forbidden) and
`kit/core/docs/standards/gates.md` (the four gates, their budgets, where checks run). The safety net for the
small merge gate is the release: `.agents/skills/kit-release/SKILL.md`. Gate shape and speed (own `cwd` per
independent step, `after` only for real inputs, warm native builds, measure before a speed fix): `gates.md`
rules 11-13.

`kit gate` is an optional shortcut: it runs the package's own test and typecheck scripts, cached. Running
`bun test <file>` or a package script directly stays valid.

## Before writing a test

1. Read `Essential flows` in the package's `AGENTS.md` (a short list; `none yet` means no tests yet).
2. Decide with `testing.md` rule 2 which of its three reasons applies. Verify: you can name it. None applies:
   write no test.
3. A new flow is added to the `Essential flows` list in the same PR as its test.
4. Name the reason in the commit or PR body.

## Running tests while working

1. Find the related tests: the test file next to the changed source, or the one that names it
   (`rg -l '<changed-module>' <package>/test`), plus the flow test when the change touches a listed flow.
2. Run only those files: `bun test <file>`, or the package test script with the file when the package uses
   another runner. Verify: they pass.
3. Before you stop: `bun run gate:fast`. Verify: exit 0. It selects by changed files and is cached.
4. Before a merge: `bun run kit gate full --json`, once. Verify: exit 0 and an empty `data.needsHost`. A
   second run on an unchanged tree is a cache hit and proves nothing. Passes are recorded per machine and the
   kit itself (`kit/core/**`) is an input of every step, so a kit update re-runs them all. On a clean, pushed
   commit it also posts commit status `kit/gate-full` (`data.status`); before the push the verdict is recorded and
   `bun run kit forge pr merge <url> --head-sha <sha>` posts it before merging. Run it as `bun run gate:full`,
   not wrapped in a build-queue job: the gate offloads itself and publishes from this machine (a gate inside a
   build-queue job has no forge login and posts nothing).
5. Host capabilities are detected automatically; `KIT_HOST_CAPS` overrides the list. A step skipped for a
   missing one makes the run `passed, incomplete` (`data.incomplete`): not a pass (`kit-hosts`). Release
   scripts and the autopilot add `--strict` (with `--platform <pack>`), which fails it instead (`gates.md`
   rule 7). A posted `kit/gate-full` is never green for an incomplete or 0-step pass (docs-only says so).

List a gate's steps without running them: `bun run kit gate <name> --plan --json`. Steps come from the
installed packs and from `gates.fast`, `gates.full`, `gates.deploy`, `gates.extended` in `kit.config.ts`.
`extended` is run nightly by the autopilot, never by a hook, merge or release (`kit-autopilot-setup`).

Before saying done: run the changed flow for real (`testing.md` rule 10). For routine mobile work, put the
critical cases in one invocation on one representative configuration per affected platform. Use the full
gate's smoke as that invocation when it covers the flow; don't run another copy for release.

## Splitting an existing large suite (adoption)

Nothing is deleted. Tests move between gates.

1. Write the `Essential flows` list in each package `AGENTS.md`: the flows a user or the business cannot lose.
   Verify: `rg -n 'Essential flows' packages/*/AGENTS.md` lists every package.
2. Keep in `fast` and `full` only the tests `testing.md` rule 2 allows, plus one smoke per platform in `full`.
   In adopted mobile packs, inspect the smoke script as well as the gate plan: put the critical cases in one
   configuration, move other configurations to `extended`, and remove duplicate E2E calls in release wrappers.
3. Move everything else to `gates.extended` in `kit.config.ts`: broad, slow, edge-case, device-matrix and
   real-service suites. Give the suite its own script first if needed:
   ```ts
   gates: {
     extended: [
       { id: "server:all", run: "bun run test:all", cwd: "packages/server", inputs: ["packages/server/**"] },
     ],
   }
   ```
   Verify: `bun run kit gate extended --plan --json` lists the moved suites.
4. Remove from every script and config what `testing.md` rule 1 forbids. Verify: the check of that rule
   prints nothing.
5. Make the deploy script stop re-running the checks: `gates.deploy` holds build and release-check steps only.
   Verify: after a green `gate full`, `bun run kit gate deploy --json` reports the shared steps as `hit`.
6. Declare the nightly `extended` autopilot job (`kit-autopilot-setup`).
7. Verify: `time bun run kit gate fast` is within the budget in `gates.md`; `bun run kit gate full --plan
   --json` lists at most one smoke step per platform.

## Flaky tests

1. A failure you suspect is flaky: re-run that one test once, on the same host.
2. It passes: name the test as flaky in the PR or run report and continue.
3. It fails again, or flakes a second time: move it to `gates.extended` in its own commit and file a watch
   issue with the test name and both outputs. Verify: `bun run kit gate extended --plan --json` lists it. Add
   no retry loop.
4. Inside an autopilot run you do not write issue state: name the flaky test in your last message.

## Stop and ask

- A gate still fails after two fix rounds: report the step id, the first failing test and the trimmed output.
- Getting green would need a skipped, deleted or weakened test. A wrong test is fixed in its own commit with
  the reason.
- A step is skipped for a missing host capability (`data.needsHost`): run it on a machine that has it.
- The split would delete a suite instead of moving it.
- A test would need a real paid service, a secret or an account you do not have.

## Done when

- Every new test maps to one of the three reasons in `testing.md` rule 2.
- `bun run kit gate full --json` exits 0 with an empty `data.needsHost`.
- The checks of `testing.md` rules 1, 8 and 9 print nothing.
