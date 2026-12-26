# Standard: growth

Applies to every agent that works on how people find a product: search and content (the `blog` job), launch and
directory listings, and any channel the owner turns on. The procedure and channel notes are the skill `kit-growth`
(`.agents/skills/kit-growth/SKILL.md`). Who owns each number: `data-ownership.md`. Mail: `support.md` rule 8.

Growth here means measuring where buyers come from and putting work where the numbers are, not publishing a lot.
The kit ships no posting robot, no social client and no client for any data vendor.

1. Measure to the sale. Every channel is judged by people who reach a sign-up or a purchase, counted as real users
   (`support.md` rule 2), not by views, posts or followers. Links the product places off its own site carry UTM
   parameters (its own pages link to each other without them, `attribution.md` rule 1), and the first touch is kept
   until sign-up or purchase (`tracking.md` rule 11).
   Why: hundreds of posts with thousands of views brought a few dozen visits and no sale; nobody knew until the
   visits were followed to the sale.
   Check: each active channel has a 28-day line in the product's `docs/growth.md` with visits, sign-ups and sales.

2. Search first. Search (web search and AI answers) gets the effort by default; any other channel is added only
   with a reason and a date to read it again.
   Why: in a studio of fifteen products every recorded sale came from direct or search traffic.

3. Fewer, better pages. A page answers one real question with facts from the product or a linked source. Pages made
   in bulk from a template ship only when each page has its own data. A page not indexed 28 days after publishing is
   improved, merged into a stronger page, or removed.
   Why: search engines treat scaled thin content as spam and can demote the whole domain; bulk pages stayed
   unindexed and thin pages had to be deleted later.
   Check: the `blog` job's index check (prompt `blog.md`). Posts, their topics, structure, markup and images:
   standard `blog.md`.

4. Say only what the running version does. Copy, listings, posts and replies name shipped behaviour and real
   numbers; no invented reviews, user counts or results, and no promised dates.
   Why: honest advertising rules, store review, and user trust.

5. Stop rules, decided and applied by the growth job. A channel that brings no one to an intent step (pricing,
   sign-up page, store page) in 28 days runs less often; with no sign-up in 56 days it stops. A queue or pipeline
   nobody reads for 14 days is turned off. The `growth` job decides these and any other growth change itself and
   applies it, without an owner yes: posting caps, holds, pauses and resumes, cadence, channel and content mix,
   experiments, and spend moved within a budget the spend guard already allows (new or higher spend stays the
   owner's, rule 10). Every such decision is logged before it is applied (rule 24) and the owner sees it in the
   digest as information, not as a question. A platform penalty (post removed, account warned, limited, suspended
   or banned) pauses that channel at once, from any job, logged the same way; the owner hears it once.
   Why: a listening queue grew to hundreds of unread items, and a comment pipeline had almost nothing to answer;
   borrowed accounts were removed or suspended while their jobs kept running. Waiting for an owner yes on every
   cadence change slowed growth down; what went wrong instead was a change nobody could see the reason for.
   Check: the channel line in `docs/growth.md` has a status and a review date that is not in the past; every posting
   cap, hold, pause or mix change in the posting tool or its config has its entry in `docs/growth-decisions.md`.

6. Borrowed channels are opt-in extension points, off by default. Social posting and community replies run only
   as a `custom` job the owner turned on, calling a posting tool; that tool owns rate limits and duplicate checks.
   The kit adds no client for any network. Recommended defaults for the poster (posting and scheduling backend)
   and for demo and promo videos are included (`INCLUDED-TOOLS.md`); the owner may plug in any other tool instead.
   Why: anything that writes to someone else's platform can be revoked at any time (tokens, account locks, app
   review); the cost is account risk and agent time, not money.

7. Brand accounts say they are the brand, act like a person, and never boost each other. Replies answer a real
   question, follow each community's own rules (many ban self-promotion or AI-written text), stay within a few
   per day, carry no link while the account is new, and the product's own accounts never vote, reply to or share
   one another. Default: drafts the owner approves; posting on its own only with the owner's written yes.
   Why: removed comments and suspended accounts; shared devices or cookies with a banned account read as ban
   evasion.

8. Every extension point has a kill switch. A `PAUSED` file stops it (`autopilot.md` rule 14), and its numbers
   reach the growth review through watch, never a separate dashboard.
   Why: a channel without a switch keeps posting through an incident; a channel without numbers is never stopped.

