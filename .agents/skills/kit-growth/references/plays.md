# Growth plays (rules 19-22 of `kit/core/docs/standards/growth.md`)

Standing plays the weekly `growth` job may pick without asking the owner. They compete for the job's three
proposals like any other idea, and win ties: each names the number it should move and a review date (28 days).
The growth job itself only plans them (`docs/market.md` section Plays, untagged `action` lines); the job named below
does the work. A play whose guardrails cannot be met this week is skipped with a `skipped:` line, never bent.

Order when several fit: a competitor page for a competitor buyers already search for, then the top free tool
candidate, then distribution. Search pages first because every recorded sale came from search (`channels.md`).

## 0. Crawlers (check every growth run, fix through the follow-up job)

Read the live `robots.txt`: no group disallows `/` for any user agent (search, AI search, assistants, training
crawlers such as `GPTBot`, `CCBot`, `Google-Extended`), a content signal says `ai-train=yes`, no agent-directive text.
A miss is an untagged `action` line for the follow-up job. Disallow only private paths (API, checkout, thank-you,
redirect routes). Owner decision: block none.

## 1. Competitor pages (follow-up job, or the blog job for a post)

Shapes: `/vs/<competitor>` (one competitor), `/<competitor>-alternative` (people leaving it), "Best <category> for
<persona>" (a persona the product really serves; one page per persona with its own facts, never a template run).
Pick a competitor that `docs/market.md` tracks and that people search for (Search Console queries with its name,
keyword data, community threads). One new page per growth run at most; refresh before new.

Guardrails (all blocking, the builder checks them before publishing):
- 5+ facts about the competitor (price, limits, platforms, a feature, a policy), each linked to its live public
  source (pricing page, docs, changelog) with the date checked. Never from memory or another review site.
- 3+ cases where the competitor is the better choice, written as plainly as ours.
- Prices worked out at 1, 5 and 25 seats (or the product's real unit: projects, minutes, documents), both products,
  same billing period, with the date.
- No competitor logos, no screenshots of their product, no use of their brand in our ads or titles beyond the plain
  name. Our screenshots only.
- Verdict first (when theirs wins, then when ours does), a table, how we tested, says which product is ours.
- The title and H1 hold the searched phrase ("<competitor> alternative", "<a> vs <b>", "<category> compared:
  A, B, C"); a clever title that names no product misses the query.
- Source links sit on the page next to each fact ("checked <date> at <link>"), not only in a private claims file.
  "Not listed on their pricing page (checked <date>)" instead of "does not have"; no "we did not check" cells.
- Tables: a labelled first column (`Feature`), row labels as `<th scope="row">`, Yes/No cells keep the word.
- Markup `Article` + `BreadcrumbList`; never `Product`/`AggregateRating` (no real ratings). Link sibling comparison
  pages to each other and from the pricing page.
- Markup, links and the pre-publish checklist: `blog.md` (comparison rows). A fact found wrong later: fix within
  the next run; a competitor that changed prices: the growth job's competitor read triggers the refresh.

## 2. Free tools (feature job)

Candidates come from the keyword queue's `tools` list (`docs/seo/keywords.json`), filled by the `keywords` job with
the host's paid keyword data (it is the only job that calls it; `growth.md` rule 17):

```json
"tools": [{ "keyword": "invoice number generator", "lang": "en", "volume": 1900, "cpc": 4.1, "value": 7790,
  "serp_tools": 4, "core": false, "reason": "...", "sources": ["data:volume", "serp:..."], "status": "todo" }]
```

- `value = cpc x volume`. Allowed: CPC >= 3 USD and volume >= 300; volume < 300 only with CPC >= 15 USD;
  CPC 0.5-3 USD only when `core: true` (the tool's result feeds the product's core action); CPC < 0.5 USD never.
  `serp_tools` = interactive tools among the top 5 results, at least 3 (else a guide is the page). `keywords.ts
  check` enforces all of it.
- The growth job proposes the highest-value `todo` candidate (`keywords.ts status` -> `next_tool`) to the feature job (one at a time; the next only after
  the last one shipped). The feature job marks it `used`.
- Ship shape: server-rendered heading and explainer, the tool computes in the browser without a login, the result
  carries into sign-up (query parameter), linked from a `/tools` hub and 2 related pages, in the sitemap. No "Powered by" badge, watermark or backlink on anything the user copies, embeds or downloads.

## 3. Distribution (the product's posting job only)

Three play types, each posted only by the owner-enabled posting job (rule 6) with the play types the owner allowed
in writing (rule 7), under that job's existing rules: brand accounts it already has, its tool's rate limits and
duplicate checks, its owner notices, `PAUSED`, stop rules (rule 5). No posting job or no yes for a type: a draft.

- **Ranking-thread replies:** public threads on the first result page for a target query or cited by AI answers,
  open (not archived or locked), allowed by the community's rules, asking what the product answers. Answer first,
  name 1-2 real alternatives, disclose the brand, no link while the account is new, never two of our accounts in one
  thread, never a vote. The research step lists them (`research.md`).
- **Reposts:** our own published article reposted on another blogging or social network with the canonical link to
  our page, 7+ days after ours is indexed, the network's import or canonical field where it has one, UTM on links.
- **Press release:** only for a real, shipped event (launch, major release, original data) through free channels;
  a paid wire or sponsored post is a money step for the owner (rule 10). Facts only, no tables, no personal contact
  details.

The growth job never posts, replies or votes itself.

## Play lines (one format for the growth job and the posting job)

Section `## Plays` of `docs/market.md` holds one bullet per play, exactly:

```
- <YYYY-MM-DD> <type> | <target> | <channel>[, <channel>] | <status>
- 2026-12-21 thread-reply | https://forum.example/t/which-tool/123 | forum | queued
- 2026-12-21 repost | https://acme.example/blog/first-post | devto | held account not connected yet
- 2026-12-14 repost | https://acme.example/blog/old-post | devto | posted https://dev.to/acme/old-post-1a2b 2026-12-15
```

- type: `crawlers`, `competitor-page`, `free-tool` (done by the follow-up, blog or feature job), `thread-reply`,
  `repost`, `press-release` (posting job only). thread-reply and repost targets are the thread or article URL.
- channel: lowercase ids, comma-separated: the network (`reddit`, `devto`), `free` for a press release, or the job.
- status: `queued` (the posting job acts), `held <why>` (it tried and waits; re-checked), `scheduled <date>`,
  `posted <url> <date>`, `skipped <why>` (final).
- Parser and cases: `kit/core/autopilot/src/plays.ts`, `plays-cases.json` (a posting job's own parser copies those
  cases into its tests). Free text in the section is not a play; a bullet that breaks the format is reported back.
- The posting job writes what it did per play to a JSON status file, `{"updated", "plays": [{"type", "target",
  "channel", "status"}], "invalid": [{"line", "error"}]}`; the host names it in `KIT_PLAYS_STATUS` (environment or
  `/etc/kit/host.env`, `{product}` replaced). The growth briefing shows it as `plays`: copy each status into its line, fix the invalid lines, and
  never queue a play that has a status there again.
