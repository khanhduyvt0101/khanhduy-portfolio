---
name: kit-app-release
description: Use when shipping a desktop or store app. Sign, beta, review.
---

# kit-app-release

Use when a native, desktop or store app must be signed, notarized, sent to testers, submitted for review, rolled
out, or served from your own update feed, and when a certificate or key is created, renewed or lost. The deploy
mechanics (gates, submit and poll halves, exit codes) are in `.agents/skills/kit-release/SKILL.md`; this skill is
the store and distribution knowledge around them. Per platform:

| Platform | Read |
|---|---|
| iOS / iPadOS (TestFlight, App Store) | `references/apple.md` |
| macOS direct download (Developer ID, notarization, disk image, update feed) | `references/macos-direct.md` |
| Android (Play App Signing, tracks) | `references/android.md` |
| Windows desktop (code signing, installer, update feed) | `references/windows.md` |
| Linux desktop (AppImage feed, Flathub rules, build hosts) | `references/linux.md` |
| Store channel adapters `app-store`, `play`, `sparkle` (publish, status, rollback) | `references/channel-adapters.md` |

Store consoles, signing tools, notary services and update frameworks change their commands, forms, limits and
review rules often. Nothing here is a command for them: before each step read the tool's current official docs
or `--help`, and the pack's release script header. Prices and fees: `kit/core/docs/STACK.md` only.
The pack's release script is the product's ONE release method and keeps the pack's contract: the modes the pack
gate steps pass (`--dry-run`: tools, identity and keys present, nothing uploaded) must work. A product with its own
release script gives it that mode instead of disabling the step (`kit adopt` reports a script that never reads it).

## What the owner must do or decide

An agent never does these alone; list them as human steps (`pack.json` `human`) and ask once, early:

- Developer accounts: enrolment, identity verification, the account holder role, agreements, tax and bank
  forms, trader or seller status (it can publish the owner's address on store pages), paid tester services.
- Anything that costs money or is legal: the yearly program fee, a paid code-signing certificate or cloud
  signing account, prices, subscriptions, offers, refund answers.
- The first submission of a NEW app, its name, age rating, privacy answers that declare new data, and the
  first production release on a store. Later updates of a live app may be delegated: record that decision
  (who, date) in the product `AGENTS.md` before an agent submits on its own.
- Console sign-ins: passkeys and 2FA belong to the owner or the vault (`secrets.md` rule 8); never type a
  password or code from chat, never ask the owner to sign in for you mid-run.

## Identities and keys (inventory first)

Keep one table in `docs/signing-keys.md` (columns Name | Kind | Private part | Renews | Expires | Backup; Expires is
`YYYY-MM-DD` or `never`). Values never; names only. `kit doctor` warns 30 days before an expiry and fails past it. The kinds a product usually needs:

- Apple: distribution certificate (store builds), Developer ID Application certificate (direct downloads),
  provisioning profiles, an App Store Connect API key (upload, metadata, review), a notary credential, a push key.
- Update feed signing key (direct downloads): losing it means no update reaches existing installs again.
- Windows: a Partner Center account for the Store (no certificate: the Store signs); a code-signing identity only to sign the direct installer.
- Android: the upload key and its backup (the store keeps the app signing key), a store service account.

The doctor check is the scheduled warning (it runs in every gate and autopilot doctor pass). Rotate a
key by adding the new one before removing the old one (both feed keys and store API keys), then delete the old
key everywhere it was stored (`secrets.md` rules 6 and 8).

## Where signing runs and how secrets get there

- Signing, notarizing and uploading run only on the signing host, as release steps declaring `signing`
  (`builds.md` rule 1). With the kit's optional build queue that is one job per release that declares the
  signing capability and no-retry (`kit/services/buildq/docs/CALLING.md`): an upload must never run twice.
- On macOS the job needs the logged-in user session (keychain, signing, disk-image tools). A signing step started
  over a plain remote shell fails with a keychain or "interaction not allowed" error: that is the session, not the
  certificate. Use a dedicated build keychain, unlocked per run from a secret file.
- Secrets reach the job as per-job files or the host's root-only env file. Never on a command line, standard input,
  a synced checkout or an env file copied with the source (`builds.md` rule 6). Pass the keychain explicitly;
  never change the host's default keychain or search list.
- Release builds read only release config: a development env file on the signing host once leaked a dev endpoint
  into a production desktop build. After building, search the packaged app for dev hosts.

## Order of one app release

1. Batch merged changes for store apps and direct-download macOS on the product's release schedule, not on
   every green merge. Decide what ships since the last release tag and choose the version: feature = minor,
   fixes = patch. Versions and build numbers only go up and are never reused. A Kit sync alone (`.kit/pin`,
   `.kit/`, `kit/`) never makes the app due: `bun kit/core/rollout/app-change-cli.ts --from <live app commit>
   --match '<app inputs>'` exits 10 for it; defer the app, it ships with its next own change (`deploy.md` rule 20).
2. Release notes: user-facing, short, per store locale where the listing has locales; no internal names, no
   pricing claims, no filler like "bug fixes and improvements".
3. Reuse green `gate full` evidence for the exact release commit, then `gate deploy --strict` (`kit-release`).
   If mobile changed-flow E2E is needed, qualify it before handoff with the one-run default in
   `kit/core/docs/standards/testing.md` rule 10. Do not repeat merge tests or add a matrix or staging rehearsal.
4. Submit half on the signing host: signed build, symbols upload (fails closed, before any upload), upload or
   notarization submit, return. Record the build number at once, even if a later step fails.
5. Poll half outside the session (job `verify.run`): store processing or notary verdict, then publish.
6. Testers first, then store review or the stable feed; keep phased rollout where supported. On actual
   publication, trigger `kit-deploy` step 8: verify the public build maps to the exact SHA, smoke the key flow,
   prove applicable synthetic signals and force the relevant job once. Use one **5 minute maximum** monitoring
   budget including canary observation. Store processing and provider-managed rollout pacing are not watch loops.
7. Tag the commit, update everything that points to the release (website download buttons, store badges,
   changelog), announce (`kit-release`).

## Store review

- Read the state of the version itself, not a submission container: an empty draft submission looks "ready".
- One open submission per platform: add in-app events, purchases or new images to the same submission.
- Rejection: save the reviewer's text, classify it (metadata, binary, misunderstanding), fix the cause, answer the
  reviewer when it was a misunderstanding, resubmit. Money, legal, account and privacy-scope questions go to
  the owner. Record durable lessons in the review notes you send with every submission.
- Review status messages: report go-live, rejection and blockers only; waiting and in-review are silent.

## Common rejection causes seen or guarded against

Crashes or broken flows on the reviewer's device; paywall without clear price, term and restore; purchases
missing their review screenshot; privacy labels that under-declare (over-declaring is safe); claims the app cannot
back (cleaning, speed-ups, fake numbers); an app too similar to many others (explain what differs in the review
notes); listing text with superlatives, emoji or keyword lists; missing sign-in access for the reviewer.

## Lessons (dated, from real products)

- 2026-10 (desktop app): retiring a hostname that old builds call locked every old install out. Keep feed and API
  hostnames alive for as long as any install may call them.
- 2026-10 (desktop app): a notary credential stored under a profile stopped working when the team key changed;
  the release script preferred the stale profile. Keep one notary credential path and delete the dead one.
- 2026-11 (several apps): an upload or publish job retried by the build host would upload twice; mark it no-retry
  and resubmit by hand after a transient failure (a lost per-job secret also ends the job).
- 2026-11 (iOS apps): store metadata edits are slow; give the store API calls a generous timeout.
- 2026-12 (desktop app): a release job that synced the checkout lost its gitignored release env file and signed
  with another identity in the keychain. Run releases from a host checkout that holds the release config, or pass
  it as secret files.
