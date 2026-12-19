# Standard: channels, attribution and search numbers

Applies to every product that links to itself from outside or is found through search. Split out of
`tracking.md` (its rules 11 and 12 point here); the procedure is the skill `kit-attribution`. Attribution cookies
follow `tracking.md` rule 15: set for everyone, no consent prompt, not set under Global Privacy Control, Do Not
Track or the opt-out switch.

1. Every link a product places outside itself MUST carry a channel tag (`utm_source`, `utm_medium`,
    `utm_campaign`, optional `utm_content`; lowercase short codes, convention in the skill `kit-attribution`), and a
    link between its own pages or hosts MUST NOT (a tagged own-site click becomes a new touch and overwrites the
    visitor's real source; `site-health.ts` reports it as `internal-utm`), best
    as the tracked link `/go/<channel>/<campaign>[/<content>]`, which redirects only to a page of the same site;
    posting tools build it with `goLink` (the post's id as `<content>`). A per-post short code `/go/<code>` (said or
    shown in a video) is handled by the Kit too: one segment that is not a known channel or alias (`GO_CHANNELS`)
    and matches the code pattern (default one lowercase word, 3-16 letters) lands home with `utm_source=video`,
    `utm_medium=social`, `utm_campaign=<campaign>` (option `codes.campaign`, default `code`), `utm_content` and
    `ref` = the code; anything else stays a channel link. Every `/go/` click that may be tracked sends
    `link_clicked` (`code`, `utm_*`, `path`) through the handler's `onClick`.
    Attribution: the web templates keep the first touch (never overwritten) and the last touch (replaced by each
    new tagged or referred visit) in two first-party cookies on the product's domain (`first_touch`, `last_touch`),
    set only while tracking is allowed (opt-out switch, Do Not Track, Global Privacy Control) and deleted on
    opt-out. The site's own server sets them (HttpOnly, on the `/go/` redirect itself and on `POST /touch`), since
    Safari keeps script cookies 7 days; a `/go/` link keeps any channel (no allow-list, never a bare page). A site
    outside the web template mounts the framework-neutral `attributionResponse` (`Request` -> `Response`; Node
    adapter `src/node.ts`) instead of porting the routes. A touch is channel (`utm_source`, else `ref`, else the ad click id's network, else the outside
    referrer's host), medium, campaign, content (the post id), term, ref code, referrer host + path, landing path,
    click id type, `go` (came through `/go`) and time. Coming back from a payment, checkout or sign-in page
    (`RETURN_HOSTS`: hosted checkouts, billing portals, sign-in providers; `returnHosts` to change) or from the
    product's own hosts (`ownDomain`, plus `ownHosts` for other domains) is never a new touch. `signed_up`, `checkout_started`, `purchase_completed` and
    `install_attributed` carry `first_touch_<field>` and `last_touch_<field>`; `purchase_completed` adds
    `time_to_buy_s` and `signup_to_buy_s`. The checkout metadata carries the same keys plus the click id values,
    the payment webhook stores both touches on the order and sign-up stores them on the user (server table
    `attribution`); click id values never go into events. Every auth, OAuth and checkout redirect that leaves the
    site carries the touch and restores missing cookies on return (core helpers `withTouchState`/`splitTouchState`
    for an OAuth `state`, `withTouchParam`/`touchesFromUrl` for callback and success URLs, `mergeTouches`,
    `restoreTouchCookies`, `carryResponse`; the web pack wires Better Auth and checkout); a product with custom auth
    or checkout MUST use them. The carried touch is attribution only, never auth. Native apps claim the website's touches at first
    launch (`POST /api/attribution/claim`: hand-off id on the download link or in the Play install referrer, Apple
    Search Ads token, or same network within a day) and send `x-install-id` on sign-up, so the account gets them. No third-party cookie, no fingerprinting, no personal data
    (the network is kept only as a keyed hash on an expiring hand-off). Test traffic uses `utm_source=qa-test`.
    Code: the core module `kit/core/attribution` (import it; never copy it into a product). Content keeps its case.
    Why: channels were judged by what was posted instead of who signed up or paid; untagged links count as
    direct traffic and hide the channel that worked.
    Check: `kit/core/attribution/contract.test.ts` and the web pack's `attribution` flow test.
    Per-post codes (`growth.md` rule 15): a site that speaks short codes serves `/go/<code>` as a redirect to the
    code's full tracked link (a code table from the poster, mapped before the kit's `/go/` handler, which reads one
    segment as a channel), keeps the UTMs, logs a click event with the code, and carries `utm_content` into its
    download, install and sign-up events. Check: the code route answers a redirect in production before any video
    shows a code.

2. Search numbers (Search Console, Bing Webmaster) MUST reach watch as `metric` events from a deterministic
    collector on a host timer, never from an agent: `bun kit/core/autopilot/scripts/search.ts collect` daily with
    the runner's environment (`WATCH_URL`, `WATCH_KEY`, plus `GSC_CREDENTIALS` or `GSC_TOKEN_COMMAND`, and
    `BING_WEBMASTER_API_KEY`). Keys `gsc_clicks`, `gsc_impressions`, `gsc_position`, `gsc_pages`, `bing_clicks`,
    `bing_impressions`, one event per key and day with a uuid from product, key and day; plus the top pages and
    queries of 28 days and the old sitemap pages without impressions as `search_row` events (uuid from product,
    kind, window end and key), which the `blog` briefing reads. Schedule it as `autopilot.search` (a no-agent
    entry `<product>-search` the host scheduler installs with the jobs). A web release submits
    the sitemap and the new or changed URLs (`search.ts submit`, IndexNow key served at `/indexnow.txt` or
    `/<key>.txt`): the web pack's deploy script, or `autopilot.search.submit`, which the runner runs after each
    release it verified; each outcome per engine and sitemap goes to watch as `marketing.search_submit`. Every
    collector event carries `is_internal: true` and a server `$lib`, so it never counts as a user.
    The same daily run checks search health (`growth.md` rule 23): a rotating sample of sitemap URLs crawled the
    way Google judges them plus Search Console's sitemap errors and URL Inspection, each kind of problem one watch
    error (`site-health/<kind>/<host>`) for the bugfix job (`--no-health` turns it off).
    Why: the blog and growth jobs choose work from these numbers; an agent-written number cannot be trusted.
    Check: `bun test kit/core/autopilot/search.test.ts`.

Native packs: the first release-build launch claims once (`InstallAttribution` in the iOS and macOS `Telemetry`
module and Android `telemetry/InstallAttribution.kt`, off while `ATTRIBUTION_API_URL` is empty or usage sharing is
off) and sets the touch as store attributes (RevenueCat media source, campaign, ad group, keyword + raw values).
Not built: first touch in the bot and service templates.
