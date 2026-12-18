# Linux pack (Kotlin 2.4.21, Compose Desktop 1.13.0, Nucleus 3.0.8, Temurin JDK 21.0.13.1; arm64 and x64 Debian 13 build containers, Docker host for the Flatpak)

2026-12-18, on a fresh product (`kit init product` + `kit add platform linux`, no hand edits to the template), `kit gate
full` ran inside one Linux job per architecture of the fleet's build queue (container image tag 7: Temurin 21,
Xvfb, GTK 3, Mesa, dbus, appstream, desktop-file-utils, zsync) and passed every step: `linux:unit` (unit tests + the
headless Compose UI test), `linux:core:watch` (the JVM watch SDK contract tests), `linux:smoke` and `typecheck`.
arm64: 295 s, outputs `widget-notes-1.0.0-linux-arm64.tar.gz` (54 MB: jlink runtime, desktop entry, AppStream
metainfo and icons under `share/`), the AppImage built from the same tree (53 MB, appimagetool 1.9.1 + the static
type-2 runtime), `latest-linux.yml`, `package.json` and the smoke screenshot of the main window (Home, Upgrade,
Settings). The smoke step runs the AppImage without FUSE (`--appimage-extract-and-run`) on Xvfb in its own D-Bus
session. x64 (Rosetta in the same container image): 560 s, the same outputs for x64 plus, with `UPDATE_FEED_URL` set,
the stable-name `widget-notes-linux-x64.AppImage.zsync` pointing at the versioned AppImage. Re-run after the rebase onto
the Wine-built windows pack (same day): arm64 138 s, x64 427 s, both green with no cache override (the layer now keeps
its JDK/Gradle under `XDG_CACHE_HOME`; that lane's home folder is read-only), and the smoke screenshot is the window's
content at its real place on screen (no offset, no black margins). `package.ts` validates the desktop entry
(`desktop-file-validate`) and the metainfo (`appstreamcli validate`) on every build; with `UPDATE_FEED_URL` set the
AppImage carries zsync update info and a stable-name `.zsync` is written.

Flatpak on our own build server, 2026-12-18 (host capability `flatpak`; Ubuntu 24.04 x86_64, the build-queue agent's
unprivileged user in its systemd slice, no Docker group, no AppArmor change: bubblewrap runs under Ubuntu's own
flatpak profile; flatpak 1.18.6 + flatpak-builder 1.4.8 from the Flatpak PPA, elfutils): `kit gate extended` passed,
`linux:flathub` 512 s with packaging (manifest generated from the x64 tar.gz, built with `--compose-url-policy=full`
and mirrored screenshots, Flathub's linter clean on manifest and repo, 43 MB `.flatpak` bundle). The scratch product's
homepage pointed at a local web server holding the smoke screenshot (a fake domain has no screenshot to mirror: that
is the one lint error a product without a real `<homepage>/screenshots/linux-main.png` gets). Found on the way: the
org.flatpak.Builder app cannot nest its sandbox where AppArmor restricts user namespaces, and Ubuntu 24.04's own
flatpak-builder (1.4.2) lacks `--compose-url-policy` (the linter then misses screenshots/icons): the probe requires
>= 1.4.4.

Earlier, Flatpak: `scripts/flathub.ts` on a Docker host (Flathub's CI image `flatpak-github-actions:gnome-51`, privileged)
generated the Flathub manifest from the local x64 tar.gz (Nucleus `generateFlathubRepository`), built it with
flatpak-builder 1.4.12 (`--compose-url-policy=full --mirror-screenshots-url=https://dl.flathub.org/media`, deps from
Flathub), and Flathub's linter (`flatpak run --command=flatpak-builder-lint org.flatpak.Builder`, REPO set to
flathub/flathub) passed on the manifest and on the built repo; a `.flatpak` bundle was written (210 s warm).
`test/flathub-adapter.test.ts` covers the `flathub` channel adapter offline (not on Flathub = exit 3 with the human
checklist; archive upload plan; a released archive is never replaced; status reads Flathub's API).

Not run: a Flathub submission or review (a person must submit and own it; Flathub forbids AI-opened pull requests),
a real upload to a downloads bucket, an in-place AppImage update from one version to the next (Nucleus updater or
AppImageUpdate), real desktop sessions (GNOME/KDE, Wayland, tray, portals: Xvfb only), and bubblewrap inside the
fleet's Linux build containers (ENOSYS there): Flatpak builds run on a host with the `flatpak` capability.
