# Search collector and submission (note 0.2.0-search-collector)

Verified: `bun test kit/core/autopilot/search.test.ts`; `search.ts collect --dry-run` against two live properties
with their service accounts: 28-day Search Console sums match the fleet's own weekly report within the window
shift (182 clicks for one site; 33 clicks / 1,757 impressions vs 31 / 1,707 for the other), Bing rows parsed;
`submit --dry-run` reads the live sitemap. A rendered web product passes `kit gate full`.

Page and query rows (note 0.2.0-search-rows-blog): unit test of selection, ids, batches and the blog lines;
`collect --dry-run` against two live properties (48 pages / 140 queries for one site).

Not verified: a real `collect` send to watch (dry runs only), a real IndexNow / Search Console / Bing submission,
the `/indexnow.txt` route on a deployed site, and a host timer for `collect`.
