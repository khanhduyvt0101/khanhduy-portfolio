# Standard: testing

Part of `engineering.md` (section 3); rule numbers here stay for links, and `engineering.md` wins where
the two differ.

Owner rule. Applies to every product repo and to agents writing or changing tests. Plain `bun test` (or the
package's own test command) is always valid; the gate only caches and orders the same commands. Why:
`docs/GOALS.md` in the kit. The full procedure is the skill `kit-testing` (`.agents/skills/kit-testing/SKILL.md`).

1. Speed and low token use beat exhaustive coverage. There MUST be no coverage thresholds and no coverage runs
   in any gate or template config. This is the only place the rule is stated.
   Why: owner rule. Coverage runs are slow and add nothing the essential-flow tests do not.
   Check: `rg -n 'coverage' kit.config.ts package.json packages/*/package.json` returns nothing.

2. An agent MUST write a test only for: an essential user flow listed under `Essential flows` in the package's
   `AGENTS.md`; code that moves money or can lose data (billing, auth, migrations); or a bug that came back a
   second time. Otherwise no new tests. Tests MUST NOT be written to satisfy a metric.
   Why: owner rule. Tests written for a metric slow every gate and every agent that reads them.
   Check: `rg -n 'Essential flows' packages/*/AGENTS.md` lists every package; a change that adds a test names which
   of the three reasons applies.

3. While working, an agent MUST run only the related tests (the test file next to the changed source, the
   package's flow test), not the whole suite. The whole suite runs once, in `gate:full`.
   Why: the full suite is slow; an agent that runs it after every edit spends its run waiting.
   Check: `bun test <file>` or the package test script with the file; `time bun run kit gate fast` under 30 s.

4. Merges and releases MUST happen only on a green `gate:full`. A result MUST NOT be compared against a
   known-failures baseline. The safety net for the small merge gate is the release (`deploy.md` rule 1).
   Why: a rule stated only in text, with nothing enforcing it, is not followed.
   Check: the pre-push hook runs `kit gate fast`; the autopilot runner runs `kit gate full` before merge (`gates.md`); doctor
   finding `git-hooks-missing`. On the git host: `kit gate full` posts commit status `kit/gate-full` for the commit it
   proved, the runner makes sure the exact PR head carries a green one before it merges, and branch protection may
   require it (`kit forge status get <sha> --context kit/gate-full`).

5. A test MUST NOT be skipped, deleted or weakened to get a green gate. A wrong test is fixed in its own commit
   with the reason. A broad or slow suite is moved to `gates.extended`, never deleted.
   Why: owner rule. A weakened test hides the bug it was written to catch.
   Check: `git diff <base> --stat -- '*test*' '*spec*'` in review; a removed or moved test has a stated reason
   in the change description.

6. A failure suspected flaky is re-run at most once, on the same host. If it fails or flakes again, the test
   MUST move to `gates.extended` and an issue MUST be filed. It MUST NOT stay in `fast` or `full` as an exception.
   Why: a flaky test fails and passes on the same commit; in the main gates it wastes runs and hides real failures.
   Check: review: the change or run report names the flaky test; `bun run kit gate extended --plan --json` lists it.

7. Every core module has exactly one contract test (`kit/core/<module>/contract.test.*`); it MUST keep passing,
   however the module was customized.
   Why: untested shared behaviour gets the same bug fixed separately, and differently, in every copy.
   Check: `bun test kit/core/<module>/contract.test.ts`; doctor finding `wire-check-missing`.

8. Tests MUST NOT share one mutable database or disable parallelism to stay green. Each test worker gets its
   own database.
   Why: a shared database forces serial tests and makes the suite several times slower.
   Check: `rg -n 'fileParallelism: *false'` returns nothing.

9. Tests MUST NOT use fixed sleeps. They wait on a condition with a timeout. Time a test reasons about (stall limits,
   backoff, deadlines) comes from a fake clock, not from how fast the host runs. A per-test timeout guards against a
   hang, not slowness: the kit's own suites run `bun test --timeout 60000`; speed is the gate's time budget, which does
   not count measured host stall.
   Why: a fixed sleep is too long when things are fast and too short when they are slow. 2026-12-17: 181 failures of
   147 tests (median 36 ms) hit the 5 s default on a loaded build host and passed unchanged later.
   Check: `rg -n 'sleep\(' -g '*test*' -g '*spec*'` returns nothing.

10. Before saying done or merging, the agent MUST run the changed user flow for real, end to end: the local
    stack, a test account where needed, and the real action (sign-in, post, purchase in the payment sandbox,
    bot command). For non-mobile client changes, try each affected screen size and every reachable target OS
    or device. For routine iOS/iPadOS and Android changes and releases:

    - When mobile E2E is needed, run **one test invocation per affected mobile platform**, on one
      representative device, Simulator or emulator in one configuration. Put the changed critical cases
      together in that invocation. A job or lease that runs several device, OS, theme or text-size variants
      is still a matrix. Keep broader checks in `gate:extended` or run a targeted extra check separately for
      a named device-specific risk; neither is a routine release step.
    - Count the required `gate:full` smoke when it covers those cases. Reuse successful evidence for the
      exact candidate tree across merge and release; don't rerun it for deploy or add a staging rehearsal.
      A rehearsal needs a named risk and an end time (`deploy.md` rule 2).
      This does not replace required gates, type/unit/offline/security checks, signing or provider verification,
      or post-publication proof (`deploy.md` rule 14).

    Why: owner rule, repeated often; changes passed their gates and failed the first real use.
    Check: the PR or report names the flow, the test account if used, and the targets tried. For mobile,
    record the candidate revision, device/configuration and successful gate or run receipt; report gaps.

Not built yet in the kit core: an automatic retry and a tracked flaky list. The ios and android packs retry
their unit suite and smoke at most once, in place, and record a pass on retry in `flaky-tests.txt`; a product
wrapper never retries more than once.
