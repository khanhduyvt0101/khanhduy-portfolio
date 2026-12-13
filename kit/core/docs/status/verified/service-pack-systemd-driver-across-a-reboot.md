# Service pack, systemd driver across a reboot (2026-12-02, Debian trixie container with systemd as PID 1 on this Mac, removed after)

`systemd-analyze verify` of both slot instances passed; two real `--driver systemd` releases: blue, then green with blue stopped; `is-enabled` green `enabled`, blue `disabled`. After a restart of the container (systemd booted again) green was active and served the last release on 8081, blue stayed down
