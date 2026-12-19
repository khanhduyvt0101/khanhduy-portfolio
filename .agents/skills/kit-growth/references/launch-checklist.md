# Launch checklist (once per product, after the first deploy)

Do what needs no account; put the rest on `.kit/human-checklist.md` (skill `kit-bootstrap`). Read each site's
current submission rules before you start: rules change.

## Site ready
- Search console and the second search engine's webmaster tools verified for the domain; sitemap submitted to both.
- Measurement wired where the jobs run (key names only, values in the product's secret store): `GSC_CREDENTIALS` or
  `GSC_TOKEN_COMMAND`, `BING_WEBMASTER_API_KEY` (the site added on that webmaster account), `INDEXNOW_KEY` (served
  at `/indexnow.txt`), `WATCH_URL`/`WATCH_KEY`; `autopilot.search` scheduled daily (`search.ts collect`). Proof: the
  next deploy log says `submitted` (not `skipped`) per engine and watch shows `gsc_*` metric events.
- Sitemap rows carry each page's content date as `lastmod`; `.md` twins send `noindex` + `Link: rel="canonical"`;
  live `site-health.ts` prints no FAIL line (WARN lines become bugfix issues).
- Every page has a title, description, canonical URL and social preview image; `robots.txt` blocks no
  crawler (`growth.md` rule 19): every search engine, AI search and assistant fetcher, and the training crawlers
  (`GPTBot`, `CCBot`, `Google-Extended`, ...) are allowed; a content signal, if set, says `ai-train=yes`; no edge or
  firewall rule blocks a bot by name; disallow only private paths (API, checkout, thank-you, redirects). Check the
  live file: no `Disallow: /` group for any user agent. A made-up URL answers 404, not a 200 page.
  Prices and plan limits are text in the server HTML, not only drawn by script (most AI crawlers run no script).
- `llms.txt` at the root: what the product does, for whom, key pages. AI answers send real visitors.
- A pricing page and a page per real use case. A comparison page only with true, current facts (`references/plays.md`).
- First-touch tracking works: open a link with `utm_source=test`, sign up on a test account, see the source on the
  sign-up event (then drop the test user from counts).

## Listings
- A list of free directories and launch sites that fit the product; skip paid-only and "featured" offers
  (owner step). Most take weeks to months and bring a handful of visits each: do it once, not as a loop.
- Every listing: all fields filled, same name, one-line pitch and description, real screenshots, a short demo
  video (recommended tool: `kit/core/docs/INCLUDED-TOOLS.md`), a link with `utm_source=<site>&utm_medium=listing`.
- Respect sites that ban automated or agent submissions, and launch sites that ban asking for votes. Captcha,
  account creation or payment: owner step.
- Store apps: the store listing is the landing page; links to the store lose UTM on the way, so count store page
  visits, not installs, per channel.

## After
- Record each submission (site, date, status, link) in `docs/growth.md`; check status once after 2-4 weeks.
- A listing no reader can open on two checks at least 24 h apart is `gone`: remove every link to it on our site and
  in the trackers, note it in the run, and do not ask the owner to verify it (`growth.md` rule 12).
- Add the listings that brought visitors to the channel table; forget the rest.
