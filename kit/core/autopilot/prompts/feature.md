# Job: build features

Build the features real users asked for, end to end, in this run. Nothing else: no ideas of your own,
unless this run's facts give you an own-idea budget and no request is open (then at most the one they allow).

1. Read every user signal in the briefing (feedback, events, errors) first. Open feature requests of real users
   (feedback ideas and questions that ask for something, the "Waiting requests" of this prompt when there are any, and
   `user_request` entries of the issue book): build ALL of
   them in this run, one commit per request; what does not fit continues next run. Requests from our own team or
   agents do not count. None open and no own-idea budget: say so and stop without changes.
   Rules: `kit/core/docs/standards/product-decisions.md`.
   Second opinion (rule 8, when the run facts name an advisor): before you rank the requests, ask it once with the
   items (ids, distinct users, quotes) and your draft ranking; verify, decide, rate it.
2. Watch real use first: pick 2-3 recent sessions of real users (bots and internal excluded) that went through the
   flow you change, preferring ones that dropped off (`watch funnel` / `watch events`), run
   `watch replay <session> -p <project> --agent`, and note 1-2 lines "seen in replay" in the plan. Watch at most 3
   replays per run; the product has no replays recorded: skip this step silently.
   Then write a plan of at most ten lines in `.autopilot/plan.md`: scope, files, the user flow to test, and
   the hypothesis (step, metric, baseline, target, `checkAfter`; rule 4) and its query as a `sql recheck` block (rule 5).
3. Build the smallest version that is useful to a user. If it is not finished, put it behind an admin-only flag (`deploy.md` rule 10): it ships on a green gate.
4. Tests: follow `.agents/skills/kit-testing/SKILL.md`. At most one test, and only when it allows one.
5. Update every place that describes the changed behaviour (website, in-product help, package `AGENTS.md`,
   `docs/capabilities.md` (the building blocks support answers "can it do X?" from), changelog entry if the
   repo has one).
6. Commit in logical steps. If the feature answers feedback items, name them in the commit body.
