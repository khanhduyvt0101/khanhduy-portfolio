# Always-on host on Windows (WSL2)

`standards/hosts.md` rule 11 and skill `kit-hosts` ("Host on any operating system") let the always-on host be any
system. What is code and what is instructions only:

- Linux, systemd: service installers, the forge installer and OS timers by code; runs in
  `../verified/service-installers-real-host.md` and `../verified/host-runner-os-timers-systemd.md`.
- macOS, launchd: the schedule, the service installer and the forge installer by code; real runs on a Mac mini in
  `../verified/host-on-macos-launchd.md` (user scope; system scope with stand-ins only).
- Windows: the host inside WSL2 with systemd on (the Linux path) is instructions only, never run here. Native
  Windows has no scheduler driver: `os-timers.ts` stops with a message pointing to WSL2 (unit-tested).
