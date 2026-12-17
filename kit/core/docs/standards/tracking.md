# Standard: tracking and errors

Applies to every product and platform. Knowing what users do and catching every error are the most important
parts of a product. The default service is watch; product code reaches it only through the seam files below, so
another service can replace it. The procedure is the skill `kit-tracking` (`.agents/skills/kit-tracking/SKILL.md`).

1. Telemetry (events, errors, signals) and feedback reports (`core/feedback`) MUST be sent only from production.
   Development, tests, previews, gate runs, debug builds, Simulator and emulator runs and autopilot worktrees
   send nothing. Cost is the opposite: it is recorded from every environment (`environments.md` rule 3). This
   is built into the wrappers (`kit/core/watch/*`, `kit/core/feedback`), not left to call sites:
   - `environment` is an explicit, required config value, one of the four names of `environments.md` (the single
     home of the environment rules: names, declaration, deploy targets, stores). Missing or unknown = off.
   - A wrapper sends only with `production` + key + host + a valid product id. A test runner is always off,
     except towards a loopback host (a local fake ingest). A debug build is never production. A browser page
     outside the configured production origins is off, even with a production key.
   - The production key exists only in the production config. Preview and development configs carry no key.
   - In `development` the wrapper prints the event or error name locally instead of sending it.
   - Escape hatch for testing the pipeline end to end: `KIT_WATCH_FORCE=<another project id>` with
     `KIT_WATCH_FORCE_KEY=<that project's key>`. Refused in production, for the product's own id and for the
     production key. Items keep their real environment; the wrapper prints a warning.
   Why: owner rule; development and test data in production numbers was a frequent bug.
   Check: the wrapper contract tests; `kit doctor` finding `watch-key-nonprod`.

2. Every event MUST be declared in the product's event catalogue before it is tracked, and tracked through the
   typed `track`. One catalogue per product: `util/lib/events.ts` (web), `src/events.ts` (bot, service),
   `Telemetry/Events.swift`, `telemetry/Events.kt`.
   Check: typecheck; a name or property that is not in the catalogue does not compile (TypeScript).

3. The core events MUST keep the names of `kit/core/watch/core-events.json` on every platform: `app_opened`,
   `page_viewed`, `signed_up`, `signed_in`, `checkout_started`, `purchase_completed`, `subscription_cancelled`,
   `feedback_sent`. The wrapper maps them to the names the server treats specially.
   Check: each wrapper's contract test compares its list with that file.
   A product that already sends a core fact under another name keeps that name (a rename splits its history) and
   lists it once in the hub's product facts (`events`); the hub's Analytics tab reads the core name, those names and
   the common names of other conventions (`services/hub/server/src/event-aliases.ts`). Never send a second event for it.
   Money facts outside the core list use one name fleet-wide, sent by the payment webhook: `subscription_renewed`
   (a paid renewal), `purchase_refunded` (a refund), both with `order_id`, `amount_cents`, `currency`.

4. Event names MUST be `object_action`, past tense, snake_case (`export_finished`); properties are short codes
   and numbers. An event answers a product question: no event per click, render or timer tick.

5. Properties MUST NOT hold personal data or free text typed by a user (email, name, phone, address, message,
   prompt, query). The wrapper drops the keys listed in `core-events.json` and any value holding an email
   address, from event properties and person properties alike (`identify`, `setPersonProperties`, `$set`). Free text goes only in a report (`core/feedback` -> `services/feedback`); a signal (thumbs, cancel or
   paywall reason, correction) is a watch event with short codes. No product stores feedback itself. Free text and
   email conversations with users (support mail to `team@<domain>`, replies, "fixed" notices) live in the feedback
   service as report threads, not in a product, a mailbox script or watch. Session
   replay, when a product turns it on, masks text, inputs and images by default. Each template has an opt-out switch; the browser honours Do Not Track.

6. Identity: an anonymous id before sign-in; `identifyUser(userId)` on sign-in, which links the anonymous
   history; `resetUser()` on sign-out. `userId` MUST be the server's user id on every platform, and
   server-side events carry it. System events with no visitor behind them (webhooks, cron runs, collectors) MUST
   carry `is_internal` themselves: `true` for our own or test traffic (cron, collectors, a test-mode webhook),
   `false` otherwise, so a real-users filter never has to guess from a missing value.

7. Each layer MUST have exactly one capture point for errors nobody handled, and no error may be swallowed:
   server (unhandled errors of requests, scheduled runs and queues), browser (window errors, unhandled
   rejections, the error boundary, server rendering), bot and service (per command or job, the process-level
   handlers, a flush at shutdown), native apps (crash and hang capture, one top-level handler for the rest).
   A `catch` that does not rethrow MUST call `captureHandled(error, { where })`; `withCapture` wraps a new
   entry point. Every error carries release, environment, platform, product id and the anonymous or user id.

