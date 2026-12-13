# iOS and iPadOS: TestFlight and App Store

Pack: `ios` (`packages/ios/scripts/release.sh start|finish`, `kit-release`). Check Apple's current docs for every
console form, API call and review guideline; they change each year.

## Signing

- Two styles work. Automatic: the build tool creates and renews profiles, which needs an account it can use for
  provisioning on the signing Mac. Manual: named profiles and a distribution certificate in a build keychain,
  renewed by you.
- With automatic signing, two products (2026-11) saw the provisioning service refuse their team API key and used
  the Apple ID signed in to the build tool on the signing Mac instead; the API key stayed for the upload. Check
  which key role the provisioning service accepts today before relying on a key alone.
- A profile keeps the capabilities it was created with. After adding a capability, an app group or an extension
  target, regenerate the profiles and run a signing check that exports without uploading and prints the
  entitlements of every embedded bundle. Remove stale profiles with the same name so the old one is not picked.
- Push: one push key per team is enough for every app (the team limit is small); verify a key with one request to
  the push service that must answer "bad device token", not an auth error.
- Store API keys cannot create push keys or app groups: those are console work for the owner or a person.

## Build numbers and uploads

- Read the next build number from the store for the marketing version, or keep one committed counter. A build that
  reached the store has its number committed even when the release stops, so it is never reused.
- Release-only compile errors (debug-only code, device-only APIs) show up first at archive time: the pack's
  `deploy` gate compiles an unsigned release archive for that reason.
- Upload symbols before the upload; if that fails, nothing is uploaded.
- A shell profile that put other versions of system tools first on PATH broke the export step of one product (2026-11):
  run the export with the system tool paths.

## TestFlight

- An internal group with access to all builds gets every processed build without review.
- An external group (public link) needs beta review for the first build of a version; later builds are usually
  approved quickly. A failed beta review submission is not a reason to stop the release.
- "What to Test" text: short, from the commit subjects since the last tag.

## App Store submission

Order used by the products: create or update the version (copy metadata from the live version, new "What's New"
per locale), upload and wait for processing, attach the build, run the store's validation, submit for review.

- Release type: manual release made the owner the bottleneck; products switched to release after approval once
  the owner agreed. Phased release (a gradual percentage over about a week) is available and was not used yet:
  decide per product, and pause it if watch shows the release failing.
- Cadence that worked for live apps: submit the next version as soon as the previous one cleared review.
- In-app purchases and subscriptions each need a review screenshot before the first submission; after a rejection
  they had to be added back to the resubmission in the console.
- Once a version is approved, its pages accept only approved images (2026-11): upload and submit new creatives first.
- Privacy labels publish at once and do not touch a build in review; declare every data type, including an
  anonymous feedback form and SDK data.
- Some console tasks have no API (privacy labels, the reviewer's rejection text, app record creation, some
  agreements). Do them in a browser with the owner's passkey session, or list them as human steps.
- Go-live of a new app: update the website the same day (store badge instead of "coming soon").
- In the EU, trader status is account-wide and shows the owner's contact details on every app; without it the app
  cannot be sold there. The owner decides.

## Watching review

A small scheduled check reads the version state (waiting, in review, rejected, ready); it speaks only on go-live,
rejection or a blocker, and on rejection starts a fix run: read the rejection text, classify, fix, resubmit.
