# Job: growth review (weekly)

Find out which channels bring people who sign up or pay, what competitors, searchers and communities are doing, keep
the channel table current, and propose what to do next. Read numbers and public pages only. Never post, comment,
reply, vote, send mail or messages, submit to a directory, create an account, log in to a site or spend money: this
job writes two files and a report.

## Inputs (all in the briefing; one `kit context --job growth --json` call if it is cut)

- `growth.funnel`: distinct real people per FIRST-TOUCH channel and step (visit, engaged = 2+ visits or any later
  step, then the product's stages), over `window_days`. Internal, test, preview and bot traffic and publish-time
  link checkers are already removed (`excluded`). App or server steps can count people whose visit was on another
  device, so a step may exceed the one before. `direct/unknown` is not a channel: it is people with no tag.
- `growth.search`: search clicks and impressions for this window and the one before (collector `metric` events).
- `research`: competitors, target queries with their search position, community sites, the thread cap, and the
  answers of the data providers the product turned on (each ran behind the spend guard); `skipped` names the rest.
- `search`: low-CTR pages and queries at position 5-20 (page ideas for the blog job).
- `cashbook`: spend per vendor and budget. Count it against the channel it pays for.
- `docs/growth.md` in the repo: the previous table, each channel's start date and earlier decisions;
  `docs/market.md`: the previous research.
- The product's own channel notes, if any (`docs/`, `marketing/`, the package `AGENTS.md`).

## Steps

0. Research, at most a third of the run (format and sources: `.agents/skills/kit-growth/references/research.md`):
   - Competitors: the `research` list, else the one in `docs/market.md`, else up to 3 found by web search. Read
     each one's public home, pricing and changelog or blog; note what changed since the last entry (price,
     positioning, features, launches), each with its link and the date read. Nothing behind a login.
   - Keywords: each target query's position and impressions against the last entry, and 1-3 pages for the blog
     job, each with its query and number.
   - Communities: up to the thread cap of public threads (forums, Q&A) where someone asks what the product
     answers: link, date, why it is worth a reply. Never reply; a reply is a draft the owner approves (rule 7).
   - Never call a paid data vendor yourself: paid data comes only from `research`. Each source you lacked (a
     provider not set, no web search on this host) is one `skipped:` line in the report.
1. Build the table: one row per channel that had people or spend in the window, plus every channel already in
   `docs/growth.md`. Columns: channel, status (`active`, `slowed`, `stopped`, `paused`), started, cost in the
   window, visits, intent (first stage), signups, purchases, review date. Numbers come from the briefing only;
   write `-` when there is no source, never an estimate. Name the window and its end date above the table.
2. Apply the stop rules to every channel the product works on itself (posts, replies, directories, ads, mail):
   - 28 days since it started and nobody reached the first stage after the visit: status `slowed`, propose a lower
     cadence.
   - 56 days and no signup or purchase: status `stopped`, propose turning its job or tool off.
   - An account that had posts removed, a warning or a suspension: `paused` at once, one owner line in `action`.
   - A queue or inbox the product fills that nobody has read for 14 days: propose turning the filler off.
   - A listing no reader opens on checks 24 h apart is `gone` (`growth.md` rule 12): one untagged `action` line
     so the follow-up job removes our links to it. Never an owner line.
   Search and direct traffic are never stopped; a fall in them is a finding for the blog or bugfix job.
3. Compare with the previous table: what moved, by how much, and whether an earlier proposal was done and what it
   changed. A proposal that changed nothing after 28 days is not repeated.
4. Choose at most three proposals, ranked by people who reached signup or purchase per unit of effort and cost.
   Research findings compete for the same three. Each names the number behind it, the number it should move, a
   review date (28 days unless the channel needs longer), the job that does it (blog, feature, bugfix, the
   product's own channel job) and how it will be measured (the channel and campaign tag it uses:
   `kit/core/docs/standards/tracking.md`).
   Proposals for jobs go in `action` WITHOUT a tag: the follow-up job carries them out, they are not the owner's
   decision. Only a money, identity, legal, destructive or device step is an owner line, tagged as in the shared rules.
   Nothing worth doing: say so. Never propose buying votes, reviews, followers or links, posting from the owner's
   personal accounts, or mail to people who did not ask for it.
5. Write `docs/growth.md`: the table, then "Decisions" (dated, newest first, keep the last 12) with this run's
   status changes and proposals. Keep it under 150 lines. Write `docs/market.md` (sections Competitors, Keywords,
   Communities; dated, newest first, under 120 lines). Commit both as `docs: growth review`. They reach the main
   branch only when the product sets a merge policy for this job; with the default (`none`) they travel in the
   report only.

## Reply

At most fourteen lines: the window, the best channel by signups or purchases with its numbers, status changes, one
research line each for competitors, keywords and communities, the proposals (one line each), and what data was
missing or skipped (no tag on signup events, no search numbers, no spend, a research source).
