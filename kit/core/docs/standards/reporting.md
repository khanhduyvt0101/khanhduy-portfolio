# Standard: reporting

Owner rule. Applies to every message an unattended job or service sends to a human: autopilot runs, digests,
monitor and budget alerts. Code: `kit/core/autopilot/src/report.ts`. Procedure: skill `kit-reporting`.

1. Every message MUST go through one seam, `report(message)` in the runner, and leave through its sinks: `file`
   (always on, written first), `webhook` (JSON POST), `command` (the message on stdin of any command, for example
   the agent host's own send command), `mail` (one mail per message through an HTTP mail hook; off unless listed). The channel is optional and replaceable; nothing else may send.
   Why: notify calls scattered over many files and wrappers change format often and grow without limit.
   Check: `rg -n -i 'notify|telegram|webhook|chat' autopilot/prompts kit/core/autopilot/prompts` is empty.

2. Every message MUST start with the project: `[<product id>] <job> · <severity>: <what happened>`. The product id
   is the fleet id, added by the runner, never by the agent. A digest uses the job `daily`; the fleet digest uses
   `[fleet]`. Urgent issue messages (rule 6) use `[<product>] urgent · <issue title>: <what happened>`.
   Why: agent-written messages often omit the project, and free-form source names cannot be grouped.
   Check: the contract test (`every message starts with the project`).

3. Severity is one of three fixed words: `ok`, `needs you`, `failed`. No emoji decides urgency.
   Why: without fixed words, failures wait for a digest and low-value items interrupt at once.
   Check: `classify()` in `report.ts` is the only place a severity is chosen.

4. Length: line 1 says what happened. At most 5 more short lines: `changed:` (one or two sentences), `do:` (what
   the human must do, only if something), `why:` (one line, failures only), `details:` (one link or path). Never
   logs, file lists, tables or the story of the run. Hard cap in code: 6 lines and `report.maxChars` (600); the
   rest is in the run's detail file `<state>/runs/<product>/<run_id>.md`.
   Why: long messages go unread and get split by the channel; details belong in a file.
   Check: the contract test (5,000-character input stays under the cap).

5. Routine success MUST send nothing: no change (even if the agent filled in `action`), a merged fix, or a
   published article. Non-urgent bug-fix runs do not message at once, and non-urgent failures of any job kind
   are counted in the digest as `failed: <job> <outcome> ×N`.
   Why: routine messages bury the few that need a human; a scheduled job will retry the rest.
   Check: the contract test (`idle insights stay quiet`); `autopilot status` after a green run.

6. Outside issue reporting, a message is sent at once for a shipped release, an explicit action from a
   successful non-routine run other than bug-fix, or a deduplicated spend-cap notice. Only URGENT issues message
   at once: at most two messages per incident, both composed by the runner. (1) When it is detected: the run
   that claimed it sends `agent fixing (run <id>)`; the trigger guard sends `no agent started: <why>` when it
   holds it for pause, quota or a cap. (2) The outcome, sent by the run that sent (1): `fixed in <sha>, deployed`,
   `no fix made: <agent summary>`, `stopped: <why>` (quota, kill switch), else `not fixed: needs you (<one
   line>)`. An incident is open while any urgent message of the product is younger than `trigger.cooldownMin`:
   further issues of it (cooldown, duplicate, running, pending, a second claim) send nothing and their runs go to
   the digest, except a run that ends on an owner money ask: its outcome is always sent. Everything else waits for
   the digest.
   Why: owner rule against spam; one incident with several issues used to send one message per issue and run.
   Check: `classify()`, `reportUrgent()`; the contract test (`2 messages per incident`).

7. An immediate `needs you` notice MUST be sent at most once per window (`report.dedupeWindowH`, 24 h).
   The key is product + job + outcome, never the text; an owner money ask adds a digest of its whole ask, so two
   different asks are two notices and the same ask repeated is one. Repeats raise a counter that the digest shows
   (`×N`). An urgent `no agent started` is also deduplicated within this window by product + reason + issue title
   (two issues held by quota are two incidents).
   Why: alerts repeat within hours, and comparing texts misses repeats that differ by an id or a time.
   Check: the contract test (`a spend cap ... the owner hears it once`, `2 messages per incident`).

8. One digest per product per day (`autopilot report digest`, time `report.digestAt`): pull requests to review,
   what shipped, repeated failures, runs over budget, `growth-decision:` notes of run summaries (growth changes a
   job made and logged, e.g. posting less on a channel: information, never a question, `growth.md` rules 5 and 24),
   one path to the list of runs. Same cap as rule 4. A day
   with none of these sends no digest. It never repeats a message that was already sent. Optional fleet digest
   (`--fleet`): one line per product that had something, the quiet products on one line. On Mondays it starts with
   the speed line, which `report speed` also sends on its own at most once in 6 days: lead time p50 (run start to
   merged/released), held % and gate p50 of the last 7 days against the week before, `slower` when lead or gate
   grew by a fifth or held % by 5 points. A safety or quality change that costs speed says why (`speed:`).
   Release streak: when 2 or more of the product's last 3 release attempts (30 days) failed, settled or not, the
   digest's second line says so (`releases failing: 2 of the last 3 (<job> <outcome> <MM-DD>; ...)`); a failure of
   the streak that is new since the last digest alone makes a digest worth sending. The line goes away after clean
   releases push the failures out of the last 3.
   Why: a re-run that ships settles each failure, so a release path that breaks every other release stayed invisible.
   Why: a combined report grows long, repeats alerts already sent and goes stale before it is read.
   Check: `autopilot report digest --json` twice in a row: the second answers `sent: false`.

9. Quiet hours (`report.quietHours`, `report.timezone`): nothing is sent in the range; held messages go out with
   the first run or digest after it. Schedule the digest right after the range ends.
   Why: night alerts wake people, and bursts minutes apart are one event.
   Check: `autopilot status --json` shows `heldReports`.

10. The runner composes the message from run data, at no token cost. The agent contributes only
    `.autopilot/result.json`: `{"summary": "<= 2 sentences", "action": "<what is left, or empty>"}`, plus
    `needs` for an owner step; stored whole (ledger, run file, hub event); only the chat line is cut to 240 and 200
    characters. `needs you` is ONLY an extra-spend step, tagged `needs: owner(money)` (owner 2026-12-15; other tags parse but are handed off like untagged asks) (in
    `action` or as `needs`): money, identity (captcha, SMS/2FA, passkey, a fresh login only a person passes; not
    a form a signed-in team session can submit), legal,
    irreversible destructive data operations. Any other ask (an operator step, a proposal for another job) is never
    `needs you`: with self-handling on (`autopilot.followup`, `autopilot.md` rule 17) the follow-up job does it; with
    it off the job's next run gets it in its prompt (`handoff` `next_run`). An owner-tagged ask is always sent (at
    once, or held by the quiet hours), never only shown. No model rewrites or summarises reports.
    Why: the owner saw eight `needs you` cards in one day that an operator could do (tokens, read access, a lock,
    a re-run). An ask cut mid-word, or dropped because the run was a bugfix, was never carried out.
    Check: `rg -n 'needs: owner' kit/core/autopilot/prompts/_shared.md`; `bun test kit/core/autopilot/self-handling.test.ts`.

