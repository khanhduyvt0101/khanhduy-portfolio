# macOS direct download: Developer ID, notarization, disk image, update feed

Pack: `mac` (`packages/macos/scripts/release.sh start|finish --yes`, `kit-release`). Check the current docs of
Apple's notary service, the signing tools and the update framework (Sparkle by default) before each step.

## Identity and signing

- Certificate: Developer ID Application of the team that publishes the app; hardened runtime on; secure timestamp.
  Sign inside-out (nested frameworks, helpers and tools first, the app last), then the disk image.
- Keep a separate development identity (`<Name> Dev`, own bundle id) for every non-release build: a shared bundle
  id (2026-11) let scripts quit or replace the owner's installed production app.
- Without a provisioning profile, profile-only entitlements (associated domains, keychain groups, some passkey
  features) make the app fail to launch. Keep the entitlement list minimal and reviewed.
- If the signing keychain holds identities of more than one team, name the identity explicitly: one release that
  lost its config picked another team's certificate.

### Ported apps signing from a dedicated keychain

A ported app that keeps its own Xcode project and release script, with the Developer ID in a dedicated keychain that
must stay off the user's keychain search list: the build tool's manual signing finds identities only through that
search list, so it fails with "no signing certificate found", and passing the keychain through extra codesign flags
of the build settings does not help. Split archive and signing, as the mac pack's `archive.sh` + `sign.sh` do:

1. Archive with signing off (build setting `CODE_SIGNING_ALLOWED = NO`; the pack sets it in `Config/Base.xcconfig`).
2. Unlock the dedicated keychain with its password from a file, never an argument (`sign.sh`: `KIT_SIGN_KEYCHAIN`,
   `KIT_SIGN_KEYCHAIN_PASSWORD_FILE`); never add it to the search list.
3. Sign inside-out with the signing tool pointed at that keychain (its `--keychain` option): nested helpers and
   XPC services, then every framework and dylib deepest first, the app last with its entitlements; hardened runtime
   and secure timestamp on every item; verify strictly at the end.
4. The signing tool does not expand build settings: an entitlements file that holds `$(PRODUCT_BUNDLE_IDENTIFIER)`
   or `$(TeamIdentifierPrefix)` must be written out with the real values first, and that expanded copy signed.

The ported app owns this step in its own release script (copy the pack's `sign.sh` as a model); the kit has no
generic signing entry point for apps outside the pack layout.

## Notarization

- Submit, wait for the verdict, staple the ticket, then check with the system's Gatekeeper assessment that the
  source reads as notarized Developer ID. Notarize what users download (the disk image or archive).
- Notary credentials: an App Store Connect API key or a stored profile. Keep exactly one path; a stale profile
  that a script prefers returns auth errors after a key change.
- Notarization takes minutes to an hour: the pack's `start` half submits and returns; `finish` waits outside the
  agent session. Do not hold a machine-wide build slot while waiting.
- A disk image step that fails after notarization costs a full rebuild and re-notarization: retry it, do not roll
  back. Tools that drive Finder to lay out the image need the user session and an automation grant.

## Update feed

- The feed (appcast) is signed: each archive carries an EdDSA signature, and newer framework versions can also
  require a signed feed. The private key is a file outside git on the release host, with an offline backup;
  its public half is in the app's config.
- Losing the private key means no update reaches existing installs. Rotation: ship one build signed with the OLD
  key that carries the NEW public key, then switch.
- Updates never downgrade. Rollback = remove the bad item from the feed and ship a higher build; delete the
  downloads only after no feed lists them. A build that breaks the updater forces a manual reinstall: test the
  update from the previous public build whenever updater code changed. Use kit rollout `observePublication`:
  retain the previous feed and stable-download target, trigger checks after publishing to verify both and map the
  artifact to the exact SHA, and check release-scoped Watch errors within the shared five-minute budget
  (`kit-deploy`). Automatically restore both if a check fails or cannot be verified. Keep the withdrawn build
  in release history so it is neither republished nor reused. An unverified restore is a release failure, not a rollback.
- Channels (beta, stable) and phased rollout (the framework can spread an update over days) are feed features;
  a critical-update flag and a minimum auto-update version exist for security fixes. Build numbers stay monotonic
  across all channels.
- Host the feed and downloads on a stable hostname you will keep; verify after publishing that the public feed
  lists the build and the download answers with the right size and checksum.
- Optional extras the reference product had: a package-manager cask, a changelog page fed from the release notes.