9. Paid calls go through the guard. Every call to a paid vendor (search data, scraping, rendering, posting APIs)
   is wrapped by cashbook's spend guard and booked as a cost (`data-ownership.md` rule 1).
   Why: small per-call fees across many products add up unseen.
   Check: `rg` for the vendor's host or SDK in the repo shows only guarded call sites.

10. The owner approves: speaking as the owner in person; new ad spend or a budget raised past its spend guard, a
    featured slot or paid listing; creating
    accounts (captcha, SMS); mail to anyone who did not ask for it (the kit still sends none, `support.md` rule 8);
    contacting creators or affiliates; price changes. The agent prepares, asks once (`autopilot.md` rule 17).
    Why: these cost money or reputation and cannot be undone by the next run.

11. Research every week, read-only. The `growth` job also keeps `docs/market.md`: what competitors changed on their
    public pages, how the target queries move, and public community threads the product answers, each with its
    link and date; its at most three proposals each name the number they should move and a review date. Data
    providers (keyword data, community or competitor search) are the product's own commands in
    `growth.research.providers`, off until set, and run only behind the spend guard (rule 9); with none the job
    uses Search Console and the agent host's web search and reports what it skipped. Nothing behind a login;
    replies stay drafts unless the posting job carries them (rules 7, 22). Procedure: skill `kit-growth`, `references/research.md`.
    Why: a review that reads only the product's own numbers misses a competitor's price change and the questions
    people ask in public, and a data vendor called from a script nobody guards is spend nobody sees.
    Check: the growth report has a line each for competitors, keywords and communities, or a `skipped:` line.

12. A listing we cannot read is dead, and its backlink goes without asking. When a listing or launch page that
    links to the product fails on every reader the agent has (plain fetch, headless browser, any cloud or
    extraction reader) on checks at least 24 hours apart, with a few retries each time, it is dead: 404 or 410, a
    name that no longer resolves, no connection, a removed, archived or "not found" listing, a parked domain, or a
    bot wall or login wall no reader gets past. The agent then removes our side of the link everywhere the product
    shows or tracks it ("featured on" strip, badges, links pages, listing tracker, launch tracker, marketing
    data), records it in the run (ledger summary, one line in the next report) and moves on. It never asks the
    owner to verify, log in or pass a check for a listing; the only owner question about listings is money (a paid
    listing, featured slot or fee, rule 10). A page that comes back later is added again like a new listing.
    Why: owner decision: asking the owner to check dead listings by hand cost his time for links worth a handful
    of visits; one bad day of a site must not remove a working link, hence the 24-hour retry.
    Check: the listing tracker shows `gone` with the date and reason, and the site no longer links to it.

13. Short videos vary by measured choice, not by habit. A video factory keeps a registry of structures (for
    example result first then rewind, myth vs real, day in the life, before/after, a doubter's quote, feature
    demo), hook types, music tracks, sound-effect packs, visual styles and ending layouts. The planner picks each
    factor weighted by measured results with at least 30% exploration, and refuses repeats: the same structure
    within the last few posts of that account, the same hook type more than 3 in a row, a music track used in the
    last 10 posts, a sound pack or style in the last 5, the same ending more than 2 in a row, a hook text close to
    a recent one. Each post records its fingerprint (structure, hook type, style, music, sound pack, voice, ending,
    duration, attribution code); the weekly review computes each factor's lift against the median of the same
    product and platform, with a confidence level, and moves the weights only on confident lifts.
    Why: one template posted hundreds of times got a flat ~20-view median; nobody could tell which part failed.
    Check: two posts in a row of one account never share a structure; the review shows lift per factor.

14. A video is checked before it posts, by rules first. App screens are drawn in code from parts close to the real
    app (not screen recordings) so text is sharp, and the camera pushes in on the active element so it reads at
    feed size. Endings are short (about 2 s at most) and varied; about a third carry no brand card (the call to
    action and code sit as a lower third); the attribution code is on screen for at least 1.5 s. At render time a
    deterministic layout check blocks the video: all text inside the safe area with measured auto-fit for every
    script the product writes in (Latin with diacritics, CJK), no text over the device or mascot, no overlapping
    boxes, no empty device screen. A failure re-plans the video (at most 2 tries), then falls back to a known-good
    layout. A vision-model review may add warnings but never blocks or passes alone. Audio is loudness-normalised
    and true-peak limited with oversampling.
    Why: a rules check found layout faults in 55 of 81 earlier renders; a vision model passed dark screens it
    misread and failed good ones.

