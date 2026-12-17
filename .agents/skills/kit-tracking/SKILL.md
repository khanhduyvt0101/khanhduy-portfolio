---
name: kit-tracking
description: Use when adding events, error capture or telemetry.
---

# kit-tracking

Use when you add a feature (it needs an event), add an entry point (it needs error capture), touch sign-in or
sign-out, cut a release, or replace the telemetry service. The rules are stated once in
`kit/core/docs/standards/tracking.md`; this is the procedure. Wrapper APIs: `kit/core/watch/<runtime>/README.md`.

## 1. Production only

Nothing is sent outside production; you do not add environment checks. What you need to know:

- The wrapper decides from the explicit `environment` config value. In `development` it prints
  `[watch off] event <name>` and `[watch off] error at <where>` locally: that is how you see what would be sent.
- In tests, point the wrapper at a local fake ingest on a loopback address with `environment: "production"` and
  assert on the recorded items (each pack's flow test does this). A test never reaches a real ingest.
- Never put the ingest key in a non-production or debug config. `bun run kit doctor` reports it
  (`watch-key-nonprod`).
- Escape hatch, only to test the pipeline end to end from a non-production environment: set `KIT_WATCH_FORCE`
  to the id of a separate non-production project and `KIT_WATCH_FORCE_KEY` to that project's key. It is refused
  in production and with the production key. Remove both when done.

## 2. Add an event

1. Decide the question the event answers. No question, no event.
2. Add it to the product catalogue first, with typed properties:
   web `packages/util/lib/events.ts`; bot or service `src/events.ts`; iOS and macOS `Telemetry/Events.swift`;
   Android `telemetry/Events.kt`. Use the same name on every platform.
3. Name: `object_action`, past tense, snake_case: `export_finished`, `invite_sent`. Not `clickExport`,
   `export`, `Export Finished`.
4. Call `track("export_finished", { format: "pdf", pages: 3 })` from the package's telemetry seam file, at the
   place where the thing has really happened (after the write succeeded, on the server when the server knows).
5. Run the package typecheck. A wrong name or property fails there.

Core events (`app_opened`, `page_viewed`, `signed_up`, `signed_in`, `checkout_started`, `purchase_completed`,
`subscription_cancelled`, `feedback_sent`) already exist and are emitted by the templates: do not rename them,
do not add a second event for the same fact.

Feedback signals (thumbs, cancel or paywall reason, corrections) are watch events (`feedback()` of the wrapper,
or the signal route of `kit/core/feedback`). A bug report or idea is not an event: it goes to the feedback
service (`kit-wire-services` step 6).

## 2b. Kit CLI usage events (buyer machines)

Opt-in only (`tracking.md` rule 14): offer them with `telemetry: { url, licenceLink? }` in the kit copy's
`kit.json`; never send without the person's yes (`kit init` question, `kit telemetry on`). Add an event only to
`TELEMETRY_EVENTS` in `core/cli/src/telemetry.ts` with its allowed property names (codes and counts), then update the
seller's FAQ and privacy page wording in the same release. Check: `bun test kit/core/cli/telemetry.test.ts`.

## 3. What not to track

- Personal data or anything a user typed: email, name, phone, address, message, prompt, search text. The
  wrapper drops known keys, but do not rely on it: send a code or a count instead (`reason: "too_expensive"`,
  `length: 240`).
- Every click, hover, render or poll tick. Page views and (in the browser) clicks are captured automatically.
- Values with no bound in a name or as a property key: ids, URLs with ids, timestamps.
- The same fact from two layers. Pick the layer that knows it happened (payments: the server webhook).

## 4. Identity

Call `identifyUser(userId)` once the user is known and `resetUser()` on sign-out, both from the seam file.
`userId` is the server's user id, the same on every platform. Server code passes the user id as the last argument
of `track`, or calls `identifyUser` at the start of the request.

## 5. Wrap a new entry point

Each layer has one capture point for unhandled errors (server handler, scheduled or queue handler, error
boundary, command dispatcher, job runner, app start). When you add an entry point that the existing point does
not cover (a new queue consumer, a background task, a new process):

- wrap it: `withCapture({ where: "import_job" }, () => run())` reports the error once and rethrows;
- in a `catch` that recovers, call `captureHandled(error, { where: "import_job", step: "parse" })`. An empty
  `catch` needs a comment saying why nothing is lost.

`where` is a short stable code. Release, environment, platform, product and user are added by the wrapper.

## 6. Check that an event or error arrives

1. Locally: run in development and read the `[watch off]` lines, or run the pack's flow test.
2. After a production release: read the product's project in the telemetry service through its read API (the
   project id is the product id): look for the event name or the error for the new release. Check the service's
   current docs or its CLI help for how to query; do not guess a command.
3. Nothing there: check that the production config has key and host, that `environment` is `production`, and
   (browser) that the page origin is one of the configured production origins.

## 7. Symbols and source maps after a release

The pack's release script has a named upload step (source maps for web, dSYMs for iOS and macOS, the R8
mapping for Android). It stops a real release when the upload credentials are missing and is skipped in
`--dry-run`. An upload that fails after its retries does not stop the release (web: it is in the deploy log's
`sourceMaps` and a watch warning of the release). To verify: trigger or find one production error of the new release and open it through the read
API; its frames must show source file names and line numbers, not minified or hex frames. If they do not,
re-run the upload step for that release id before touching the code.

## 8. Swap the telemetry service

Product code imports telemetry only from the seam files:

