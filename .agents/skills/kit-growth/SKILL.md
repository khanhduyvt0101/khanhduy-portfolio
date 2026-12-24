---
name: kit-growth
description: Use when growing a product. Measure, SEO, launch, stop.
---

# kit-growth

Help people find the product through channels measured to the sale, and stop the ones that bring no one. Rules:
`kit/core/docs/standards/growth.md`. Mail stays transactional (`support.md` rule 8).

## Order of turning it on

1. **Measure.** First touch (UTM, referrer) kept to sign-up and purchase (skill `kit-attribution`); search numbers
   collected into watch by a script (`data-ownership.md`). Without it no channel can be judged.
2. **Search.** Search console and webmaster tools verified, sitemap submitted, `llms.txt` published; the `blog`
   job with `autopilot.blog.weekly` (`new`, `extra`, `refresh`, `maxDifficulty`) and 3+ slots a week. One task per run:
   the week's new post from the keyword queue `docs/seo/keywords.json` first, then a refresh (standard `blog.md`
   rule 3; `blog-week.ts report` counts what is live). Topics, structure, markup, 3-6 images per post through
   the host's image command (editable and regenerable by later runs), pre-publish checklist: `references/blog.md`
   (standard `blog.md`).
   A weekly `keywords` job keeps two new items that pass the keyword rule open (`growth.md` rule 17); set
   `keywords: { langs, markets, seeds }` in `kit.config.ts`. Paid keyword data in a boxed run: a relayed
   `sandbox.services` entry (the runner adds the login and books the cost); the host's `KIT_KEYWORD_DATA_GUIDE` notes
   name only the company's vendor, tool and books (the Kit adds the boxed rules itself).
   Growth reads of a boxed job (Search Console, Watch, action log, outreach counts) come from the Kit template
   `infra/growth-tools/growth-prefetch` as its `sandbox.prefetch` (`--events signed_up,...` adds Watch event counts
   per first-touch channel and campaign: what an outreach experiment brought); outreach mail goes out through
   `infra/growth-tools/outreach-send` (`send --json-stdin` = the `outreach` effect's command).
3. **Launch once.** `references/launch-checklist.md`, after the first deploy.
4. **Channel table.** The product's `docs/growth.md`: one line per channel with status, cost, 28-day visits /
   sign-ups / sales and a review date. The weekly `growth` job keeps it, decides and applies the stop rules and
   other growth changes itself (`growth.md` rule 5); no job yet: apply them whenever you update it.
4a. **Decision log.** `docs/growth-decisions.md` (`growth.md` rule 24): one append-only entry per growth change
   (cap, hold, pause, resume, cadence, mix, experiment, spend moved), written before it is applied: action and
   where, data with window and source, data check, why, expected effect, review date and revert condition.
   Newest first, never edited; reversals and objections are new entries (`reverts:`, `counter: <id>`). Every
   agent reads it before touching posting, and none silently undoes an entry: disagree with a `counter:` entry
   (fix the data if it is a bug) and let the growth job decide again. The run summary carries
   `growth-decision: <id> <change>`; the owner digest shows it as FYI, never as a question.
5. **Research.** The same weekly job keeps `docs/market.md`: competitors' public changes, target queries, public
   threads worth a reply, at most three proposals (`growth.md` rule 11). Seed `growth.research` in
   `kit.config.ts` (competitors, queries, community sites); paid data providers are off until set and run only
   behind the spend guard. Procedure, config and file format: `references/research.md`.
5a. **Plays** (`growth.md` rules 19-22, `references/plays.md`): standing work the growth job picks without asking:
   no crawler blocked (AI and training ones included); competitor pages (`/vs/<c>`, `/<c>-alternative`, "Best X
   for <persona>") with 5+ sourced dated facts, 3+ cases where they win, prices at 1/5/25 seats, no logos or
   screenshots of theirs; free tools chosen by CPC x volume (keyword queue `tools`, no "Powered by" badge);
   ranking-thread replies, reposts and press releases posted only by the owner-enabled posting job under its rules.
5b. **Second opinion.** When the host offers an advisor (`KIT_ADVISOR_CMD`), the growth job and own marketing jobs
   with `advisor: true` ask it once per real decision (positioning, launch plan, copy, creative), verify, decide
   and rate it; its words never ship as they are (`product-decisions.md` rule 8, `growth.md` rule 18).
6. **Extension points, only when the owner asks in writing:** social posting, community replies, listening
   (below). Read `references/channels.md` with the owner first: most borrowed channels did not pay.

## Extension points

- **Social posting:** a `custom` job (`merge: "pr"`, its own prompt) that calls the posting tool. Recommended
  default: the posting and scheduling backend in `kit/core/docs/INCLUDED-TOOLS.md`; the owner may plug in any
  other poster. The tool owns rate limits and duplicate checks. Posts carry UTM links, describe only the running
  version, honour `PAUSED`, and their numbers reach watch.
- **Demo and promo videos** (listings, store pages, short videos): recommended default in
  `kit/core/docs/INCLUDED-TOOLS.md`; any other video tool works. Read each tool's current docs and use the owner's
  own key.
- **Community replies** (forums, Q&A sites, link aggregators) from a brand account: answer real questions only,
  say it is the brand, a few per day, no links while the account is new, never between the product's own
  accounts. Default: drafts for the owner; posting alone only with the owner's written yes per play type
  (`growth.md` rule 22: ranking-thread replies, reposts, press releases). Stop at the first removal or warning.
- **Listening:** free sources only, and only together with a job that reads the queue; no reader, no listening.
  The weekly research (step 5) is not a queue: it searches once a week and lists a few threads in `docs/market.md`.
- Platform terms and legal risks per network: `references/platform-rules.md`.

## Grow cheaply

- Search and SEO first; it is where every recorded sale came from (`references/channels.md`).
- Search Console stays clean by code (`growth.md` rule 23): `bun kit/core/autopilot/scripts/site-health.ts` on the
  live site (deploy step + daily collector sample, issues go to the bugfix job); noindex pages are never also
  robots-blocked; app/API/preview hosts and `.md`/`llms.txt`/feed/`__manifest` twins send `X-Robots-Tag: noindex`;
  redirector/API links get `rel="nofollow"`; ImageObject JSON-LD has creator, license, acquireLicensePage; after a fix
  resubmit the sitemap and press Validate fix. It also prints advisory WARN lines (bugfix issues, never a failed
  deploy): `meta` (title <= 60, description 50-155), `headings`, `images`, `lastmod` (content date),
  `twin-canonical` (`.md` twins send `Link: rel="canonical"`), `client-nav` (React Router `.data` URL fails). Expected reasons (http/www redirects, tracked-link alternates,
  guessed-URL 404s, `/cdn-cgi/`, crawled/discovered not indexed) are never "fixed".
- Measure to the order before spending on any channel; no number, no spend.
- Stop rules: 28 days without anyone reaching an intent step = run less; 56 days without a sign-up = stop. The
  growth job decides and applies them without an owner yes, logged first (step 4a); a platform penalty (removed
  post, warning, limit, ban) pauses a channel at once from any job, logged too.
- Data check before acting on a 0 or a sudden drop: the step's events still arrive, the funnel's stage names
  match the product's real events, a known conversion shows up. A broken funnel is a bugfix, not a growth cut.
- Free directories once, at launch, with UTM. No paid ads, featured slots or paid listings without the owner's yes.
- Dead listings (`growth.md` rule 12): a listing page no reader can open on checks 24 h+ apart (404/410, DNS or
  connection failure, removed or archived, parked, bot or login wall) is `gone`: remove our links to it (strip,
  badges, links page, trackers, marketing data), record it in the run and the next report. Never ask the owner to
  verify a listing; money (paid listing, featured slot) is the only owner question about listings.
- Every paid vendor call behind cashbook's spend guard (`growth.md` rule 9).
- If the owner wants social: short video (YouTube Shorts, Instagram, TikTok) plus X and Facebook through the
  poster. Drop a channel only by the measured stop rules, not by taste.
- Kill pipelines nobody reads (listening queues, comment inboxes with nothing to answer) after 14 days.
- Short videos: vary structure, hook, music, sound, style and ending by measured weights with >=30% exploration
  and anti-repeat gates; record each post's fingerprint and read lift per factor weekly (`growth.md` rule 13).
  Draw app screens in code, block on a deterministic layout check, vision review only warns (rule 14). One code
  per post on a `/go/<code>` route proven live first (rule 15). Render in batches on the build queue, max 3
  posts per account per day, verify every slot in the posting tool after scheduling (rule 16). Details:
  `references/short-video.md`.

## Never

- A posting robot or social client in the kit or the product repo; bulk mail or cold outreach.
- Accounts created by the agent (captcha, SMS), ad spend, featured slots, paid votes, speaking as the owner in
  person: owner steps (`growth.md` rule 10).
- Growth numbers of this or any studio presented as results a user will get.
