# Windows desktop: code signing, installer, update feed

The kit has no Windows pack yet. This is guidance from one Electron product that ships macOS and Windows builds
from one release job. Check the current docs of the signing service, the installer builder and the updater.

## Code signing

- Kinds: a cloud signing service (the key stays in the provider's hardware; signing calls an API with a service
  identity) or a certificate on a hardware token. The cloud kind can sign from a non-Windows build host with a
  cross-platform signing tool, which let one Mac job build and sign every platform.
- Sign every executable and library the user gets (installer, app, native modules), not only the installer.
- Always add an RFC 3161 timestamp from the signing service's time server, so signatures outlive the certificate.
- The publisher name the updater checks (seen 2026-11) must equal the certificate subject exactly; a mismatch
  makes updates refuse to install on every client.
- The owner sets up the signing account, finishes the publisher identity validation and owns the service
  identity's secret (record its expiry in the inventory). Secrets reach the job as secret files only.
- SmartScreen reputation for new publishers was not measured in our products: test a fresh download on a clean
  machine before announcing, and check the provider's current guidance.
- Test builds may stay unsigned; production builds are signed only in the release job, and a release check
  verifies the signature and timestamp of every signed file.

## Installer and tests

- Build the installer, then install it on a real Windows host into a scratch directory, run the installed app
  (update check against the real feed, sign-in, smoke), uninstall silently. A release needs that pass.
- Silent uninstall needs the installer's own flags, or it re-launches from a temp copy and the caller returns early.
- Native symbol upload for Windows binaries without debug files failed a release (2026-11): upload what exists and do
  not let a missing optional symbol file stop the publish.

## Update feed

- The updater reads a small manifest per platform (version, files, checksums) from a URL baked into the build.
  Changing that URL affects only new builds: keep old URLs serving forever.
- Upload order: versioned files, then the stable download names, then the manifests, then prune old files only
  after the new manifests are live. Pruned delta files mean full downloads; that is acceptable.
- Versions strictly above the live one; never republish a version with different bytes.
- Publish downloads through your own API or bucket on a hostname you keep; verify each manifest and download
  redirect after publishing, then fetch the released installer and run the installed-app test on it.