8. A release MUST upload what makes stack traces readable (source maps, dSYMs, R8 mapping) as a named step of
   the pack's release script. A real release without upload credentials MUST fail; `--dry-run` skips the step.
   Source maps go through the one shared uploader (`watch sourcemaps upload <dir> --release R`, `@kit/watch/bundle`):
   one request per release, retried, verified. A failed map upload MUST NOT stop the release: it is a warning, the
   maps wait in the pending queue (`watch sourcemaps pending --flush`, hourly on a host timer) and the host's
   `sourcemaps-hooks.d` tell the owner until the queue is empty again.

9. Product code MUST import telemetry only from its package's seam file (`lib/telemetry.ts`,
   `src/telemetry.ts`, `Telemetry.swift`, `Telemetry.kt`). Swapping the service means rewriting those files.

10. Machine events are written by deterministic code, never an agent, and carry a stable `uuid` so a retry is one
    event. `autopilot.run`: one per finished run, sent by the production runner's outbox to the product's
    project, `distinct_id` = job, `uuid` derived from `run_id`, `release` = released version; props `run_id,
    product, job, kind, result (ok|needs_you|failed|skipped|abandoned), outcome, action, summary (<= 300 chars),
    cost_usd, turns, tokens, pr_url, commit, release, duration_s, host, model`. The hub's Runs page and
    "decisions waiting" read only these events.
    Check: `bun test kit/core/autopilot` (`one watch event per run_id after retries`).

11. Every link a product places outside itself MUST carry a channel tag (`utm_source`, `utm_medium`,
    `utm_campaign`, optional `utm_content`; lowercase short codes, convention in the skill `kit-tracking`), best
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

12. Search numbers (Search Console, Bing Webmaster) MUST reach watch as `metric` events from a deterministic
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

13. Browser telemetry SHOULD go through the product's own domain (first-party ingest), so content blockers that
    drop requests to a telemetry host do not hide visitors: the page's SDK host is `<site>/k` (website Worker) or
    `<api>/k` (the app), and that server forwards `POST /k/v1/batch|traces` to the ingest host (`kit/core/watch/js/
    kit/proxy.ts`, `ingestProxyResponse`; any server: `Request` -> `Response`). The forward keeps geo and our own
    infrastructure marking by sending the visitor's address and geo in `x-watch-client-*` under a shared secret
    (`WATCH_PROXY_SECRET`, held by the product's servers and by watch); watch honours those headers only with the
    secret and never a bare `X-Forwarded-For`, and stores no address. No cookies are forwarded either way, CORS is
    same-origin plus the product's own origins, bodies stop at 10 MB. Without the secret the path answers 503, so
    turn it on (`WATCH_PROXY` = `1` in the production vars) only after setting the secret on both sides.
    Why: ad blockers' telemetry lists match hosts; a first-party path keeps the numbers whole.
    Check: `kit/core/watch/js/proxy.test.ts`, the web pack's `ingest-proxy` test, watch `envclass.test.ts`.

14. The kit CLI on a buyer's machine sends usage events only after its person said yes, never by default: a kit
    offers them with `telemetry` in `kit.json` (`url`, `licenceLink`), `kit init` asks once on a terminal (default
    no; an agent gets the question to relay), and `kit telemetry on|off|status` is the switch, kept in
    `~/.config/kit/telemetry.json` with a random install id. Only the events in `core/cli/src/telemetry.ts`
    (`kit_installed`, `kit_install_failed`, `autopilot_first_run_completed|failed`, `kit_update_applied|failed`,
    `kit_telemetry_opted_in`) with version, OS family, step and error code leave the machine; never code, paths,
    product names, content or keys. The licence is linked only by a keyed hash and only when the agreed wording
    says so. `KIT_TELEMETRY=0` or `DO_NOT_TRACK=1` stops it. A seller's docs MUST state exactly this.
    Why: activation and failed installs are invisible otherwise; trust needs an explicit, revocable yes.
    Check: `bun test kit/core/cli/telemetry.test.ts`.

Native packs: the first release-build launch claims once (`InstallAttribution` in the iOS and macOS `Telemetry`
module and Android `telemetry/InstallAttribution.kt`, off while `ATTRIBUTION_API_URL` is empty or usage sharing is
off) and sets the touch as store attributes (RevenueCat media source, campaign, ad group, keyword + raw values).
Not built: first touch in the bot and service templates;
a check that every catalogue event is emitted; a compile-time tie between the Swift/Kotlin and the
TypeScript catalogues; consent banners (a product adds them on top of the opt-out switch).
