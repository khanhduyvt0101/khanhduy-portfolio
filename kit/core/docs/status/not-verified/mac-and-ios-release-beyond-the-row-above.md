# mac and ios release, beyond the row above

signing with a real Developer ID or distribution identity (only
ad-hoc ran), `release.sh --dry-run` passing (it rightly refuses the ad-hoc identity), notarization (submit, wait,
staple), the DMG opened on another Mac, `publish.sh`, a Sparkle update from a published feed, a signed iOS archive
with export, the App Store Connect upload, TestFlight processing (`asc-wait.ts`), the `extended` device matrix,
and a dSYM upload from a real archive to a real watch (the ios symbol step is the same script as mac's).
