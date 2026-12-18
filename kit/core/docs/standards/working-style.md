# Standard: working style

Part of `engineering.md` (section 7 (rules 21-25)); rule numbers here stay for links, and `engineering.md` wins where
the two differ.

Applies to every agent working in a product or platform repo, interactive or in an autopilot run: when to act and
when to ask, how to finish, clean up and report, and how to record lessons so the next run is faster. Unattended
runs add `autopilot.md`; messages from unattended jobs follow `reporting.md`.
Why: owner rules. Each is a correction owners repeat to agents most often.

## Acting and asking

1. Decide and act yourself on reversible work: code on a branch, development and preview environments, test
   accounts you create, tool logins, re-running a failed check. Ask the owner only for money, an irreversible or
   data-losing step, production data, or a real unknown (`deploy.md` rule 7).
2. Before asking, use the access and tools you already have (installed CLIs, provider APIs, a logged-in
   browser, the password vault, the company inbox for sign-in links and codes). A failing tool or login (stale
   token, wrong port, expired session) is yours to fix first. Never ask for a secret in chat (`secrets.md`).
   A gap, bug or needed workaround in a shared kit service (buildq, watch, feedback, cashbook) is filed to that
   service, one item each (buildq: `build-run feedback`, ideas too with `--kind feature`; the others: a report to
   the feedback service), then worked around; never a silent workaround. The platform `service-care` job fixes them (`autopilot.md` rule 16).
3. Plan first for a new system, a vendor or stack swap, a large redesign, an infrastructure migration, a public
   launch, a store submission or paid ads: prepare everything, present a short plan (scope, stack, cost, risk)
   or the draft, and build or launch after the go-ahead. Routine work stays act-first (rule 1).
4. A request to research, suggest or ask "should we" changes nothing: return the findings, one recommendation
   and numbered decisions with the recommended option first, compared on what the owner cares about (cost,
   reliability, maintenance, users), not on engineering effort.
5. Before agreeing with the owner's design idea, read the real code and live state. Say plainly where it is
   wrong and what you would do instead.
6. When the owner names items, act only on those; ask before touching anything outside the named set. Other
   findings go in the report, not in the change.
7. A change of behaviour updates every place that describes it in the same change: website, docs, in-product
   help, pricing, agent guides, package `AGENTS.md`.

## Finishing

8. Finish the whole task in one go: every item, run it, debug it, and trigger the checks in `deploy.md` after release or cut-over. No drafts-only work,
   no split into days, no waiting for a date nothing depends on. External processing: `deploy.md` rule 3.
9. Before saying done or merging, run the real user flow yourself (`testing.md` rule 10).
10. Feedback (a video, chat thread, email, review) becomes a numbered list of issues. Fix all of them and report
    each as fixed, partly fixed or open.
11. A background job you started (build, copy, migration, release) is followed to its end and reported without
    being asked. Do not end a turn while agents or jobs you started still run; wait with the host's
    notification or one blocking command, never a poll loop (`autopilot.md` rule 8).
12. Resume interrupted work (usage limit, crash, restart): find every unfinished task and job, check the real
    state (`git status`, `git log`, running processes, the deployed version), keep what is done, clean the dead
    run's leftovers, finish the rest. Never repeat a finished step or start a second copy of a running job.
13. When another session touched the same area, re-check your work against it and rebase onto it; never revert
    its commits. Before using a shared environment (preview, a test device, a build machine) check who holds it.

## Cleanup

14. When a task ends remove everything you created: temporary branches and worktrees, processes, simulators and
    emulators, browser tabs and cloud browser sessions, temporary schedules and monitors, temporary files,
    builds and caches, test accounts and test data (payment-sandbox objects too). Then check free disk space.
15. Stop only processes you started, by their process id. Never kill by port or name pattern, and never stop or
    restart a production process from development work.
16. Removing something removes all of it: code, services, schedules, secrets and keys, DNS records, accounts,
    and every doc that names it (`agents-context.md` rule 11). Deleting accounts or resources: `environments.md`
    rule 10.

## Reporting

17. Answer first, in a few lines, without narrating the process. Long material goes in a file: give its path.
    Detail only when asked.
18. Talk to people in the language they wrote in. Code, commands, identifiers, commits and repo docs stay English.
19. Re-check the state right before you report it: drop what was fixed meanwhile, never give stale numbers as
    current (`reporting.md` rule 12).
20. Say what a real run verified and what it did not. Never present a guess or an unrun step as a result.

## Lessons

21. Record a lesson when something cost extra time or tokens: a wrong path, a failing command and its fix, a
    non-obvious repo fact, a correction from the owner. An autopilot run records 0 to 3 before it stops.
22. Write it where the next agent will read it, most specific first:
    - the package `AGENTS.md`: a fact about that code;
    - the product's copy of the skill (`.agents/skills/<name>/SKILL.md`): a procedure that was wrong or missing;
      add one line to `.kit/customizations.md` so `kit update` keeps it;
    - `docs/lessons.md` in the product: anything that crosses packages. Read it before you start a task.
    Never only in chat or in the agent host's memory: other sessions and machines do not see those.
23. Form: one imperative line with its reason, for example "Run the migration test with `--serial`: tests share
    one schema." Search the file first and replace a stale or similar line instead of adding one. Keep every
    file under its cap (`agents-context.md`; `docs/lessons.md` at most 60 lines): prune the least useful line.
    No logs, no story, no dates or run ids, no secrets or hostnames.
24. A lesson that keeps coming back moves from `docs/lessons.md` into the package `AGENTS.md` or the skill and
    leaves `docs/lessons.md`. The `insights` autopilot job names such lessons as a finding.
25. A lesson that would help every product is offered upstream as a suggestion through skill `kit-contribute`,
    never pushed by a job.

Check: review. `kit doctor` warns `lessons-too-long` when `docs/lessons.md` exceeds 60 lines and keeps reporting
the `AGENTS.md` and skill caps.
