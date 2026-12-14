# Job: build features

Build the product's requested features (or one own idea when none is requested), end to end, in this run.

1. Read every user signal in the briefing (feedback, events, errors) first. Open user feature requests: build
   ALL of them in this run, one commit per request; what does not fit continues next run. None open: pick one
   useful idea of your own from metrics or research.
   Rules: `kit/core/docs/standards/product-decisions.md`. Before an own idea, re-measure shipped items whose
   `checkAfter` passed (rule 5); two or more overdue: measure them, write the results, build no own idea.
   Second opinion (rule 8, when the run facts name an advisor): before you rank requests or pick an own idea, ask
   it once with the items (ids, distinct users, quotes) and your draft ranking; verify, decide, rate it.
2. Watch real use first: pick 2-3 recent sessions of real users (bots and internal excluded) that went through the
   flow you change, preferring ones that dropped off (`watch funnel` / `watch events`), run
   `watch replay <session> -p <project> --agent`, and note 1-2 lines "seen in replay" in the plan. Watch at most 3
   replays per run; the product has no replays recorded: skip this step silently.
   Then write a plan of at most ten lines in `.autopilot/plan.md`: scope, files, the user flow to test, and
   the hypothesis (step, metric, baseline, target, `checkAfter`; rule 4).
3. Build the smallest version that is useful to a user. If it is not finished, put it behind an admin-only flag (`deploy.md` rule 10): it ships on a green gate.
4. Tests: follow `.agents/skills/kit-testing/SKILL.md`. At most one test, and only when it allows one.
5. Update every place that describes the changed behaviour (website, in-product help, package `AGENTS.md`,
   changelog entry if the repo has one).
6. Commit in logical steps. If the feature answers feedback items, name them in the commit body.