15. Every post has its own code. One short human-readable code per video, said or shown as `<domain>/go/<code>`,
    and `utm_content` = the post id on every link of that post (`tracking.md` rule 11). Before codes are turned on,
    a request to the code route in production must return a redirect; a site whose web changes ship only with app
    releases gets its own web release path first.
    Why: views without a code cannot be tied to a visit; a code spoken on a site that answers 404 wastes the post.

16. Scheduling is checked against the posting tool, not trusted. Render in batches (for example every 3 days) on
    the build queue, never on the product host; at most 3 posts per account per day. Replacing a scheduled post
    uses a new idempotency key. After scheduling, list the date range in the posting tool and match every planned
    slot: a tool can answer success for a post it later dropped. A post for a disconnected account fails with a
    reason instead of waiting forever. A bug in the posting tool is fixed in that tool, not worked around in the
    factory.
    Why: replaced posts reused a key and were silently skipped; deleted posts still reported as scheduled; a
    workaround in one factory hid the tool bug from every other user of it.

17. Blog topics come from a researched queue, refreshed weekly. A weekly `keywords` job keeps the product's
    `docs/seo/keywords.json` (week, generated_at, items with keyword, language, intent, action new or refresh, target
    page, cluster, volume, difficulty, search impressions and position, priority, reason, sources, status todo, used
    or skipped). At least 2 `new` items that pass the keyword rule are always open (the job is skipped while they are),
    plus refresh items for pages that already rank (position 8-30, low CTR, no impressions after 28 days).
    Keyword rule of a new post, with numbers of the last month from the data source or Search Console: volume 10+ a
    month in the target country and language, or 20+ own impressions in 28 days (null volume and no impressions =
    never picked); difficulty at most the product's `blog.weekly.maxDifficulty`; informational or commercial intent,
    no other brand's navigational query; 3+ of the top 10 results are articles, guides or forum threads (read only for
    the item about to be written); one sentence naming the product feature that answers it; no page of ours serves it.
    Order: own Search Console evidence first, then volume / (difficulty + 10). Nothing passes: own queries with 5+
    impressions and no page, then 15 more difficulty, then other markets the product serves, then one more seed round
    from competitors' ranked keywords inside the weekly cap, then the best candidate with real numbers; an item that
    fails the rule carries `below_threshold` with the failed part and is used only while nothing passes.
    A keyword whose intent a page already serves becomes a refresh of that page, never a second page. Every item
    names what the product adds and its data sources; volume and difficulty come only from a data source, else null.
    The `blog` job writes the week's new post first (`blog.md` rule 3) and marks its item used. Both jobs run the Kit's
    file check (schema, no duplicate, keyword rule). Paid keyword data comes only from the source the host configures (a data
    command, or a data tool for the agent with host notes), behind the spend guard (rule 9), with a weekly cap per
    product and a cache; without one the job uses search numbers and autocomplete. A boxed run reaches the vendor only
    as a relayed service (`sandbox.services`, security.md rule 22) whose runner books the cost; the Kit's briefing
    carries the vendor-neutral rules (`rules`), the host notes only the company's vendor, tool and books.
    Why: blogs stalled when a hand-made keyword list ran out, and posts written from guesses split one query over
    several pages while pages that already ranked on page two were never improved.
    Check: `bun kit/core/autopilot/scripts/keywords.ts check` passes (`--need 2`: two new items can be written).

18. Marketing judgement gets a second opinion where it changes the result (`product-decisions.md` rule 8). The
    weekly growth review and a product's own marketing jobs that decide positioning, a launch, copy or a creative
    (job option `advisor: true`) may ask the host's advisor once per decision, then verify, decide and rate it.
    Its words are never posted, sent or published as they are; routine posting, replies and data pulls never ask.
    Why: owner rule; a stronger critique catches weak positioning and copy, but only before it ships.

