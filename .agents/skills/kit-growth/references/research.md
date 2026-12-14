# Weekly market research (step 0 of the `growth` job)

Read-only: public pages, search data and public threads. Nothing behind a login, no posting, no voting, no paid
call made by the agent. Rules: `kit/core/docs/standards/growth.md` rules 7, 9 and 11.

## Inputs

Briefing section `research` (`kit context --job growth`), from `growth.research` in `kit.config.ts`:

```ts
growth: {
  research: {
    competitors: ["Example https://example.com/pricing"], // seeded by the owner; else docs/market.md, else search
    queries: ["how to do the thing"],                       // target search queries
    communities: ["forum.example.org", "stackoverflow.com"], // public sites to search
    threads: 5,                                              // threads listed per run (max 10)
    providers: {                                             // all off until set
      keywords: { run: "bun scripts/keywords.ts", vendor: "search-data", usd: 0.05 },
    },
  },
},
```

- `queries` lines carry this window's Search Console position, impressions and clicks (free; the search collector
  writes them into watch). The `search` section adds low-CTR pages and rank 5-20 queries.
- A provider (`keywords`, `communities`, `competitors`) is the product's own command: it reads `KIT_RESEARCH_KIND`
  and `KIT_RESEARCH_INPUT` (JSON: product, site, competitors, queries, communities, threads) and prints one JSON
  value. The kit holds no vendor client. Before each run the briefing asks cashbook's spend guard (vendor, feature
  `growth-research`, the `usd` estimate) with the runner's `CASHBOOK_URL`/`CASHBOOK_CLIENT`/`CASHBOOK_SECRET`; deny,
  degrade, no credentials or no guard module = skipped, never run unguarded; afterwards the cost is reported. The
  answer is kept for the day in `.kit/cache/research/`, so re-reading a cut briefing pays nothing.
- Nothing set: free sources only (Search Console rows, the agent host's web search, public pages), and the section
  lists what it skipped. Web search: the lean default tool groups (`terminal`, `file`) have none; to give this job
  the agent host's web search, widen only its `toolsets` in `autopilot.jobs`. Without it the job reads the public
  pages it already knows and says what it skipped; it never installs a search tool.

## `docs/market.md`

Under 120 lines, newest first, every entry dated (UTC day) and linked:

```md
# Market (updated 2026-12-14)

## Competitors
- Example (https://example.com/pricing): 2026-12-14 pro plan 12 -> 15 USD/month; "for teams" now the headline.

## Keywords
| query | position | impressions | last week | page |
|---|---|---|---|---|
| how to do the thing | 8.4 | 320 | 11.2 / 190 | /guides/thing |
Blog ideas: "thing for beginners" (rank 14, 210 impr, no page fits).

## Communities
- https://forum.example.org/t/123 (2026-12-12): asks how to do the thing offline; the product does it. Worth a reply
  draft: unanswered for 3 days, 40 views.
```

Competitors: at most 8, keep each one's last 4 changes. Their sitemap is the cheapest change feed: note the pages
added since the last entry (newest `lastmod`), then read only those. A competitor nobody mentions and with no change for 12
weeks leaves the list. Communities: only threads younger than 30 days with a real question; never list the
product's own accounts. Prefer threads that already rank on the first result page for a target query or that AI
answers cite (they keep sending readers), and list a thread only while it is open (not archived or locked).

## Proposals

At most three per run across channels and research (prompt step 4), each with the number it should move (sign-ups
from a channel, clicks on a query, visits from a thread) and a review date. Plays (competitor pages, free tools, ranking-thread
replies, reposts, press releases) compete for the same three: `plays.md`. A community reply is posted only by the
product's owner-enabled posting job for play types the owner allowed in writing (`growth.md` rules 7, 22); else it
is a draft the owner approves. This job never posts.
