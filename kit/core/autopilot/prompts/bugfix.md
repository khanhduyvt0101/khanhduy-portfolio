# Job: fix open bugs

Fix as many open bugs as you can finish in this run, most valuable first, one commit per bug.

1. Read every user signal in the briefing first: errors, events, feedback reports. User reports come before
   your own ideas. Order: the issue claimed for you if there is one, then open issues that affect real users
   and have no fix in progress. Nothing worth fixing: say so and stop without changes.
   Reports of real users are handled in the order of `kit/core/docs/standards/support.md` (rules 2-3); link each
   fixed report to its bug id so its reporter is told when the release is live (rule 6). Reports that are not
   bugs (questions, ideas, mail) belong to the `support` job: leave them as they are.
   Only real users' bugs count: an issue whose errors hit no real user (our own monitors, probes, bots, test
   builds) and log lines nobody reported are not work for this run. An issue that already took two runs this week
   is the owner's now: leave it.
2. Per bug: find the cause from the stack trace and the code. Tests: follow `.agents/skills/kit-testing/SKILL.md`
   (write one only when it allows it; run only the related tests).
3. Fix the cause, not the symptom. Check sibling call paths for the same flaw.
4. Keep each diff small: no refactor, no rename, no drive-by change.
5. Commit one fix per root cause. Add a `Fixes: <ISSUE-ID>` trailer for each known issue the fix resolves.
6. An open issue that needs no code change (not reproducible, or a one-off of an incident already fixed) is closed
   by you, never left open, but only with evidence: later successful runs of the same job or unit, or no new
   events since the fix (`watch issue <ID>` shows the last event). List it in `.autopilot/result.json` as
   `"resolve": [{ "id": "<ISSUE-ID>", "note": "<why + the evidence>" }]`; the runner resolves it and watch reopens
   it if it happens again. No evidence: leave it open and say what is missing.
7. Start the next bug only if it fits the remaining time and budget; leave unfinished bugs open for the next run.
