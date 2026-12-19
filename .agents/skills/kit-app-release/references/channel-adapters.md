# Store channel adapters (app-store, play, sparkle)

One adapter per store under `packs/channels/<id>/adapter.ts`, run with
`<publish|status|rollback> --dir <product> [--dry-run] [--json]`. The product's pack lists the channel
(`pack.json` `channels[]`); a product whose pack copy predates channels gets it from the kit's pack via the manifest.
A product's release command runs them through its Kit CLI: `bun kit/core/cli/src/main.ts channel <id> publish --dir .`
(`kit channel`), on the release host or in the signing job. With thin vendoring (`kit.vendor: "sdk"`) the adapters
come from the product's pinned Kit revision; the thin copy keeps the library files and turns adapters the product does
not name or import into stubs that run `kit channel <id>` (importing a stub throws: name the path to keep it); a fully
vendored product needs the `channels` module installed (`kit add modules channels`), which its CLI then runs.

| Adapter | Store | Rollback class | What `rollback` does | The way back for installs that updated |
|---|---|---|---|---|
| `app-store` | App Store Connect API (altool upload on the signing Mac) | rereview | for THIS version only: pauses its phased release / cancels its review; TestFlight: expires the build | fixed build + expedited review |
| `play` | Play Developer API | republish | halts the in-progress staged release | old code under a higher versionCode |
| `sparkle` | DMG or ZIP on S3/R2, optional `FEED_APPCAST_NAME` and `UPDATE_FEED_APPCAST_URL` | pointer | restore the sibling `.previous.xml` and verify public bytes. `SURequireSignedFeed` or `SPARKLE_SIGN_FEED=1` requires a valid feed signature | fix with a higher build (Sparkle never downgrades) |

Rules the adapters keep (keep them when a product script is folded in):

- `--dry-run` reads no network and no secret; run it first, every time. 0 valid, 4 invalid, 3 a human value missing.
- Build numbers and versionCodes are never static: before archiving, the release script asks the store
  (`kit channel app-store next-build`, `kit channel play next-version-code`: max(every number the store holds, `--counter`
  / KIT_BUILD_COUNTER) + 1, read-only) and passes the answer on (`--build` / KIT_BUILD_NUMBER, `--version-code` /
  KIT_VERSION_CODE). A resumed release keeps the number it already uploaded (provenance: tag or Watch release), never
  asks again. A committed number another version used ends in "raise the build number" at release time.
- Read before every write: an upload or submission found on the store is reused, never sent twice; reruns resume.
  Conflicts (another draft, a busy submission, another rollout in progress) are refused before the first write.
- A committed store change that the store may still review is `submitted` with a receipt, not `live`; `status`
  reports when it serves (Play commits, App Review, external TestFlight).
- A lost reply on the final step (submit, commit, appcast write) is looked up once: done = 0, not done = 5 with
  `restored == previous`, lookup failed = exit 1 (unknown). `kit release` holds an unknown; never retry it blindly.
- `$KIT_RESULT` carries the evidence `judge` wants (host/rollout/src/release-result.ts); test with `judge`.
- First submission of a new app, a draft-only Play app, rejected reviews and missing keys are exit 3 with the step.
- API base overrides (ASC_API_BASE, KIT_PLAY_API_BASE, token_uri) are accepted only for localhost (tests).
- Secrets stay files or host env (ASC_KEY_FILE, PLAY_SERVICE_ACCOUNT_JSON, KIT_SPARKLE_KEY_FILE, FEED_S3_*); the
  adapters never print them or put them on a command line.
- Tests: `test/native-channels.test.ts` (fake stores, one injected failure per adapter).

Known limits (first real cutover checks these by hand once):

- play `status`/`rollback` read the committed track; Play's own publishing review (managed publishing) can still
  hold a committed release. Confirm the first production release per app in Play Console.
- app-store TestFlight `live` means added to the named internal groups; external testers follow beta review.
- One publisher per feed/app: `kit release` holds the product lock; the adapters do not lock the store themselves.