| Pack | Seam |
|---|---|
| web | `packages/server/lib/telemetry.ts`, `packages/website/lib/telemetry.ts`, `workers/app.ts`, `app/entry.server.tsx` |
| discord, service | `src/telemetry.ts` |
| ios, mac | `Sources/Telemetry/Telemetry.swift` |
| android | `telemetry/Telemetry.kt` |

Reimplement the exports of those files (`track`, `identifyUser`, `resetUser`, `captureHandled`, `withCapture`,
start and flush) on the new service, keep the production-only rule and the catalogue, move the upload step of
the release script, and record the swap in `.kit/customizations.md` (skill `kit-stack`).

## 9. Channels: UTM tags, `/go` links, first touch

Every link to the product that you place outside it carries a tag, so the growth review can count people per
channel (`tracking.md` rule 11). All values lowercase, short codes:

| Parameter | Value |
|---|---|
| `utm_source` | where the link sits: `youtube`, `instagram`, `x`, `reddit`, `hn`, `producthunt`, `newsletter`, ... |
| `utm_medium` | `social` (posts), `social_profile` (bio and profile links), `social_reply` (replies), `email`, `referral` (directories, listings), `paid` (ads) |
| `utm_campaign` | the pipeline or purpose: `launch`, `bio`, `directory`, `comments`, `<format>` |
| `utm_content` | post or variant id when known |

1. Prefer the tracked link `https://<domain>/go/<source>/<campaign>[/<content>][?to=/page&utm_medium=...]`
   (web pack, `app/routes/go.ts`): it redirects to the page with the UTM tags, and only to a page of this site, and
   sets the HttpOnly touch cookies on the same response. A custom site mounts `attributionResponse` of
   `kit/core/attribution` (both `/go` and `/touch`; Node adapter `src/node.ts`) instead of porting the routes.
   A short code `/go/<code>` (one lowercase word, not a channel like `yt`) is tagged by the handler itself
   (`utm_source=video`, `utm_content`/`ref` = code, `codes.campaign` option) and every click sends `link_clicked`.
2. Test traffic uses `utm_source=qa-test`: the growth funnel and the real-users filter drop it.
3. Store buttons: Apple `ct=<source>-<campaign>` (with the team's provider token `pt`), Google Play
   `&referrer=utm_source%3D...`. Installs from a store lose the web tag otherwise.
4. Nothing to add for sign-up and purchase: the web pack keeps the first and the last touch in first-party
   cookies (only while tracking is allowed), stores them on the user and the order (server table `attribution`)
   and puts `first_touch_<field>` / `last_touch_<field>` (channel, medium, campaign, content = post id, term, ref,
   referrer, landing, click, go, at) on `signed_up`, `checkout_started`, `purchase_completed` (+ `time_to_buy_s`)
   and `install_attributed`. A product with its own sign-up or checkout spreads `touchProps(readTouches(<cookie
   header>))` into the event and `touchMetadata(...)` into the payment metadata (`util/lib/attribution.ts`); with
   Stripe, `client_reference_id` = user id and the same metadata keys. Post id: put it in `utm_content`
   (`/go/<channel>/<campaign>/<post id>`); posting tools build that link with `goLink(site, {channel, campaign,
   postId})`. The touch cookies are set by the site's own Worker (`POST /touch`, HttpOnly, 90 days even on Safari);
   opting out calls `DELETE /touch`.
   Every auth, OAuth and checkout redirect carries the touch, because the browser that comes back may have no
   cookies (mail link opened elsewhere, in-app browser): the web pack does it for Better Auth (`authWithTouch`,
   server `lib/attribution.ts`: magic link and OAuth `callbackURL` get `kt`, the return restores missing cookies and
   `signed_up` / `signed_in` use `mergeTouches(cookies, carried)`) and for checkout (`success_url` with `kt`, website
   `carryResponse`). A product with its own auth, OAuth install or checkout MUST do the same with the core helpers:
   `withTouchState` / `splitTouchState` (OAuth `state`; verify the returned state exactly as before),
   `withTouchParam` / `touchesFromUrl` (callback, success and deep-link URLs), `mergeTouches`,
   `restoreTouchCookies`; Python services use the same wire format. The carried touch is attribution only, never auth.
5. Apps: website download and Play links go through `handoffLink` (website `lib/api.ts`); the app's first launch
   posts `{install_id, platform, distinct_id, handoff?, install_referrer?, adservices_token?}` to
   `/api/attribution/claim` and sends `x-install-id` on its sign-up request, so the account inherits the touch.
   Store purchases: set the touch as the billing SDK's attribution attributes (media source = channel, campaign,
   ad group = content, keyword = term).
6. Search numbers: set `autopilot.search: { schedule: "daily 04:20" }` in kit.config.ts (a no-agent entry running
   `bun kit/core/autopilot/scripts/search.ts collect`; `command` puts a credential wrapper in front) and reinstall
   the host schedule; the runner's env file carries the variables of rule 12 in `tracking.md`. Check once with
   `--dry-run`, then find `metric` and `search_row` events in watch and the `search` section of
   `kit context --job blog`. A product whose release is its own command (not the web pack's deploy script) sets
   `autopilot.search.submit` to `search.ts submit --site https://<domain>` (same wrapper): the runner runs it
   after each verified release. A web
   product sets `INDEXNOW_KEY` in the website's production vars so each release submits changed URLs.
7. Verify: open a tagged link in a fresh browser profile, sign up, then find `signed_up` with
   `first_touch_channel` and `last_touch_channel` in the product's project through the read API; after a sandbox
   purchase the order's `attribution` row and `purchase_completed` carry the same touches.