11. Language: `report.language` is the language of the agent's two sentences; `report.phrases` translates the
    runner's phrases. The severity words and the `[product] job ·` head stay as they are, so messages can be
    filtered. Config holds environment variable names for webhook URLs, never the URL.
    Words the runner reads in agent texts (housekeeping asks, release leftovers) are English in code; a language's
    own words live in `kit/core/autopilot/locales/<language>.json`, never in code.
    Check: `kit.config.ts` has no URL with a token and no chat id.

12. Re-check against current state right before sending: an item already fixed is dropped, a number is the
    current one or marked with its time. Applies to digests and to agents reporting by hand
    (`working-style.md` rule 19).
    Why: owner corrections: reports listed errors fixed hours earlier.
    Check: the digest reads run data at send time (`autopilot report digest`).

13. An alert (a monitor, watchdog or health check) fires only past a real threshold or after N consecutive
    failures, closes itself when the thing recovers, and shows green when healthy. Every machine and service has
    a dead-man check: no check-in within its period is itself an alert.
    Why: owner corrections: alerts stayed open after recovery; a silent machine raised nothing.
    Check: review of the monitor config; watch's cron monitors give the dead-man check for scheduled jobs.

14. One path for alerts: the system that DETECTS a problem sends it, through the seam of rule 1: watch's notifier
    (monitor down after N failures, missed cron or heartbeat check-in, recovery closes it), cashbook (budget,
    guard, kill switch), the runner (failed runs, `needs you`). The hub sends exactly one message, the daily fleet
    digest of Layer-1 changes (`hub.md`), composed by code from the same pulls and silent when nothing changed or
    nothing but an ok headline is left (self-heal lines: only what its fixer did not settle, once each). No
    other script, cron or agent sends alerts, and no model writes or summarises one.
    Why: alerts sent from a hub that received pushed copies went stale, doubled or stayed silent when a pusher died.
    Check: every sender in the platform repo is one of these four; `rg -n -i 'notify|telegram'` finds no other.

