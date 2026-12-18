---
name: kit-tracking
description: Use when adding events, error capture or telemetry.
---

# kit-tracking

Use when you add a feature (it needs an event), add an entry point (it needs error capture), touch sign-in,
sign-out or payments, turn on session replay, cut a release, or replace the telemetry service. Rules:
`kit/core/docs/standards/tracking.md`; wrapper APIs: `kit/core/watch/<runtime>/README.md`. Links, `/go` and
touches: skill `kit-attribution`.

## 1. Always on, no consent prompt; production only

- Web and app tracking, cookies and (web) session replay are on for everyone from the first visit, in every
  region. Never add a cookie or consent banner, an accept dialog or a region switch. The off switches are
  self-serve only: Global Privacy Control, Do Not Track, the template's opt-out switch (`setTrackingAllowed(false)`,
  the settings usage switch in native apps), the user's own blocker. The kit entry reads them before it stores
  anything; errors still arrive without a stored id. Do not re-implement this in product code.
- The product's privacy page carries the telemetry paragraph and, with replay, the replay paragraph marked
  `data-privacy="replay"` (`kit/core/docs/privacy-labels.md`). Store forms and `PrivacyInfo.xcprivacy`: same table.
- Not covered: the kit CLI, editor extensions and a local (stdio) MCP server stay opt-in, default off; their install
  id exists only after the person says yes; `DO_NOT_TRACK` and the platform switch win (`tracking.md` rule 14).
- Nothing is sent outside production; you add no environment checks. In `development` the wrapper prints
  `[watch off] event <name>` / `[watch off] error at <where>`. Tests point the wrapper at a local fake ingest
  (loopback host, `environment: "production"`) and assert on what it recorded; a test never reaches a real ingest.
- Never put the ingest key in a non-production config (`bun run kit doctor`: `watch-key-nonprod`). Pipeline test
  from a non-production environment only: `KIT_WATCH_FORCE` = id of a separate project + `KIT_WATCH_FORCE_KEY`;
  refused in production; remove both when done.

## 2. Add an event

1. Decide the question the event answers. No question, no event.
2. Add it to the product catalogue first: `telemetry/events.json` (`kit/core/watch/events.schema.json`: `q`,
   `layer`, `props`, `since`), then `kit events gen` (TS) and `kit events check` (rules, release diff, ratchet), and the typed
   catalogue of the package until the product moves fully: web `packages/util/lib/events.ts`, bot or service
   `src/events.ts`, iOS and macOS `Telemetry/Events.swift`, Android `telemetry/Events.kt`. Same name everywhere.
3. Name: `object_action`, past tense, snake_case, no dots: `export_finished`. Props: snake_case codes, numbers,
   booleans; at most 12; units in the key (`_cents`, `_s`, `_count`); money = integer `amount_cents` + `currency`.
4. Call `track("export_finished", { format: "pdf", pages: 3 })` from the package's seam file, where the thing
   really happened (after the write succeeded, on the server when the server knows).
5. Run the package typecheck. A wrong name or property fails there.

Core events (`core-events.json`: layer and required props per event) are emitted by the templates; never rename
them or add a second event for the same fact. Never change an event's meaning or a prop's type: make a new event
and mark the old one `deprecated`. Old names are repaired at ingest through the catalogue's `legacy` block.

