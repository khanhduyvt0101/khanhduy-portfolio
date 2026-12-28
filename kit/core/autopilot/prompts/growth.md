# Job: growth review (weekly)

Find which channels bring people who sign up or pay and what competitors, searchers and communities do, keep the
channel table current, decide what to change, apply it and log why. Never post, comment,
reply, vote, send mail or messages, submit to a directory, create an account or spend money past a guarded
budget: the posting job posts, you set how much and where (`growth.md` rules 5, 24).

## Inputs (all in the briefing; one `kit context --job growth --json` call if it is cut)

- `growth.funnel`: real people per FIRST-TOUCH channel and step (visit, engaged = 2+ visits or a later step, then
  the product's stages) over `window_days`; internal, test, bot, link-checker traffic `excluded`. A step may exceed
  the one before (another device). `direct/unknown` = no tag.
- `growth.search`: search clicks and impressions for this window and the one before.
- `research`: competitors, target queries with their position, community sites, the thread cap, and the product's
  data providers' answers (behind the spend guard); `skipped` names the rest.
- `search`: low-CTR pages and queries at position 5-20 (ideas for the blog job).
- `rechecks`: due feature results; write each (`how`).
- `cashbook`: spend per vendor and budget; count it to the channel it pays for.
- `docs/growth.md`: the previous table and start dates; `docs/growth-decisions.md`: the decision log (open
  entries, `counter:` notes); `docs/market.md`: the previous research.
- Its channel notes (`docs/`, `marketing/`, the package `AGENTS.md`).

## Steps

0. Research, at most a third of the run (format, sources: `.agents/skills/kit-growth/references/research.md`):
   - Competitors: the `research` list, else the one in `docs/market.md`, else up to 3 by web search. Read their
     public home, pricing and changelog; note changes since the last entry, link and date. Nothing behind a login.
   - Keywords: each target query's position and impressions vs the last entry, and 1-3 pages for the blog job,
     each with its query and number.
   - Communities: up to the thread cap of public threads (forums, Q&A) where someone asks what the product
     answers: link, date, why it is worth a reply. Never reply yourself: a reply is a play (step 3a) or a draft.
   - Never call a paid data vendor yourself: paid data comes only from `research`. A source
     you lacked: one `skipped:` line.
1. Build the table: one row per channel that had people or spend in the window, plus every channel already in
   `docs/growth.md`. Columns: channel, status (`active`, `slowed`, `stopped`, `paused`), started, cost in the
   window, visits, intent (first stage), signups, purchases, review date. Numbers from the briefing only;
   `-` when there is no source, never an estimate. Name the window and end date above it.
2. Decide per channel the product works on itself (posts, replies, directories, ads, mail) and apply it:
   - 28 days from start, nobody reached the stage after the visit: `slowed`, lower its cadence.
   - 56 days, no signup or purchase: `stopped`, turn it off.
   - Posts removed, a warning or a suspension: `paused` at once, one owner line in `action`.
   - A queue or inbox the product fills, unread for 14 days: turn the filler off.
   - A listing no reader opens on checks 24 h apart is `gone` (rule 12): an untagged `action` line.
   Search and direct never stop; a fall is a finding for the blog or bugfix job. A 0 or a drop below half changes
   nothing before the data check (rule 24); failed: bugfix line. Apply it where it lives (this repo, the posting
   tool per the channel notes), else an untagged `action` line with the entry id.
3. Compare with the previous table and log: what moved, how much, did each decision do what it expected.
   Past its review date with no effect: revert or replace it. Weigh each `counter:` again.
3a. Plays, no owner needed (`growth.md` rules 19-22, guardrails in skill `kit-growth` `references/plays.md`):
   `robots.txt` blocks no crawler (AI, training); a competitor page (`/vs/<c>`, `/<c>-alternative`, "Best X for
   <persona>": 5+ sourced dated facts, 3+ cases where they win, prices at 1, 5 and 25 seats, none of their logos or
   screenshots); the top free tool in the keyword queue's `tools` (CPC x volume, no "Powered by" badge);
   ranking-thread replies, reposts, press releases only via the product's owner-enabled posting job and its rules.
   Lines in the exact format of `plays.md`; copy each `plays` status into its line, never re-queue one.
3b. Second opinion (`product-decisions.md` rule 8, if the run facts name an advisor): ask once what to drop or add
   in your draft; check each point against the numbers, rate it.
4. Choose at most three proposals, ranked by people who reached signup or purchase per unit of effort and cost.
   Research findings and plays compete for the same three; a play meeting its guardrails wins ties. Each names
   the number behind it, the number it should move, a review date (28 days unless the channel needs longer), the
   job that does it (blog, feature, bugfix, the product's own channel job) and its channel and campaign tag
   (`tracking.md`). They go in `action` WITHOUT a tag (the follow-up job does them); only money, identity, legal,
   destructive or device steps are owner lines (shared rules).
   Nothing worth doing: say so. Never propose buying votes, reviews, followers or links, the owner's personal
   accounts, or mail to people who never asked.
5. Write `docs/growth.md`: the table, under 150 lines. Before applying a change, add its entry atop
   `docs/growth-decisions.md` (rule 24 format; never edit old ones) and `growth-decision: <id> <change>` to
   `summary`. Write `docs/market.md` (sections Competitors, Keywords, Communities, Plays; dated, newest first,
   under 120 lines). Commit as `docs: growth review`; the runner merges it.

## Reply

At most fourteen lines: the window, the best channel by signups or purchases with its numbers, status changes, one
research line each for competitors, keywords and communities, decisions and proposals (one line each), and what
data was missing or skipped.