19. Crawlers: block none. `robots.txt` lets every crawler in: search engines, AI search and assistant fetchers,
    and the crawlers that collect training data (`GPTBot`, `CCBot`, `Google-Extended` and the like). A content
    signal, where the site sets one, says `ai-train=yes`; no edge or firewall rule blocks a crawler by name; no
    text aimed at agents asks them to stop. Disallow only private paths (API, checkout, thank-you, redirect
    routes). Prices and plan limits are server HTML text (most AI crawlers run no script).
    Why: owner decision: the product wants maximum visibility in search and AI answers, and an assistant can only
    name a product it has read; blocking training crawlers costs that visibility and protects nothing we sell.
    Check: the live `robots.txt` has no `Disallow: /` group for any user agent and no `ai-train=no`
    (`references/launch-checklist.md`).

20. Competitor pages are a standing play. The growth job may plan, and the follow-up or blog job builds without
    asking, pages that compare the product with a named competitor: `/vs/<competitor>`, `/<competitor>-alternative`
    and "Best <category> for <persona>". Each page has at least 5 facts about the competitor, each linked to its
    public source with the date checked; at least 3 cases where the competitor is the better choice; prices worked
    out at 1, 5 and 25 seats (or the product's real unit); no competitor logos or screenshots of their product;
    says which product is ours. The source links sit on the page itself, next to the facts (a private claims file
    does not count); the title and H1 hold the query people search ("Sentry alternative", "X vs Y"); markup is
    `Article` + `BreadcrumbList`, never `Product` ratings or reviews; sibling comparison pages and the pricing page
    link each other. A page that cannot meet this is not published; a fact that changed is fixed at the next growth
    run. Procedure: skill `kit-growth`, `references/plays.md`.
    Why: owner decision; buyers search these phrases right before they choose, and only an honest, sourced page
    keeps ranking and stays out of trademark and false-advertising trouble.

21. Free tools are a standing play, chosen by value. A free tool (calculator, generator, checker) is built for a
    query only when its value is proven: `value = CPC x monthly volume` from the host's keyword data source (rule
    17), CPC 3+ USD and 300+ searches, or under 300 searches with CPC 15+ USD, or CPC 0.5-3 USD when the tool's
    result feeds the product's core action; CPC under 0.5 USD never. The query's top 5 results must hold 3+ tools
    (else a guide is the right page). The highest-value candidate goes to the feature job. The tool works without
    a login, renders its explainer as server HTML, carries its result into sign-up, and shows no "Powered by"
    badge or backlink on anything a user copies, embeds or downloads.
    Why: owner decision; a cheap utility query brings people who never buy, and a forced badge on a user's output
    reads as spam to search engines and to the user.
    Check: the keyword queue's `tools` list passes `keywords.ts check` (the value rule is in the check).

22. Distribution plays post only through the existing posting path, under its rules. A reply on a public thread
    that already ranks on the first result page or is cited by AI answers, a repost of our own article on another
    blogging or social network (with the canonical link back to our page), and a press release: the growth job
    lists them; only the product's owner-enabled posting job (rule 6) posts them, with the brand accounts it already
    has, its tool's rate limits and duplicate checks, its owner notices and stop rules, and only for the play types
    the owner allowed in writing (rule 7; the yes is recorded with that job, in its prompt or config).
    Without such a job or yes, each stays a draft. These plays loosen no rule: no new accounts, no link from a new
    account, never two of our accounts in one thread, no paid wire or sponsored post without the owner (rule 10).
    Why: owner decision; a few replies on threads people already read, and reposts that point back to our page,
    reach buyers that new posts do not, and the existing posting rules are what kept accounts alive.

