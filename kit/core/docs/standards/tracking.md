# Standard: tracking and errors

Applies to every product and platform. Knowing what users do and catching every error are the most important
parts of a product. The default service is watch; product code reaches it only through the seam files below, so
another service can replace it. The procedure is the skill `kit-tracking`; channels, attribution and search numbers
are `attribution.md` (skill `kit-attribution`); store labels and the privacy-page paragraph are
`kit/core/docs/privacy-labels.md`.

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
   typed `track`. The catalogue format for all packs is `telemetry/events.json` at the repo root
   (`kit/core/watch/events.schema.json`; `validateCatalogue` in `kit/core/watch/catalogue.ts`): `schema`, `product`,
   `funnel`, `activation` (one existing feature event that marks first value, never a second event for it),
   `active_events`, `events` (each with `q`, the question it answers: no question, no event; `layer`, `props`,
   `since`), `machine`, `legacy` (old wire names, repaired at ingest, never by renaming in code). Until a product
   moves to it, its typed catalogue stays: `util/lib/events.ts` (web), `src/events.ts` (bot, service),
   `Telemetry/Events.swift`, `telemetry/Events.kt`. An event name and the meaning or type of a property never
   change: a breaking change is a new event, the old one gets `deprecated` and leaves the code in the same change.
   Check: `kit events check` (gate step `kit:events` once the file exists): the schema rules, breaking changes
   since the last release tag (a removed or retyped property, a removed name that was not `deprecated`), and text
   scans with a ratchet in `telemetry/lint-baseline.json` (counts only go down): `track("…")` names not in the
   catalogue, third-party analytics SDK imports around the seam, Swift/Kotlin/Python enum names not in the
   catalogue. TS packages: `kit events gen` writes the checked-in `events.gen.ts` (names and property types for
   `track`), `kit events gen --check` fails when it is stale. Daily: `kit events audit --report` under
   `watch cron run` opens one `warning` issue `telemetry/unknown/<name>` (sent but not catalogued, not in `legacy`)
   or `telemetry/missing/<event>` (catalogued a full window ago, no event in the window; money events excluded) and
   resolves the ones no longer found.

3. The core events MUST keep the names of `kit/core/watch/core-events.json` on every platform: `app_opened`,
   `page_viewed`, `signed_up`, `signed_in`, `trial_started`, `checkout_started`, `purchase_completed`,
   `subscription_renewed`, `purchase_refunded`, `subscription_cancelled`, `subscription_ended`, `feedback_sent`.
   The file names each one's layer and required properties; the wrapper maps them to the names the server treats
   specially. Money facts are sent by the payment webhook and nothing else, once each: `purchase_completed` = the
   first payment only (also a trial's first paid period; `kind`: new, trial_conversion, one_time, upgrade, usage;
   usage-billed channels send one per provider settlement record), `subscription_renewed` = every later paid
   period, `purchase_refunded` = a full or partial refund (this refund's amount), all with `order_id`,
   `amount_cents`, `currency`, and the event `uuid` = `moneyUuid(product, provider, fact, provider transaction or
   refund id)`, never the delivery id, so a retried delivery is stored once. One payment that arrives as several
   provider events is sent from exactly one event type. Test-mode webhooks send `is_internal: true`. `signed_up` is
   sent once, on the committed first creation of the account, never on a retry, restore or import; an install that
   creates the account (OAuth install, bot added) sends `signed_up` with `method: "install"`.
   Check: each wrapper's contract test compares its list with that file; the web pack's webhook fixtures.
   A product that already sends a core fact under another name keeps that name until the telemetry service renames
   it at ingest (`legacy`), never a second event for it; the hub's Analytics tab reads the core name and the
   aliases of `services/hub/server/src/event-aliases.ts` until then.

4. Event names MUST be `object_action`, past tense, snake_case (`export_finished`), no dots (dotted names are
   machine events, rule 10). Properties: snake_case keys; values are short codes (64 characters at most, a list
   of codes where possible), numbers or booleans, never nested; at most 12 own properties (touch properties do not
   count); units in the key (`_cents`, `_s`, `_ms`, `_count`, `_bytes`); money is integer `amount_cents` plus an
   ISO `currency`. Context (product, release, environment, platform, service, session) comes from the wrapper only.
   An event answers a product question: no event per click, render or timer tick.

5. Properties MUST NOT hold personal data or free text typed by a user (email, name, phone, address, message,
   prompt, query). The wrapper drops the keys listed in `core-events.json` and any value holding an email
   address, from event properties and person properties alike (`identify`, `setPersonProperties`, `$set`). Free
   text goes only in a report (`core/feedback` -> `services/feedback`); a signal (thumbs, cancel or paywall reason,
   correction) is a watch event with short codes. No product stores feedback itself. Free text and email
   conversations with users (support mail to `team@<domain>`, replies, "fixed" notices) live in the feedback
   service as report threads, not in a product, a mailbox script or watch. No IP address is stored anywhere; no
   third-party cookie, no fingerprinting.

6. Identity: an anonymous id before sign-in; `identifyUser(userId)` on sign-in, which links the anonymous
   history; `resetUser()` on sign-out. `userId` MUST be the server's user id on every platform, and
   server-side events carry it. System events with no visitor behind them (webhooks, cron runs, collectors) MUST
   carry `is_internal` themselves: `true` for our own or test traffic (cron, collectors, a test-mode webhook),
   `false` otherwise, so a real-users filter never has to guess from a missing value.

7. Every request from a product's own client to its own API MUST carry the browser's anonymous id and session:
   the seam exports `watchHeaders()` (`x-watch-id`, `x-watch-session`; empty when opted out) and the one API client
   spreads it in (no fetch patching); the API's CORS allows both headers. The server wrapper (`withKitWatch`,
   `watchIdsFrom` on Node) labels that request's events and errors with them until a user is identified. They never
   merge persons: only an authenticated `identifyUser(userId, anonymousId)` does.
   Why: signed-out server events (sign-up, checkout) otherwise land on a different person than the visit.
   Check: the wrapper contract test (`core/watch/js/contract.test.ts`, "x-watch-id").
   Every single-page app root MUST sit inside the seam's `ErrorBoundary` (a framework route `ErrorBoundary` counts):
   a render error is reported once and a fallback is shown instead of a blank page.

