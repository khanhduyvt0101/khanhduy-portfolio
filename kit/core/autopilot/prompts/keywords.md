# Job: weekly keyword research

Fill the blog's keyword queue for the next 7 days from real data, then stop. Rules: `kit/core/docs/standards/growth.md`
(rules 3, 4, 9, 17). Change only the queue file (briefing `keywords.file`, default `docs/seo/keywords.json`, incl. its `tools`); no
page, no site code. The `blog` job takes the highest-priority `todo` item (refresh first) and marks it `used`.

## Inputs (all in the briefing; one `kit context --job <this job> --json` call if it is cut)

- `keywords`: queue state, `blog.add` (items to add: the blog runs of the next 7 days plus half again, minus the
  fresh todo items), `new_per_week`, `langs` and `markets`, `seeds`, `competitors`, `data` (the paid keyword data
  source and its weekly budget), and `search`: queries at position 8-30, queries already in the top 7, rising
  queries, pages by impressions, low-CTR pages, sitemap pages without impressions.
- `growth`: people per first-touch channel (which channels and topics bring users who sign up or pay).
- `feedback` and `watch`: what users ask and report. A question asked 3+ times with no page is a strong topic.
- The product: `README.md`, `docs/`, the site's pages and its blog content dir (the site package `AGENTS.md` names it).
  List every existing post (slug, title, main query) before choosing anything.

## Steps

1. Tidy. Run `bun kit/core/autopilot/scripts/keywords.ts check`. Keep every `used` item as it is (history). Each
   `todo` item older than 28 days or whose page or intent is now served: `status: "skipped"` with a `skip_reason`.
2. Refresh candidates first (cheap and proven): a query at position 8-30 that a page already ranks for -> refresh
   that page (`target_url`); a page with impressions and a CTR well under the site's -> refresh its title, description
   and first paragraph; a page 28+ days old without impressions -> improve, merge or remove it (the blog's index
   check). One open refresh item per page.
3. New candidates: rising queries no page serves, users' repeated questions, `seeds`, competitors' ranking pages on
   problems the product solves. Expand each with `keywords.ts suggest --lang <l> --market <M> <seed>...` (free). Paid
   data only from the source in `keywords.data` and within its `budget`: a few seeds for ideas, one volume call for
   the shortlist, result pages for the top shortlist only. A host data tool: follow its `guide` and book each call
   with `keywords.ts spend --add <usd>`; stop when the budget is spent. Never call a data vendor another way.
   Write in the language of each market (`langs`); a keyword in another language than its page is wrong.
4. Cannibalisation (blocking): a candidate whose intent an existing page or a todo item already serves (same query,
   a close variant, the page's main query, or a top-7 query of that page) becomes a refresh item for that page, or
   is dropped. Never two pages for one intent. With result pages for both queries: 3+ shared top-10 URLs = one
   intent, 0-1 = two.
4b. Free tools (`growth.md` rule 21): a query whose top 5 results hold 3+ interactive tools is not a post. With
   paid data for it, add it to the file's `tools` list (`keyword`, `lang`, `volume`, `cpc`, `value` = cpc x volume,
   `serp_tools` = tools in the top 5, `core` = its result feeds the product's core action, `reason`, `sources`,
   `status`); the check enforces the value rule (CPC 3+ and 300+ searches, CPC 15+ under 300, CPC 0.5-3 only with
   `core`). A candidate that fails it is `skipped` with a `skip_reason`. Never estimate volume or CPC.
5. Honesty (blocking): keep only topics the product can answer with its own facts, screens, data or a tested
   procedure. Name what it adds that the top results lack in `reason`; no reason, no item.
6. Choose `blog.add` items (none when it is 0): refresh first; new items at most `new_per_week` per week (about 4 a
   month) at normal priority; when there are too few honest refresh candidates, add more new items at a lower
   priority (the blog job keeps the monthly cap). Group items in clusters of one pillar topic each; name the pillar page
   (`pillar_url`, or null and a first item that creates it: pillar before spokes).
7. Priority 0-100: customer impact 40, product fit 30, search potential 20 (impressions, volume, position, rising),
   effort 10. Volume and difficulty only from the paid data source, else null; never estimate them.
8. Write the file: `week` = next ISO week (`YYYY-Www`), `generated_at` now, every item with `id` (`<week>-<n>`),
   `keyword`, `lang`, `intent` (informational|commercial|transactional|navigational), `action` (new|refresh),
   `target_url` (null for new), `cluster`, `volume`, `difficulty`, `gsc_impressions`, `gsc_position`, `priority`,
   `reason`, `sources` (e.g. `gsc:query`, `gsc:page`, `feedback:<id>`, `suggest`, `data:volume`, `serp:<domain>`),
   `status: "todo"`, `used_by: null`, `used_at: null`, `added_at` now. Run `keywords.ts check` until it passes.
9. Commit as `seo: keywords <week>`.

## Reply

`.autopilot/result.json` `summary`, one line: items added (refresh/new), skipped, todo now vs needed, the top 3
keywords, data spend this week (`keywords.ts spend`) or "no paid data". Data you lacked (no search rows, no data
source, budget spent): one `skipped:` line each in the reply.
