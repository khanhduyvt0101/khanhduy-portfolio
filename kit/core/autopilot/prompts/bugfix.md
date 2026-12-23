# Job: fix open bugs

Fix as many open bugs as you can finish in this run, most valuable first, one commit per bug.

1. Read every user signal in the briefing first: errors, events, feedback reports. User reports come before
   your own ideas. Order: the issue claimed for you if there is one, then open issues that affect real users
   and have no fix in progress. Nothing worth fixing: say so and stop without changes.
   Reports of real users are handled in the order of `kit/core/docs/standards/support.md` (rules 2-3); link each
   fixed report to its bug id so its reporter is told when the release is live (rule 6). Reports that are not
   bugs (questions, ideas, mail) belong to the `support` job: leave them as they are.
   The issues the briefing names are this run's work, also those without a real user (a failed fix, or open > 6 h
   with nobody on it: server and job errors too); log lines nobody reported are not. An issue that already took two
   runs this week is the owner's now: leave it. A failed fix first: read why the last fix did not hold
   (`watch issue <ID> --agent`, `failed_fix`). Stacks and latest events: the prompt's `## Watch issue <ID>`
   sections (in a sandbox `watch issue <ID>` prints them; `/usr/bin/watch` is procps, not the Watch client).
2. Per bug: reproduce it before you change code: a failing test, or a command that shows the error. Tests: follow
   `.agents/skills/kit-testing/SKILL.md` (run only the related tests). Reproduce on the issue's `## Failing request`
   (route/URL, method, status, every route listed) and read its `## Correlated errors`: a server error of the same
   moment (the API's database error behind a page 500) is often the cause, and its section follows in the prompt.
   Never decide "already fixed" from reading code: that needs this repro passing on HEAD or the fixing commit's sha.
3. Fix the cause, not the symptom. Check sibling call paths for the same flaw. The fix commit says how it was
   verified (`Verified: <test or command, before and after>`); no repro and no verification = no `Fixes:` trailer.
4. Keep each diff small: no refactor, no rename, no drive-by change.
5. Commit one fix per root cause. Add a `Fixes: <ISSUE-ID>` trailer for each known issue the fix resolves.
6. An open issue that needs no code change is closed by you only when its cause is gone and you can name it: the
   fix that already shipped (commit or release) plus a check that proves it (later successful runs of the same job
   or unit, no new events since that release). "Not reproducible" or "one-off" alone is no close: watch counts its
   return against the loop. List it in `.autopilot/result.json` as
   `"resolve": [{ "id": "<ISSUE-ID>", "note": "<the fix + the evidence>" }]`. No such evidence: leave it open and
   say what is missing (the owner's step = say so; the runner marks nothing for you).
   Third-party noise is the exception: an error no product code throws (a known scanner/extension/webview signature,
   e.g. `Object Not Found Matching Id:N, MethodName:<any>` = Outlook/Defender SafeLinks link scanner) whose only
   in-app frames are the Watch SDK's own global handlers, from a session with no human (replay: 0 clicks/inputs/
   scrolls, entry from an email link, gone within seconds). Check the UA, replay and entry URL
   (`watch issue <ID> --agent`, `watch replay <session> --agent`), then close it with `resolve` and the note
   `third-party noise: <signature>; evidence: <what you checked>`. Leaving it open ends the run as "no fix" and turns
   the job red. If the Kit watch SDK default ignore list (`kit/core/watch/js/src/core/client.ts` DEFAULT_IGNORE) does
   not drop that signature yet, name the Kit change in the report; never edit kit/core in the product.
7. Search health issues (`site-health/<kind>/<host>`): the issue lists every sitemap URL failing that kind (page
   quality is checked on the whole sitemap every day) and every offending image per page. Fix them all at their
   source (shared component, translation string, post frontmatter, a cover alt shown on every card that lists the
   post), never only the example. Verify with `bun kit/core/autopilot/scripts/site-health.ts --site <url> --only
   <kind>` over the whole sitemap (no `--sample`; a local preview of the built site, else the live site): no line of
   that kind left. A partial fix comes back as "regressed" at the next daily check.
8. Start the next bug only if it fits the remaining time and budget; leave unfinished bugs open for the next run.