23. Search Console stays clean by construction. The sitemap lists only final URLs: each answers 200 itself, is
    indexable, allowed by robots.txt and its own canonical, with reciprocal hreflang and valid JSON-LD; no page
    links to a missing page (a removed or renamed page gets a 301 to its successor). A page kept out of search
    carries `noindex` and is not also disallowed in robots.txt (blocked pages cannot show their noindex and end up
    "Indexed, though blocked"); hosts that are not the site (app, API, downloads, previews) and machine twins
    (`.md`, `llms.txt`, RSS/Atom feeds, React Router `/__manifest`) send `X-Robots-Tag: noindex`, and a twin that
    mirrors one page (`/docs/a.md`, raw release notes) also sends `Link: <that page>; rel="canonical"`
    (`kit/core/site` `noindexTwins`); each sitemap URL carries its content date as `lastmod` (never the build date);
    React Router loaders read the page path without the `.data` suffix that in-site clicks request; links to
    redirectors and API endpoints (downloads, installs, `/go/`) carry `rel="nofollow"`. JSON-LD carries the fields
    Search Console's reports ask for (`ImageObject`: creator, license, acquireLicensePage; `Dataset`: license). Problems are found by code, never by waiting for
    Google's mail: the web pack's deploy runs `kit/core/autopilot/scripts/site-health.ts` on the live site after
    the smoke test, and the daily search collector (`tracking.md` rule 12) runs it on a rotating sample plus
    Search Console's sitemap errors and URL Inspection, filing each kind of problem as one watch issue for the
    bugfix job. A submitted sitemap on another host of the domain property that DNS no longer knows is only a log
    line: when a subdomain is taken down, delete its sitemap in Search Console in the same step. Besides crawl problems it reports page quality and in-site navigation as advisory kinds (a WARN line,
    never a failed deploy, still an issue): `meta` (title at most 60 characters, description 50-155, unique titles),
    `headings` (one H1, no skipped level), `images` (alt on every image, width and height on content images),
    `lastmod`, `twin-canonical` and `client-nav` (a React Router page whose `.data` URL fails). After a fix ships, the agent resubmits the sitemap (`search.ts submit`) and, for a Page indexing
    reason that names it, presses Validate fix. Reasons that are expected and never fixed: redirects of http/www
    variants, `Alternate page with proper canonical tag` for tracked links, 404s of URL-like text Google guesses,
    `/cdn-cgi/` paths, noindexed or blocked private paths, and `Crawled/Discovered - currently not indexed`
    (content work for the blog and growth jobs, not a bug).
    Why: owner decision; Search Console mail kept reporting issues that a check at release time would have caught,
    and each one cost a person's attention after Google had already crawled the broken page.
    Check: `bun test kit/core/autopilot/site-health.test.ts`; live `bun kit/core/autopilot/scripts/site-health.ts`.

24. Growth decisions are logged where every agent reads them. Each product keeps one append-only log,
    `docs/growth-decisions.md`, on its main branch (the growth job's commits merge like any docs change). Every
    growth change a job decides or applies (rule 5: a cap, hold, pause or resume, cadence, channel or mix change,
    experiment, spend moved) gets an entry before it is applied, newest first:

    ```
    ## g-YYYYMMDD-<slug> (YYYY-MM-DD, <job> <run id>)
    - action: <the exact change and where: tool, account, config file>
    - data: <the numbers, their window and source: briefing provider, query, file>
    - data check: <how the funnel and tracking were proved healthy, or "not needed: <why>">
    - why: <the reasoning>
    - expect: <the number it should move, and by how much>
    - review: <date>; revert if: <condition>
    ```

    An entry is never edited or deleted. A reversal, replacement or owner override is a new entry with a
    `reverts: <id>` or `replaces: <id>` line; a job that disagrees adds `counter: <id>` with its evidence. The run's
    `summary` carries one `growth-decision: <id> <the change>` per entry; the daily digest lists them as information
    (`reporting.md` rule 8), never as a question.
    Every job and agent reads the log before it touches growth or posting (a posting tool, caps, schedules, queues,
    routes, channel config, `PAUSED`), and none silently undoes a logged decision, also when a task asks it to: a
    job that finds a decision wrong (a data bug, a broken funnel) adds a `counter:` entry, fixes the data when it is
    a bug, and the growth job decides again on its next run. Only a platform penalty or the owner's word changes it
    sooner, and that is logged too.
    Data check: a decision triggered by a 0 or a sudden drop (under half of the previous window) first proves the
    measurement: the step's events still arrive in recent days from any channel, the funnel's stage names match the
    product's real event names, and a known conversion (a sale, an install) shows up in it. A failed check makes the
    fix a bugfix task, not a growth change.
    Why: a follow-up run cut two channels to 0 posts because the funnel counted no sign-ups, but the funnel's stage
    names did not match the product's events; the reason lived in one run summary, no later agent could see or
    challenge it, and the owner restored posting by hand.
    Check: each posting cap, hold or mix change in the posting tool has an entry; each entry triggered by a 0 or a
    drop has a `data check` line that names what was checked.
