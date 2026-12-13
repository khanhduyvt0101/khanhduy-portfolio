# Android: Play App Signing and tracks

Pack: `android` (`bun scripts/upload.ts`, `bun scripts/play-status.ts`, `kit-release`). Check the current Play
Console help and Android Publisher API docs before each step; policy forms change often.

## Signing

- Use Play App Signing: the store holds the app signing key; you hold the upload key (keystore outside git, an
  offline backup, passwords in the secrets tool). A lost upload key can be reset through the console, an app
  signing key cannot be recovered by you.
- Before uploading, check that the bundle's signer fingerprint equals the recorded upload certificate; stop if not.
- Services that pin the app's certificate (API key restrictions, sign-in providers, integrity checks) need the
  store's app signing fingerprint, not the upload key's.
- The keystore and passwords reach the build job as secret files only and are deleted when the job ends.

## Versions and uploads

- versionCode: the highest code the store knows (all bundles and tracks) plus one; never reused. A "code already
  used" error means read the store state, take the next code and rebuild. Tag the release with name and code.
- Upload the R8 mapping to watch before the store upload; fail closed.
- The publishing API cannot create the first release: the first bundle goes to the internal track by hand.
- A never-published app accepts only draft releases on a track; a script that asks for a completed release must
  fall back to draft.
- Mark the distribution (internal, store) in the build so analytics can drop test builds.

## Tracks and rollout

- Internal (fast, few testers), closed (testers by list or group), open, production. Products kept production
  releases for the owner until the owner delegated them in writing.
- New personal developer accounts must run a closed test with a minimum number of testers for a minimum number
  of days before applying for production access; check the current numbers. Plan the time.
- Production review can stay pending while the API already reports the release; one product (2026-11) confirmed
  "live" by the public store page showing the new release notes.
- Staged rollout (a percentage, raised step by step, can be halted) is the store's gradual release: raise it while
  watch shows the release healthy, halt it on an error spike, then ship a fix with a higher code.
- At most one production upload a day kept review queues short.

## Listing and policy

- Release notes: short plain lines in each listed language, first line different from the last release.
- Declarations the products had to fill: data safety (including data collected by SDKs), sensitive permissions
  (photos and videos only when core to the app, with a justification), foreground service types, target audience,
  content rating, app access instructions for reviewers, account deletion link, trader status.
- Listing text: no superlatives, emoji or capitals in titles; respect the length limits; validate offline first.
- Until the first review passes, testers may see a temporary placeholder name.
