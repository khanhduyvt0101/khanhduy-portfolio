# Windows desktop: Store package, installer, update feed, signing

The kit's pack `windows` (skill `kit-desktop`) builds an MSIX for the Microsoft Store and a per-user NSIS installer
with `latest.yml` for direct download. Check the current docs of the Store, the installer builder and the updater.

## Microsoft Store (no certificate needed)

- Upload the MSIX unsigned: the Store signs it after certification. Its Identity Name and Publisher must equal the
  values Partner Center assigned to the reserved name, and the version must be above the published one (A.B.C.0).
- The submission API updates an app that already has a published submission: the first one is made by hand.
- One submission at a time: a pending draft made by hand blocks the API; finish or delete it first.
- Certification takes hours to days: the release never waits on it (adapter exit 4, check `status` later).
- API access: an Entra application with the Manager role; its client secret expires (record the date).

## Direct installer and update feed

- Per-user NSIS install: no admin prompt; updates install while the app runs (Nucleus updater, SHA-512 checked).
- Upload order: versioned installers first, then `latest.yml` (the pointer); keep the previous feed for rollback.
  Never republish a version with different bytes. Old feed URLs keep serving forever.
- Rolling the feed back stops new installs/updates of a bad version; clients that already updated stay on it: ship
  the fix as a higher version.

## Code signing (direct installer only, optional)

- Until a signing identity exists the installer is unsigned: SmartScreen shows "Windows protected your PC" (More
  info, Run anyway) and Smart App Control blocks it. Say so on the download page and link the Store build.
- When signing is added: a cloud signing service (the key stays in the provider's hardware) signs the installer, the
  app and its native libraries with an RFC 3161 timestamp; the publisher name the updater checks must equal the
  certificate subject exactly. Secrets reach the release job as secret files only; test builds stay unsigned.

## Installer test

- The full gate cross-builds on Linux and runs the packaged app (`--smoke`) and the installer (silent install, run,
  uninstall) under Wine; the MSIX is read back with Microsoft's `makemsix` and its manifest checked. Before announcing
  a new channel, install the release on a clean Windows machine once: first run, update check, uninstall.