Money: only the payment webhook sends `purchase_completed` (first payment only, `kind`), `subscription_renewed`
(later periods), `purchase_refunded` (full or partial, this refund's amount), each once, with `order_id`,
`amount_cents`, `currency` and the 4th `track` argument `await moneyUuid(product.id, "stripe", fact, <invoice,
charge or refund id>)` (Worker and Node seams). Never key it by the delivery id. Test-mode events: `is_internal`.

Feedback signals (thumbs, cancel or paywall reason, corrections) are watch events (`feedback()`). A bug report or
idea goes to the feedback service (`kit-wire-services` step 6).

Kit CLI usage events (buyer machines): add only to `TELEMETRY_EVENTS` in `host/cli/src/telemetry.ts` (codes and
counts), update the seller's FAQ and privacy wording in the same release; `bun test kit/core/cli/telemetry.test.ts`.

## 3. What not to track

- Personal data or anything a user typed (email, name, phone, address, message, prompt, search text): send a code
  or a count (`reason: "too_expensive"`, `length: 240`). The wrapper drops known keys; do not rely on it.
- Every click, hover, render or poll tick (page views and browser clicks are automatic); unbounded values (ids,
  URLs with ids, timestamps) in names or keys; the same fact from two layers (payments: the webhook).
- Machine events (runners, collectors, webhook bookkeeping) carry `is_internal: true` and a stable `uuid`; their
  names go in the catalogue's `machine` list, never in a client package.

## 4. Identity

`identifyUser(userId)` once the user is known, `resetUser()` on sign-out, both from the seam. `userId` is the
server's user id on every platform. Server code passes it as `track`'s 3rd argument or calls `identifyUser` at the
start of the request. Never send a username, handle, shop name or email as an id.

## 5. Session replay (every platform)

On in every app with no prompt: web, iOS, macOS, Android, Windows/Linux desktop and extension pages. Default profile
`open` (the fleet rule: password, one-time-code and card fields and marked views masked) on every SDK and wrapper:
web `replay: true`, Swift/Kotlin/desktop `KitWatchConfig` without `replayProfile`. Name `mask-all` (text, inputs,
images masked) only for a stricter app: web `{ profile: "mask-all" }`, Swift `.maskAll`, Kotlin
`ReplayProfile.MASK_ALL`, desktop `"mask-all"`.
Desktop windows call `KitWatch.attachReplay(window)` once shown (the layer template does). A product may only
tighten: web `data-watch-mask` / `data-watch-block`, native `watchReplayMask` / `.watchReplayMask()`, desktop an
accessible description holding `watch-mask`; always on other people's content and uploads. Password, one-time-code
and card fields are masked in both profiles. Never the raw SDK, never in extension content scripts, embeds or editor
extensions.
Ship with the disclosure (`kit/core/docs/privacy-labels.md`): the privacy page replay paragraph for that platform,
the store labels, and in Apple apps the onboarding line. Volume: sample 1.0; only when the project's replay budget
issue opens, halve `replaySampleRate` in the seam. Check after a release: `watch replay <session> -p <product>
--agent` shows frames, and an error of that session links to it (`watch issue <ID> --agent`, "Replay").

## 6. Wrap a new entry point

Each layer has one capture point for unhandled errors (server handler, scheduled or queue handler, error boundary,
command dispatcher, job runner, app start). A new entry point it does not cover: `withCapture({ where:
"import_job" }, () => run())` (reports once, rethrows); a recovering `catch`: `captureHandled(error, { where:
"import_job", step: "parse" })`. An empty `catch` needs a comment saying why nothing is lost. `where` is a short
stable code; no ids or user data in error messages (put them in tags). Never send a `$exception` event.

## 7. Releases: id, symbols, proof

- Release id: `<product>-<unit>@<12-char sha>` for deployed units, `<product>-<unit>@<semver>+<build>` for store or
  installed builds (`releaseId` / `releaseProblem` in `kit/core/watch/js/kit/config.ts`). Compute it once in the
  release script (`KIT_RELEASE`) and pass the same value to the SDK config and the symbol upload. A production
  deploy with a blank, `dev`, `unknown` or malformed id stops before building.
- The pack's release script uploads source maps (web), dSYMs (iOS, macOS) or the R8 mapping (Android) as a named
  step; missing credentials stop a real release, `--dry-run` skips it, a failed upload only warns (deploy log
  `sourceMaps`, a watch release warning) and heals from the pending queue.
- After a production release: read the product's project through the telemetry service's read API (project id =
  product id; check its docs or CLI help, never guess a command): find the new event, and one error of the new
  release whose frames show source files and lines. Minified or hex frames: re-run the upload step for that
  release id before touching code. Nothing arrives: check key and host in the production config, `environment` is
  `production`, and (browser) the page origin is a configured production origin.

## 8. Swap the telemetry service

Product code imports telemetry only from the pack seam files; reimplement their exports on the new service, keep
the rules above and record the swap: `references/swap-service.md`.

## 9. Channels

Channel attribution (UTM tags, `/go` links, first touch): `references/channel-attribution.md`.