8. A release MUST upload what makes stack traces readable (source maps, dSYMs, R8 mapping) as a named step of
   the pack's release script. A real release without upload credentials MUST fail; `--dry-run` skips the step.
   Source maps go through the one shared uploader (`watch sourcemaps upload <dir> --release R`, `@kit/watch/bundle`):
   one request per release, retried, verified. A failed map upload MUST NOT stop the release: it is a warning, the
   maps wait in the pending queue (`watch sourcemaps pending --flush`, hourly on a host timer) and the host's
   `sourcemaps-hooks.d` tell the owner until the queue is empty again.
   Beside it, a product with `telemetry/events.json` syncs its catalogue to the telemetry service:
   `watch catalogue sync -p <product> telemetry/events.json --release <release id>` (the product's ci token). A
   failed sync warns and never blocks. The hub's Analytics funnel, activation and old event names come from the
   synced catalogue (its `funnel`, `activation`, `legacy`); without one it keeps the core funnel and its aliases.

9. Product code MUST import telemetry only from its package's seam file, one name per runtime: `telemetry.ts`,
   `Telemetry.swift`, `Telemetry.kt`, `telemetry.py` (`lib/telemetry.ts`, `src/telemetry.ts` in the templates).
   The seam exports `track`, `identifyUser`, `resetUser`, `captureHandled`, `withCapture`, start and flush.
   Swapping the service means rewriting those files. Errors go only through the capture API (`captureHandled`,
   `withCapture`, the SDK's `captureException` in the seam); an event named `$exception` is forbidden.

10. Machine events are written by deterministic code, never an agent, carry `is_internal: true` and a stable
    `uuid` so a retry is one event, and never count as user activity. Their names are listed, never inferred from
    the shape: `machine` in `core-events.json` (runners, collectors, webhook bookkeeping such as `webhook_received`)
    plus the product catalogue's `machine`; the convention is `<system>.<object_action>`. `autopilot.run`: one per
    finished run, sent by the production runner's outbox to the product's project, `distinct_id` = job, `uuid`
    derived from `run_id`, `release` = released version; props `run_id, product, job, kind, result
    (ok|needs_you|failed|skipped|abandoned), outcome, action, summary (<= 300 chars), cost_usd, turns, tokens,
    pr_url, commit, release, duration_s, host, model`. The hub's Runs page and "decisions waiting" read only these.
    Check: `bun test kit/core/autopilot` (`one watch event per run_id after retries`).

11. Channel tags, `/go` links, first and last touch: `attribution.md` rule 1.

12. Search numbers and search health: `attribution.md` rule 2.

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
    `~/.config/kit/telemetry.json` with a random install id. Only the events in `host/cli/src/telemetry.ts`
    (`kit_installed`, `kit_install_failed`, `autopilot_first_run_completed|failed`, `kit_update_applied|failed`,
    `kit_telemetry_opted_in`) with version, OS family, step and error code leave the machine; never code, paths,
    product names, content or keys. The licence is linked only by a keyed hash and only when the agreed wording
    says so. `KIT_TELEMETRY=0` or `DO_NOT_TRACK=1` stops it. A seller's docs MUST state exactly this.
    Why: activation and failed installs are invisible otherwise; trust needs an explicit, revocable yes.
    Check: `bun test kit/core/cli/telemetry.test.ts`.
    Local tools are not covered by rule 15: the kit CLI, editor extensions and a local (stdio) MCP server stay
    opt-in, default off, and `DO_NOT_TRACK` or the platform's telemetry switch always wins.

15. Web and app tracking is always on, for everyone, with no consent banner or accept dialog (in every region):
    a persistent first-party id, events, attribution cookies and session replay (rule 17) from the first visit or
    launch. Each product's privacy page discloses what is tracked, session replay, retention and how to opt out
    (`kit/core/docs/privacy-labels.md`). The only off switches are self-serve: the browser's Global Privacy Control
    or Do Not Track, the opt-out switch every template has (`setTrackingAllowed(false)`, the settings usage switch in
    native apps), or the user's own blocker. A privacy signal is read before anything is stored and wins over an
    earlier opt-in: no stored id, no cookie, no event, no replay, no attribution cookie. Errors and crashes are still
    sent, without a stored id. Password, one-time-code and payment inputs are masked in every replay.
    Why: owner decision (the product needs the numbers; disclosure instead of a prompt); the browser signal is the
    user's own choice and must stop storage before it starts.
    Check: the browser contract test (`kit/core/watch/js/browser-privacy.test.ts`): on by default with no prompt;
    GPC, Do Not Track, a stored opt-out or the switch: no storage write, no cookie, no recorder, no event.

16. One release id per unit: `<product>-<unit>@<version>`, where `<unit>` is the package (`website`, `api`, `app`,
    `ios`, `android`, `mac`, `bot`, `mcp`, ...) and `<version>` is `<semver>+<build>` for store or installed
    artefacts and the 12-character git sha for continuously deployed units
    (`^[a-z0-9-]+@(\d+\.\d+\.\d+\+[0-9a-z.]+|[0-9a-f]{12})$`; `releaseId` and `releaseProblem` in
    `kit/core/watch/js/kit/config.ts`). The release script computes it once (`KIT_RELEASE`); the SDK config, the
    symbol upload and the release record read that one value. A production build or deploy with a blank, `dev`,
    `unknown` or non-matching release fails in the deploy check, not at runtime.
    Check: the wrapper contract test; each pack's flow test reports a release that matches.

17. Session replay runs on every platform: web, iOS, macOS, Android, Windows, Linux and the pages of a browser
    extension, always on with no prompt, through the kit wrapper (never the raw SDK), under a named profile set once
    per company: `open` (only password, one-time-code and card fields and `[data-watch-mask]` / `watchReplayMask`
    masked; the fleet rule, the default of every SDK and what `replay: true` or no profile means) or `mask-all` (text,
    inputs and images masked; named explicitly). A seam
    names its profile and may only tighten it; product selectors add to the profile, never replace it. Password,
    secure-entry, one-time-code and card fields are masked in both profiles on every platform; a desktop frame whose
    masks cannot be read from the accessibility tree is dropped, never sent unmasked. Content of other people or from
    uploads (inbox bodies, uploaded documents, third-party frames) carries `data-watch-block` (web) or
    `watchReplayMask` (native) in both profiles. Replay stops only on GPC, Do Not Track or the opt-out switch.
    Never in extension content scripts (they run on other sites' pages), embedded iframes or editor extensions.
    Native apps record screenshots (at most one per second, only on change, JPEG 0.3 at 1x) plus touches; every
    event and error of a session carries its session id, so an issue links to its replay.
    Disclosure, no banner: the privacy page paragraph (marker `data-privacy="replay"`), the store labels and, in
    Apple apps, one onboarding line naming the switch (App Review 2.5.14; wording and risk in
    `kit/core/docs/privacy-labels.md`).
    Volume: every session (sample 1.0); a project over its replay budget (`telemetry/replay-budget`) halves its
    seam's sample rate (1, 0.5, 0.25). Replays are kept 30 days (Kit default; the telemetry service's
    `WATCH_REPLAY_DAYS`).
    Check: `browser-privacy.test.ts` (profiles, markers), the Swift, Kotlin and JVM contract tests (replay on,
    open default, `mask-all` when named, `configure` only tightens, sensitive fields masked in `open`, unreadable
    desktop frame dropped).

18. User numbers count real people only: the telemetry service marks bots, our own and test traffic at ingest
    (`non_user`), every user count and hub card reads real users in production, team accounts get `is_internal` at
    sign-in, test traffic uses `utm_source=qa-test`. Release adoption divides real people in the release by real
    people in the window (no share above 100 %); "events without a release" is a defect only on user-facing units.

Not built: a consent-banner framework, a region switch, a replay vendor, an OpenTelemetry mandate, a log
sink, per-product dashboards, a compile-time tie between the Swift/Kotlin and the TypeScript catalogues.

## Verify a web telemetry migration

Removing an SDK from the repository does not remove a script injected by the CDN, hosting integration or tag
manager. After cutover, inspect the raw HTML responses from the deployed site on representative routes, including
any other hostname or cache variant that serves its own HTML. Search for the old script URL and inline loaders.
Compare with the origin or built HTML where available: a script present only in the public response may have been
added after the build.

In a clean browser profile without blockers, check Network on the first load and after navigating between routes.
Include requests sent during navigation and first-party collector paths, not just requests to known vendor domains.
Use the initiator and the destination to find a remaining loader; an absent script tag alone does not prove that the
old collector stopped. Remove the obsolete injection at its source, refresh affected caches if needed, and repeat
the check on the live response. Confirm the expected new ingest path and that the old loader and requests are gone.
