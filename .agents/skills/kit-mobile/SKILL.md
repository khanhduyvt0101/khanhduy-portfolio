---
name: kit-mobile
description: Use when adding billing, restore, deletion or minVersion to an app.
---

# kit-mobile

Use when an iOS or Android app adds or changes purchases, restore, the purchase disclosure, account deletion, the
shared telemetry events or the update gate. Rules: `kit/core/docs/standards/appcore.md` rule 19 and
`kit/core/mobile/README.md` (the contracts). Paywall, onboarding and settings screens stay in the app.

## 1. Wire the shared modules

- iOS: local path package `kit/core/mobile/ios/KitMobile` (XcodeGen `packages: KitMobile: path: ../../kit/core/mobile/ios/KitMobile`),
  link only the products you use (`KitBilling`, `KitLegal`, `KitAccount`, `KitTelemetry`, `KitMinVersion`).
- Android: the template's `settings.gradle.kts` includes the build; `implementation("kit.mobile:kitmobile")`, plus
  `kit.mobile:kitmobile-play` for Play Billing. A product that includes modules by `projectDir` adds
  `include(":kitmobile")` with `projectDir = file("<repo>/kit/core/mobile/android/kitmobile")`.
- Module from the pin (`kit.fromPin` lists `mobile/ios`/`mobile/android`, docs/ARCHITECTURE.md "Modules from the
  pin"): no copy under `kit/core`; XcodeGen `path: ../../.kit/pin/core/mobile/ios/KitMobile`. Gradle refuses a read-only
  `projectDir` ("can't be written to"): the build script copies the revision's `core/watch` + `core/mobile/android`
  once per revision to `$BUILD_ROOT/kit-pin/<sha>` (tmp dir + mv, keep 3) and exports `KIT_PIN_GRADLE`;
  settings.gradle.kts uses `file((System.getenv("KIT_PIN_GRADLE") ?: "../../.kit/pin") + "/core/mobile/android/kitmobile")`.
  Copy `core/watch` whole: the Kotlin contract test reads `../../core-events.json`. Name the pin path in the native
  gate steps' inputs as `.kit/pin`; `swift test` of a pinned package needs `--scratch-path`.
- Telemetry: implement `TelemetrySink` once on top of the app's telemetry client and pass `KitTelemetry(sink)`.
  Keep existing event names the app already sends: a rename breaks funnels.

## 2. Billing

1. One `EntitlementRules(productIDs:, lifetimeIDs:)` from the app's plan table. Product ids never change.
2. RevenueCat app: RevenueCat decides; on its failure (or a purchase error after the store may have charged) read
   `StoreKitBilling.currentAccess` / `PlayBilling.access` and grant when it says so. Never let the fallback revoke.
3. Store-only app: buy with `StoreKitBilling.purchase` / Play's launch flow, then `acknowledgeOwned` on Play;
   listen with `StoreKitBilling.listen(finish: { true })`.
4. Restore = `StoreKitBilling.restore()` then `currentAccess`; Play has no restore call: `PlayBilling.access`.
5. Test upgrades against existing local state: a test that decodes the stored tester list (and any other stored
   entitlement state) written by the shipped build.

## 3. Disclosure, deletion, minVersion

- `PurchaseDisclosure` under every purchase button: the plan's renewal text (the app's words), Terms, Privacy and
  Restore. Pass localized labels.
- `DeleteAccountRow(AccountDeletion(perform:))` in settings when the app creates accounts or keeps server data;
  `perform` deletes server data and local data and is idempotent.
- `minVersionGate(gate, storeURL:)` / `MinVersionGated(gate, storeUrl)` at the root; `isStoreInstall` false for
  debug, TestFlight, internal sharing and sideloaded builds. The server answers the config from a static file or
  route; raise `minVersion` only after the fixed version is live in the store.

## 4. Gates

Native builds and unit suites never run in `gate:fast`. `gate:full` runs the app's unit suite, one smoke per
platform and `core:mobile` (the module's own tests, only when `kit/core/mobile/**` changed). A failed suite is
retried at most once, in place; a pass on the retry is recorded in `flaky-tests.txt` (skill `kit-testing`).
iOS purchase tests against a StoreKit configuration cannot run in the package's Mac tests (no app host): they
need an app-hosted Simulator test target the product owns, outside `fast`/`full` (iOS pack README, "StoreKit
configuration tests need an app-hosted target").

## Stop and ask

Before changing a shipped product id, the entitlement rule, the stored tester-list format, or raising a live
`minVersion`.
