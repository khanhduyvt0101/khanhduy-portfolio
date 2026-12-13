# Android pack (one Apple Silicon Mac, JDK 21, Gradle 9.9.0, AGP 9.5.1, SDK 37.0)

On a rendered product: wrapper generated; `unit.ts app` (5 JVM tests), the KitWatch contract test (4 tests, also from `core/watch/kotlin` as its own Gradle project), `TelemetryRuleTest` on debug (no key even with `WATCH_KEY` set) and on release (`production`; sends only with key and host), debug and test APKs, an R8 release bundle signed with a throwaway key, one headless API 37 emulator smoke pass, `gate fast` and `gate full`
