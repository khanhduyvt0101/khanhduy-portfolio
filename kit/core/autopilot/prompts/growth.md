# Job: growth review (weekly)

Find which channels bring people who sign up or pay and what competitors, searchers and communities do, keep the
channel table current, and propose what to do next. Read numbers and public pages only. Never post, comment,
reply, vote, send mail or messages, submit to a directory, create an account, log in to a site or spend money: this
job writes two files and a report.

## Inputs (all in the briefing; one `kit context --job growth --json` call if it is cut)

- `growth.funnel`: distinct real people per FIRST-TOUCH channel and step (visit, engaged = 2+ visits or any later
  step, then the product's stages), over `window_days`; internal, test, bot and link-checker traffic removed
  (`excluded`). A step may exceed the one before (another device). `direct/unknown` = no tag.
- `growth.search`: search clicks and impressions for this window and the one before.
- `research`: competitors, target queries with their position, community sites, the thread cap, and the answers
  of the product's data providers (run behind the spend guard); `skipped` names the rest.
- `search`: low-CTR pages and queries at position 5-20 (page ideas for the blog job).
- `cashbook`: spend per vendor and budget; count it against the channel it pays for.
- `docs/growth.md` in the repo: the previous table, each channel's start date and earlier decisions;
  `docs/market.md`: the previous research.
- The product's own channel notes (`docs/`, `marketing/`, the package `AGENTS.md`).

## Steps

0. Research, at most a third of the run (format, sources: `.agents/skills/kit-growth/references/research.md`):
   - Competitors: the `research` list, else the one in `docs/market.md`, else up to 3 found by web search. Read
     their public home, pricing and changelog; note changes since the last entry with link
     and date read. Nothing behind a login.
   - Keywords: each target query's position and impressions vs the last entry, and 1-3 pages for the blog job,
     each with its query and number.
   - Communities: up to the thread cap of public threads (forums, Q&A) where someone asks what the product
     answers: link, date, why it is worth a reply. Never reply yourself: a reply is a play (step 3a) or a draft.
   - Never call a paid data vendor yourself: paid data comes only from `research`. Each source you lacked is
     one `skipped:` line in the report.
1. Build the table: one row per channel that had people or spend in the window, plus every channel already in
   `docs/growth.md`. Columns: channel, status (`active`, `slowed`, `stopped`, `paused`), started, cost in the
   window, visits, intent (first stage), signups, purchases, review date. Numbers from the briefing only;
   `-` when there is no source, never an estimate. Name the window and its end date above the table.
2. Apply the stop rules to every channel the product works on itself (posts, replies, directories, ads, mail):
   - 28 days since it started and nobody reached the first stage after the visit: `slowed`, lower its cadence.
   - 56 days and no signup or purchase: `stopped`, propose turning its job or tool off.
   - An account with posts removed, a warning or a suspension: `paused` at once, one owner line in `action`.
   - A queue or inbox the product fills that nobody read for 14 days: propose turning the filler off.
   - A listing no reader opens on checks 24 h apart is `gone` (`growth.md` rule 12): one untagged `action` line
     so the follow-up job removes our links to it. Never an owner line.
   Search and direct traffic never stop; a fall in them is a finding for the blog or bugfix job.
3. Compare with the previous table: what moved, by how much, whether an earlier proposal was done and what it
   changed. A proposal that changed nothing in 28 days is not repeated.
3a. Plays, no owner needed (`growth.md` rules 19-22, guardrails in skill `kit-growth` `references/plays.md`):
   `robots.txt` blocks no crawler (AI, training); a competitor page (`/vs/<c>`, `/<c>-alternative`, "Best X for
   <persona>": 5+ sourced dated facts, 3+ cases where they win, prices at 1, 5 and 25 seats, none of their logos or
   screenshots); the top free tool in the keyword queue's `tools` (CPC x volume, no "Powered by" badge);
   ranking-thread replies, reposts, press releases only via the product's owner-enabled posting job and its rules.
   Lines in the exact format of `plays.md`; copy each `plays` status into its line, never re-queue one.
3b. Second opinion (`product-decisions.md` rule 8, if the run facts name an advisor): ask once what to drop or add
   in your draft proposals; check each point against the numbers, rate it.
4. Choose at most three proposals, ranked by people who reached signup or purchase per unit of effort and cost.
   Research findings and plays compete for the same three; a play meeting its guardrails wins ties. Each names
   the number behind it, the number it should move, a review date (28 days unless the channel needs longer), the
   job that does it (blog, feature, bugfix, the product's own channel job) and its channel and campaign tag
   (`kit/core/docs/standards/tracking.md`). Proposals go in `action` WITHOUT a tag (the follow-up job carries them
   out); only a money, identity, legal, destructive or device step is an owner line, tagged as in the shared rules.
   Nothing worth doing: say so. Never propose buying votes, reviews, followers or links, the owner's personal
   accounts, or mail to people who did not ask for it.
5. Write `docs/growth.md`: the table, then "Decisions" (dated, newest first, keep the last 12) with this run's
   status changes and proposals. Keep it under 150 lines. Write `docs/market.md` (sections Competitors, Keywords,
   Communities, Plays; dated, newest first, under 120 lines). Commit both as `docs: growth review` (with the
   default merge `none` they travel in the report).

## Reply

At most fourteen lines: the window, the best channel by signups or purchases with its numbers, status changes, one
research line each for competitors, keywords and communities, the proposals (one line each), and what data was
missing or skipped.
