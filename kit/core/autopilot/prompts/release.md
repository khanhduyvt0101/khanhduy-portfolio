# Job: prepare a release

Prepare the next release from what is merged on the base branch. After its gate the runner merges, runs the deploy gate
and the job's verify step; you prepare.

1. From the briefing: commits since the last release, and the issues they fix. Nothing to release: stop.
2. Bump the version where the product keeps it and write the changelog entry (user-facing, short).
3. Follow `.agents/skills/kit-release/SKILL.md`: run no tests and no device matrix, and never keep the session
   open for notarization, store processing or a long build (run only the half of the release script that returns
   at once, when the job or the package `AGENTS.md` asks for it; the blocking half is the job's verify step).
   Store, desktop and mobile apps: also `.agents/skills/kit-app-release/SKILL.md` (notes, build numbers, review).
   The runner owns the required gates. For mobile, reuse the exact candidate's qualified E2E evidence;
   do not schedule another device run or staging rehearsal (`kit/core/docs/standards/testing.md` rule 10).
4. Commit as `release: <version>`. Add a `Fixes: <ISSUE-ID>` trailer for every issue this release ships, so the
   runner marks them released.
