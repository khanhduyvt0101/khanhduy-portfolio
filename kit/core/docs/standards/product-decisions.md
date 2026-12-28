# Standard: product decisions

Applies to every agent that chooses what to build next (the `feature` and `insights` jobs, a person's session);
rule 8 also to growth and marketing jobs.
How users are answered: `support.md`. Procedure: skill `kit-support`. Counting rules (real users only):
`support.md` rule 2.

1. User requests first, all of them: while real users' feature requests are open and fit the product, a feature
   run builds ALL of them in one go, one commit per request (large ones behind an admin-only flag, `deploy.md`
   rule 10); what does not fit the run's time continues next run. No request open: no feature run (its precheck,
   `autopilot.md` rule 18), unless the owner gave the job a weekly budget of own ideas (`ownIdeasPerWeek`). Declining a request needs a concrete reason, written on the item and told to the
   requester.
   Why: owner rule; autopilots built their own ideas while user requests waited, then shipped them to nobody.

2. Rank signals by who sends them: paying users > active users > prospects and sign-ups that never came back >
   people outside the product. Inside a rank: more distinct real users first, then the size of the step it
   unblocks, then the smaller effort. Votes are distinct users, not messages.

3. Evidence comes from the owners of the data (table below), never from memory: feedback reports and their
   votes, watch funnels, events and replays of the step concerned, revenue and churn from the payments provider
   (cancel reasons are watch signals), store reviews, the product's own search queries. Competitor pages and
   forums are optional input to shape a feature, never a reason on their own.

4. An idea of the agent's own only in a person's session or within the job's `ownIdeasPerWeek` budget (default 0: autopilots build requests only): one per run, with a hypothesis written before the code, in `.autopilot/plan.md` and the feature list
   item: the step it changes, the metric (one watch query or report count), its baseline today, the target and
   the date to read it again (`checkAfter`, usually 7 to 14 days).
   Why: features with no written metric could never be judged.

5. Re-measure before starting the next own idea (user requests are not blocked by it): every shipped item whose `checkAfter` has passed is read again
   with the same query and window, and its result written on the item (kept, improved, or reverted). With two or
   more results overdue, the run measures them and builds no own idea.
   A session without Watch cannot run the query: write it in `docs/features.md` as a fenced block that starts with
   ` ```sql recheck <item id> <checkAfter date> ` and returns counts only (`REAL_FILTER` = the real-users filter). The
   host runs the due blocks for the weekly `growth` job (`kit context --job growth`, section `rechecks`); that job
   owns the results: it writes each one on the item, then drops the block's marker or moves its date.
   Why: every feature result stayed empty while a new feature shipped daily.

6. Money is the owner's decision: prices, plans, trials, credits, refunds, paywall placement. Such an item is
   prepared and asked once as a decision (`support.md` rule 4), not built.

7. The feature list lives in the repo (`docs/features.md` or the file the product's `AGENTS.md` names): one line
   per item with its source (report ids, never user text), distinct-user votes, status, hypothesis and result.
   A request is merged into an existing item instead of added twice.

8. Second opinion, only where it changes the outcome. A host may offer a stronger advisor model (`KIT_ADVISOR_CMD`
   in the host file; the prompt of a feature, growth, blog or opted-in marketing job names it with this week's use).
   Ask it when a judgement decides what users get: ranking two or more open requests or choosing an own idea, a
   synthesis of many feedback items or churn reasons, positioning, a launch or channel plan, user-facing copy, a
   creative or a new or rewritten page (`blog.md` rule 13) before it ships. Give it the facts it cannot read itself (counts, quotes, current copy, the numbers
   behind the plan, file paths it may read) and one clear question. Never for routine work: a single obvious
   request, fixes, tests, data pulls, re-asking a question already answered this week (the prompt shows the job's
   last call), or anything a rule above already decides. Its answer is advice: check every claim against the data,
   decide yourself, never publish or commit its words as they are, never let it post, deploy, pay or touch
   secrets. Rate every call before you finish with the rating command the advisor prints (`kept` or `discarded`
   and why) and name the call in the plan or report. A use that keeps being discarded stops.
   Why: owner rule; a second, stronger judgement pays where it changes a decision and wastes money everywhere else.

## Data map

Where every fact for a bug or a feature lives, and how an agent reads it. Read only; never write another
owner's data (`data-ownership.md`). Personal data stays where it is: copy ids and counts, not content.

| Source | What it holds | How an agent reads it |
|---|---|---|
| watch: issues and errors | Grouped errors with stack, breadcrumbs, release, users affected, suspect commits, a replay link | The watch read API or CLI with a read token: the issue list, one issue, and its agent bundle (`services/watch/README.md`) |
| watch: events and funnels | Product events of the catalogue, persons, signals (thumbs, cancel and paywall reasons) | Read-only SQL and the analytics endpoints of the same API; filter internal users first |
| watch: replays | The session timeline before an error or a drop | The replay's agent format, from the replay link of an issue or event (same session id as the report) |
| watch: crashes, cron check-ins, health | Native crashes and hangs, missed scheduled jobs, uptime probes | Same API; the issue list includes crashes |
| feedback service | Reports and support-mail threads: text, screenshots, diagnostics, release, user or install id, status, linked bug | `feedbackctl` or its admin API (`services/feedback/README.md`, "How agents read reports") |
| Server logs | Errors watch did not group, upstream failures | Where the package `AGENTS.md` or README says; last 24 h, grep by request or session id |
| Product database | Accounts, usage, data a user says is wrong | A read-only connection only (a separate read-only credential); never write production data from a support run |
| Payments provider | Revenue, plans, renewals, refunds, churn | Its read-only API with a restricted key; cashbook holds the revenue entries (`data-ownership.md`) |
| Store reviews | Ratings and text on the app stores | The store's API or CLI (check its current docs); a review asking for help is copied into a report |
| Company mailbox | Vendor, store, payment and legal mail; a user mail that went to the wrong place | The IMAP CLI (skill `kit-support`, "Company mailbox"); user mail is forwarded into the feedback service |
| Build queue feedback (optional `services/buildq`) | Problems agents met with builds, signing and gates | Its feedback inbox; the platform `service-care` job owns it |

To correlate a report with events, use the user id (signed-in users), the install id (apps), the session id in
the report's diagnostics, and the release: the same ids exist in watch, so the report leads to its replay and
its error group.
