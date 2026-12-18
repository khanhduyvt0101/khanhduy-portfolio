# watch

The watch SDKs (errors, product events, logs, feedback, cron check-ins), vendored as source, plus one small kit
entry per runtime so every product starts watch the same way.

| Module | Runtime | Read |
|---|---|---|
| `watch/js` | Cloudflare Workers, browser, Bun/Node | `js/README.md` |
| `watch/swift` | iOS, macOS | `swift/README.md` |
| `watch/kotlin` | Android | `kotlin/README.md` |
| `watch/python` | Python services and scripts | `python/README.md` |

- Source: this repository. The SDKs here are what products receive; the server they send to is `services/watch`.
  `UPSTREAM.json` records the SDK versions and a sha256 per verbatim file.
- After an intended SDK change in the kit: `bun core/watch/sync.ts` rewrites the record; `bun run verify:vendored`
  (or `bun core/watch/sync.ts --check`) fails on any file that differs from it. `js/types/` are the declarations
  of `js/src`: regenerate them with the TypeScript compiler when `js/src` changes its public types.
- Verbatim (do not edit, `biome.json` here keeps formatters away): `js/src`, `js/types` (generated),
  `swift/Sources/Watch`, `kotlin/watch-android*`, `python/watch`, every `README.upstream.md` and
  `THIRD_PARTY_NOTICES.md`. Not included: SDK unit tests, e2e harnesses, examples, build outputs, Gradle wrapper.
- Kit-written: `js/kit`, `swift/Sources/KitWatch`, `kotlin/kit`, `python/watch_kit`, the contract tests, the READMEs.
- All runtimes share one config shape: product id (fleet id), ingest key, host, release, environment, service.
  Production only: a wrapper sends with `environment = production` + key + host and is a no-op otherwise (a missing
  or unknown environment, a test runner, a debug build); nothing throws. Rules: `docs/standards/tracking.md`.
- Not in the kit entries, by decision: a per-call `service`, a tracer, a log sink, user scopes, lazy import of the
  browser SDK, a visitor-id bootstrap. A product that needs one keeps its own thin seam on top of the kit entry.
- `core-events.json`: the core event names (friendly -> wire), their layer and properties (`core`), the machine event
  names (`machine`: runners, collectors, webhook bookkeeping, never user activity) and the blocked property keys.
  Every wrapper mirrors the names (`track`, `identifyUser`, `captureHandled`) and its contract test compares the two.
- `events.schema.json` + `catalogue.ts` (`validateCatalogue`): the format of a product's `telemetry/events.json`
  and its check (no dependencies). `ignore-defaults.json`: browser noise every wrapper drops. Store labels and the
  privacy-page paragraph: `docs/privacy-labels.md`.
- No default host anywhere: every SDK needs the ingest host of your own watch server (`WATCH_HOST`), and every
  kit entry passes it explicitly and stays off without one (asserted in each contract test).
