# Linux desktop pack (`linux`)

Not run yet: a Flathub submission and review (a person submits the app and owns its Flathub repository; reviewers
may refuse new, small or AI-written apps), Flathub's update bot picking up `flathub.json` through `x-checker-data`,
a real upload of the AppImages and archives to a downloads bucket, an in-place AppImage update from one version to the
next (Nucleus updater or AppImageUpdate with the `.zsync`), the "Add to applications menu" action, real desktop
sessions (GNOME and KDE on Wayland and X11: window decorations, the tray, the file-picker and notification portals;
the gate's smoke runs on Xvfb only), the AppImage on older distributions (the bundled runtime is Temurin's, built for
glibc 2.17, not tested there), and a Flatpak build inside the fleet's Linux build containers (bubblewrap fails there with ENOSYS; Flatpak
builds run on a host with the `flatpak` capability).
