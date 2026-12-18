---
name: kit-desktop
description: Use when building or releasing a Kotlin desktop app. Gates, Store.
---

# kit-desktop

Windows (and Linux) desktop apps in Kotlin: pack `windows` (+ `linux`) on the layer `kotlin-desktop`
(Compose Desktop on the JVM, Nucleus packaging and updater, watch SDK `kit/core/watch/jvm`).

## Rules

- Iterate on Linux: `bun packages/<os>/scripts/unit.ts` runs the unit and headless UI tests on any host (JDK and
  Gradle are fetched once). Windows packages are cross-built on Linux; `smoke.ts --package` runs on the gate's
  `wine` host (x86_64 Linux): one build + one smoke per full gate, never a loop.
- Screens call the `Platform` interface only; OS code lives in `PlatformImpl.kt` of the OS pack.
- Telemetry: production only, always on there, no consent banner; declare every product event in the catalogue.
- One build per OS: Store vs direct is decided at run time (MSIX install = Store). Never add build flavours.
- `kit.version` only goes up (A.B.C; the Store package is A.B.C.0). Store identity values (`kit.store.*`) come from
  Partner Center; never invent them.
- Exit `5` in a gate: max 2 fix rounds. Exit `3`: a human item; present the list once and stop.

## Release

1. Full gate green on the exact commit (it built `dist/`: MSIX, installer, latest.yml, package.json, smoke.png).
2. Deploy gate: `dist:check` (no build). Then the channels, from the kit checkout, plan first:
   - Store: `bun <kit>/packs/channels/msstore/adapter.ts publish --channel msstore --dir <product> --dry-run`, then
     without `--dry-run`. Exit 4 = in certification (hours to days): check later with `status`, never resubmit.
     A pending submission the adapter did not make is a human item (exit 3).
   - Direct: `bun <kit>/packs/channels/updater-feed/adapter.ts publish --channel direct --dir <product> --dry-run`,
     then without. Installers first, `latest.yml` last.
3. Rollback: direct = `rollback` (old feed back in minutes; updated clients keep their version, so ship a fix with a
   higher version). Store = class `rereview`: build the last good code with a higher version and publish it.
4. The direct installer is unsigned until the owner adds a signing identity: the download page must carry the
   SmartScreen note (Windows may show "Windows protected your PC": More info, Run anyway) and link the Store build.

## First time (human items, once per company or app)

Partner Center account; app name reserved and its Product identity in `gradle.properties`; first Store submission by
hand; Entra app (Manager) + client secret as `MSSTORE_*` on the release host (secret expires: record the date in
`MSSTORE_CLIENT_SECRET_EXPIRES`); downloads bucket + `FEED_S3_*` + `UPDATE_FEED_URL`; watch project. `kit doctor`
and the pack's `human[]` list them with their verify commands.

## Windows without Windows

No Windows machine and no hosted runner. `package.ts` turns the host's Nucleus app image into the Windows one (jlink
over the Windows JDK's jmods of the same release, jpackage's Windows launcher, the win32-x64 natives), packs the MSIX
with `makemsix` and the NSIS installer with electron-builder. `smoke.ts` (capability `wine`: x86_64 Linux + Xvfb +
makemsix) unpacks the MSIX with Microsoft's reader, runs the app with `--smoke` under a pinned Wine (software
rendering) and installs, runs and uninstalls the installer silently. Not covered: Direct3D, MSIX install/identity,
Store certification: install a release candidate on a real Windows PC once before a new channel goes live.

## Linux (pack `linux`)

- Build each arch on its own Linux host (x64, arm64) into one `dist/`; the gate's `smoke` (host `linux`) packages
  once and runs the AppImage on Xvfb. Release: `appimage` channel = adapter `updater-feed` with
  `--channel appimage` (AppImages first, `.zsync` + `latest-linux.yml` last).
- Flathub (opt-in): never open, comment on or push to anything under github.com/flathub: a person owns the app's
  Flathub repo and writes every PR and reply (Flathub's AI policy). The agent runs `bun <kit>/packs/channels/flathub/
  adapter.ts publish --channel flathub` (uploads the tar.gz, moves `flathub.json`); Flathub's bot ships the update.
  `bun packages/linux/scripts/flathub.ts` (extended gate, host capability `flatpak`: flatpak-builder as a normal user
  with a working bubblewrap sandbox, or Docker) builds and
  lints the manifest locally. Details: skill `kit-app-release` `references/linux.md`.
