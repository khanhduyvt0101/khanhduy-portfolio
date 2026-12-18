# Linux desktop (pack `linux`): AppImage direct download, Flathub opt-in

Read with the pack's `packages/linux/AGENTS.md` and its script headers. Store rules change: before a step, read the
current page linked here.

## Channels and what a release does
- `appimage` (default, $0, no account, no review): per arch `dist/<id>-<v>-linux-<arch>.AppImage`, a stable-name
  `<id>-linux-<arch>.AppImage.zsync` (AppImageUpdate reads it: the update info is embedded at build time) and
  `latest-linux.yml` (the in-app updater's feed, both arches in one file) go to the downloads bucket through adapter
  `updater-feed`. Versioned files first, pointer files (`latest-linux.yml`, `*.zsync`) last. Rollback = put the
  previous pointer files back (minutes); copies that already updated stay on the bad version until a newer release.
  AppImage docs: https://docs.appimage.org/packaging-guide/optional/updates.html
- `flathub` (opt-in per app, rollback class republish): Flathub builds from a manifest in github.com/flathub/<app id>;
  the manifest repackages our release `tar.gz` (closed source allowed when upstream ships it). Flathub's Generative
  AI policy forbids AI agents from opening or automating pull requests there, from writing their commit messages,
  descriptions or reviewer replies, and AI-made manifest content
  (https://docs.flathub.org/docs/for-app-authors/requirements). So the agent never touches Flathub's GitHub: a person
  submits the app once and owns the manifest; its archive sources carry `x-checker-data` pointing at our
  `flathub.json`; the adapter uploads the release `tar.gz` files (never replaced) and moves that pointer after the
  AppImage release soaked, and Flathub's own bot
  (every ~2 h) opens, test-builds and, with `automerge-flathubbot-prs` granted, merges the update
  (https://docs.flathub.org/docs/for-app-authors/maintenance). `status` reads https://flathub.org/api/v2/appstream/<id>.
- deb/rpm/Snap: not shipped by default (no gate tests them; Snap needs snapcraft + a Snap Store account).

## What the owner must do (pack.json `human`)
Downloads bucket. For Flathub: a maintainer who accepts that they write every Flathub PR and reply themselves; the app
id (reverse DNS of the product domain, permanent) + `https://<domain>/.well-known/org.flathub.VerifiedApps.txt`;
AI disclosure of the app code; paid features stated upfront; a working licence key for reviewers; x-checker-data +
the automerge request once live. Reviewers may refuse new, small or AI-written apps: say so before asking for the time.

## Build host facts
- Each arch builds natively (the bundled jlink runtime is per arch). Use an upstream JDK (Temurin 21): a distro JDK
  ties the runtime to that distro's glibc and the AppImage stops starting on older systems.
- The AppImage is assembled by appimagetool with the static type-2 runtime, pinned by sha256 (no libfuse2 on the
  user's machine; `--appimage-extract-and-run` runs it where FUSE is missing, e.g. build VMs).
- The smoke runs the AppImage on Xvfb in a private D-Bus session; real GNOME/KDE sessions (Wayland, tray, portals)
  are not covered by any gate: check them by hand before the first public release.
- flatpak-builder works as a normal user when user namespaces are allowed (`--disable-rofiles-fuse` without FUSE);
  run Flathub's linter from org.flatpak.Builder with `REPO=https://github.com/flathub/flathub`, or it applies the
  rules of existing apps and passes what the submission CI refuses.

## Desktop integration that users expect
Same reverse-DNS id in the desktop file, `StartupWMClass` and metainfo; system dark/light; single instance; Ctrl+Q;
notifications through freedesktop D-Bus (inside Flatpak: the portal, no permission); file pickers through the portal
(FileKit); tray only as an opt-in (stock GNOME has none; Nucleus tray = StatusNotifierItem); Flatpak permissions
minimal (`--share=network` + display only). Session replay and telemetry follow the tracking standard: always on in
production, sensitive input masked, disclosed in the privacy policy, no banner.
