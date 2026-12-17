# Research methods (free first)

Each method: where to look, the query pattern, and what counts as a signal. Replace `<app>`, `<job>`, `<topic>`.
Endpoints were checked once; if one fails, search for its current form before dropping the method. Many review
sites (G2, Capterra, Trustpilot, Product Hunt, Reddit's own site) refuse automated fetches from some networks: then
use the search engine's snippets with `site:` queries, or skip and say so. Store each source's full URL as the
search tool returned it; a shortened URL fails the re-check in step 5.

## Public endpoints that need no key

| Source | URL pattern | Gives |
|---|---|---|
| App Store search | `https://itunes.apple.com/search?term=<q>&entity=software&country=us&limit=50` | price, ratings count, rating, release notes date, seller |
| App Store lookup | `https://itunes.apple.com/lookup?id=<id>&country=us` | the same for one app |
| App Store reviews | `https://itunes.apple.com/us/rss/customerreviews/page=<1-10>/id=<id>/sortby=mostrecent/json` | up to 500 recent reviews with stars |
| App Store top grossing | `https://itunes.apple.com/us/rss/topgrossingapplications/limit=100/genre=<genre id>/json` | apps that earn most in a category (genre ids: Apple's genre list) |
| App Store top paid | `https://rss.marketingtools.apple.com/api/v2/us/apps/top-paid/100/apps.json` | paid apps that sell |
| Google Play | `https://play.google.com/store/apps/details?id=<pkg>&hl=en` | installs band, rating, in-app price range |
| Hacker News | `https://hn.algolia.com/api/v1/search?query=<q>&tags=story` (or `comment`) | threads, points, dates |
| Reddit archive | `https://arctic-shift.photon-reddit.com/api/posts/search?subreddit=<sub>&query=<two or more words>&after=<YYYY-MM-DD>&limit=100` | posts; broad queries time out, keep them narrow |
| GitHub issues | `https://api.github.com/search/issues?q=<q>+is:issue+sort:reactions-%2B1-desc` | requests with their reaction counts (60 calls an hour without a key) |
| WordPress plugins | `https://api.wordpress.org/plugins/info/1.2/?action=query_plugins&request[search]=<q>` | active installs, rating, last update |
| Revenue boards | `trustmrr.com` (payment-backed MRR per startup), Indie Hackers product pages, `acquire.com` and other broker listings | revenue with its source |

## (a) Bad reviews of a big paid app

1. Find paid or subscription apps with many users: top grossing per category, or `<category> app` in the store
   search; keep apps with 1,000+ ratings that charge.
2. Pull 1-2 star reviews of the last 12 months (reviews feed, Play page, `site:<review site> "<app>"` snippets).
3. Count the repeat complaint: signal = the same complaint in 20 % or more of the sampled low reviews, still
   present after the app's last 3 releases (check its release notes), and fixable by software (not price alone,
   staffing or content rights).
   Recipe that works in minutes: pull top grossing for 5-6 categories, look every id up in one call
   (`lookup?id=<id1>,<id2>,...`, up to ~150 ids), keep charging apps with 1,000+ ratings and a rating under 4.3 or
   no update in 12 months, then fetch 5 review pages for 10-15 of them and count complaint themes with a few
   keyword patterns (paywall/charge, does not work, ads, lost data). Recent pages of a top grossing app are often
   mostly 1-2 stars while the average stays above 4 (prompted ratings): compare theme counts, never the low share
   against the average. Store search shows most of these apps as "Free": the price lives in the in-app purchases
   and in the reviews ("$8.99 a week").
4. Variant, stale earners: a charging app in a top paid or grossing chart whose last update is more than 12 months
   old or whose rating is under 4.0.
5. Variant, country gap: the same store search with `country=de|jp|br|fr|...` for a category proven in the US;
   signal = local top results unlocalised or rated under 3.5 while the US leader sells.

## (b) Trends and forced migrations

- Forced migration: `"<app>" (price increase OR shutting down OR sunset OR acquired) alternative`, plus
  `alternative to <app>` on HN and in the Reddit archive. Signal: an event in the last 6 months and 3+ threads with
  20+ comments asking where to go.
- Rising topics: HN stories and Show HN for a topic by month (count per month over the last 12), GitHub repos and
  issues created per month, new apps in the store search sorted by release date. Signal: a count that rose for 3+
  months AND a paid product already in it. A trend without anyone charging is not money.
- Ad longevity, where the page loads: Meta Ad Library or Google Ads Transparency Center for a small competitor;
  the same ad running 90+ days suggests paid acquisition pays for them.

## (c) Small niches where several small sellers earn

- Verified-revenue cluster: 3 or more independent small products in one category on a revenue board with
  $1k-50k monthly revenue each. One earner is an anecdote, three are a market.
- Marketplace gaps (map straight to packs: extensions, bots, plugins): Shopify app store, Chrome Web Store,
  WordPress plugins, Slack and Discord app directories. Signal: a paid leader with 500+ reviews whose low reviews
  repeat one complaint, and fewer than 5 maintained competitors (updated in the last 6 months).
- Paid workarounds: Etsy or Gumroad templates with visible sales counts, Fiverr gigs with 500+ reviews or "repeat
  client" reviews, repeated job posts for the same manual task (`site:fiverr.com "<job>"`,
  `site:upwork.com "<job>"`). Signal: people already pay for a clumsy version of the software.
- Expensive plan upgrades: `site:<review site> "<feature>" "had to upgrade"` and the vendor's pricing page.
  Signal: 2+ buyers who upgraded a large plan for one feature a small tool can deliver.
- Open-source demand: GitHub issues with 50+ reactions asking for a feature or a "hosted version", where a
  commercial product already charges for it.
- Switching budgets: `"<vendor>" "we pay" alternative` and `"<vendor>" "switched"` snippets. Signal: buyers naming
  what they pay and why they would leave.

## Proof of money: what counts, strongest first

1. Payment-backed revenue (revenue board, broker listing with verified financials).
2. Two or more independent sellers charging for the same job, with ratings or reviews that show paying users
   (a review that names the paid plan, an in-app purchase list, a top grossing rank).
3. Founder-reported revenue (post, interview, podcast), dated.
4. Paid workarounds (gig sales, template sales) or funded requests (bounties paid).
5. A price page alone: a price, not proof that anyone pays it.

Estimates (`estimated`) only as a range from documented counts and real prices for the same period, with the
arithmetic shown; never ratings x a guessed conversion presented as a fact.