15. When several products and host scripts share the owner's chat, one host router owns it: every product's
    `command` sink and every host script hand their message to it, and nothing else posts there. At once only: a
    product down, an owner-tagged ask (rule 10, a customer waiting for the owner's answer), an urgent issue not fixed
    (rule 6) and events the owner asked for by name (a new sale). Everything else waits for the router's summary, at
    most twice a day, which is a decision list: asks; new problems nobody works on; cost increases past a set
    amount per month. Code renders it, never a model: the Hub's `hub-status --digest` (`owner-digest.ts`) takes the
    router's finished lines and adds what the Hub knows itself, so every number is the Hub's (hub.md rule 18).
    A product down for less than the router's page threshold is not paged: the router passes it as an `outage`
    line and the evening summary names it once (`short outages: name N min (hh:mm)`).
    A problem older than a day moves to the `still open` list (evening only): `name: what is wrong (N d)`, oldest
    first, at most 3, then `+N`; never a name without its problem. It holds only what agents could not close: the
    router hands an alert no agent is on to an agent first and lists it when that hand-off fails or runs out of
    time. Items past their SLA are agents' work and reach the report only as the ladder's own line (stalls.md).
    The evening summary always goes out with ONE money line (revenue net, cost, month
    forecast against the budget, window named), ONE autopilot line (releases, failed releases, held runs, problems
    agents are on, since the last summary) and one Hub link; the morning one carries only asks, new problems and
    money exceptions (over or heading over budget, a cost increase) and is not sent without them. At most 6
    bullets (asks never dropped), then `+N more on the Hub`; per-app lines only for exceptions, so 100 products
    read like 10. No merges, PR counts, cents, ids, hashes or paths. A sender check lists every program and message
    pattern allowed to post to the chat, fails on any other, and hands each new finding to an agent once; it runs
    on its own timer, never inside the summary's send.
    Why: owner correction: each new script, timer and job that posted to the shared chat directly, and a summary
    full of releases, counts and fixed items, made the chat unreadable; the few lines that needed him were lost.
    Owner 2026-12-19 ("the reports did not cover autopilot and costs"): a decision list with no money number left
    him blind on cost and revenue, and the same open item as a full bullet in 7 reports in a row read as noise.
    Later correction: the list then held only a product name and an age for three days, so the owner could not tell
    what was wrong, and no agent had been given the item because only asks were handed over, not alerts.
    Check: the router's sender check exits 0; its morning summary of a day with only releases and fixed items is
    empty; `hub-status --digest` prints the same revenue and cost figures as the Overview.

Recommended channel (a capability, not a requirement): one bot in one group chat with one topic per product and
one for the fleet; each product's `command` sink posts to its own topic, the fleet digest to the fleet topic.

## Examples

Good:

```
[acme] urgent · TypeError in checkout: agent fixing (run 01J...)
```

```
[acme] urgent · TypeError in checkout: not fixed: needs you (checks still fail after 2 fix rounds)
details: /home/<user>/.local/state/kit-autopilot/runs/acme/<run_id>.md
```

```
[acme-notes] daily · failed: 3 runs
failed: release deploy_failed ×3
details: /home/<user>/.local/state/kit-autopilot/runs/acme-notes/digest-<date>.md
```

```
[acme-video] daily · needs you: 7 runs, 2 shipped, 1 to review
do: review https://git.example/acme/acme-video/pull/88
changed: Faster episode search; fixed the empty watchlist screen.
details: /home/<user>/.local/state/kit-autopilot/runs/acme-video/digest-<date>.md
```

Bad, and why:

- `Scheduler runs normally again.` No project, no job; a recovery nobody asked about.
- `Feedback: 5 new (prod 5, TestFlight 0), 0 fixed pushes sent · already triaged by the 17:10 run` Routine: silent.
- A 3,400-character retro with headings and a table. That is a document: write the file, send its path.
- The same "deploy failed" at 02:10, 02:40 and 03:10. One digest counter, no immediate message.
- `Nothing to send today. A run yesterday already reported ...` A message about not sending a message.
