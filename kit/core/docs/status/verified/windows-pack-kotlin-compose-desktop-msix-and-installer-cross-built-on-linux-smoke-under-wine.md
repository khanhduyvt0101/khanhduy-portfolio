# Windows pack (Kotlin 2.4.21, Compose Desktop 1.13.0, Nucleus 3.0.8, JDK 21): MSIX + installer cross-built on x86_64 Ubuntu 24.04, smoke under Wine 11.0

2026-12-18, on a fresh product (`kit init product` + `kit add platform windows`, no hand edits), one build-queue job
on an x86_64 Linux host (capability `wine`: Xvfb + makemsix, no Windows machine, no hosted runner) ran
`bun scripts/smoke.ts --package` green in about 11 minutes with warm caches: the host's Nucleus release image was
turned into the Windows one (Temurin 21.0.13.1+2 Windows jmods linked by the Linux jlink, jpackage's Windows GUI
launcher, skiko/ICU/Nucleus win32-x64 natives, `$APPDIR\` cfg), packed as an unsigned MSIX (51 MB, makemsix
1.7.243 of microsoft/msix-packaging) and a per-user NSIS installer (41 MB, electron-builder 26.18.1 from the Nucleus
lock file) with its blockmap and `latest.yml`. Then, under Wine 11.0 (WoW64 build) on Xvfb: `makemsix unpack -ss`
read the package back (block map, manifest) with every staged file present; the app from the unpacked package
started with `--smoke` and its screen capture shows Home (software rendering); the installer installed silently per
user, the installed app passed the same smoke, and the uninstaller removed it.

Not run: Direct3D rendering, MSIX installation and package identity (needs real Windows), Store certification of a
cross-built package, the installer's PowerShell app-running check (Wine has no PowerShell: the tasklist fallback ran),
code signing, a real upload to a downloads bucket, an in-place update. A Linux x64 VM on an Apple-silicon Mac (Rosetta) runs Wine,
but Java under Wine stops there on a Rosetta AVX assertion: the `wine` host must be a real x86_64 machine.
