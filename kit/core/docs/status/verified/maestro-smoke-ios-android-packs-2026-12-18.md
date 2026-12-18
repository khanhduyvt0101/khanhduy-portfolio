# Maestro smoke in the ios and android packs (2026-12-18, Maestro 2.14.0, an Apple-silicon Mac build host, product `kitdemo`)

Rendered product (`kit init product --platforms ios,android`), each platform's `maestro` step (gate `extended`) as ONE
buildq job asking caps `maestro` + `sim` / `android-emulator`, run 3 times in a row in that job: iOS
`scripts/maestro.sh` (build-for-testing reused, iPhone 17 Simulator iOS 27.3, `-uiTest` fake store: upgrade, buy,
settings feedback row) 62 s / 39 s / 32 s, job jbe667368f0c093b3; Android `bun scripts/maestro.ts` (debug APK + API
37 emulator in parallel, add an item, see it) 89 s / 22 s / 27 s, job j26578cbf8ba34c21. All passed on the first
attempt (no retry). Found on the way: the android template's two included builds were both named `android`
(feedback-native + mobile) and Gradle refused the build; the mobile one is now `kit-mobile`.
