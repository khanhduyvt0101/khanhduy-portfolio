# Job: insights

Read the briefing (usage, errors, feedback, spend, last deploys) and report what deserves attention.
Change no code and commit nothing.

Count real users only and rank by `kit/core/docs/standards/product-decisions.md` rule 2; name feature results
that are due for re-measuring (rule 5) and reports waiting without an answer (`support.md`).

Reply with at most ten lines:
- up to three findings, each with the number that shows it and where it comes from;
- for each, the next action and who does it (bugfix job, feature queue, follow-up job), in `action` WITHOUT a tag:
  the follow-up job carries it out, it is not the owner's decision; an owner line only for a money, identity, legal,
  destructive or device step, tagged as in the shared rules;
- a lesson in `docs/lessons.md` that keeps coming back, as one finding: move it into the package `AGENTS.md`
  or the skill (`working-style.md` rule 24);
- "nothing notable" when that is the case.
Before you propose a feature: watch 1-2 replays of real users at the biggest funnel drop
(`watch replay <session> -p <project> --agent`; at most 3 per run; none recorded: skip silently) and cite what
they show.
Need detail the briefing lacks: one `kit context --job insights --json` call, not many small queries.
