# Service installers: watch, cashbook and hub on a real Linux host

Ran 2026-12-09 on a Linux host with systemd (Bun 1.4.4), from a kit checkout, with a name prefix and ports of its own
(`KIT_SERVICE_PREFIX`, `KIT_SERVICE_PORT`) so nothing else on the host was touched.

| Step | Result |
|---|---|
| `services/watch/deploy/install.sh` | user, app copy (159 files), admin token generated (not shown), slice and unit; healthy in 3 s |
| the same again; `--check` | one line, nothing written or restarted; `no drift, healthy`, exit 0 |
| `services/cashbook/deploy/install.sh`; `--check` | healthy in 3 s; exit 0 |
| `services/hub/deploy/install.sh`; `--check` | dependencies and the UI built as the service user; healthy in 16 s; the sign-in page is served; exit 0 |
| process owner, slice, memory bound | each process ran as its own user in `<prefix>.slice/<prefix><name>.slice` with the declared `MemoryMax`; idle memory about 40-50 MB for watch and cashbook |
| `uninstall` (watch), `--check` | units and app removed, data, env file and user kept; exit 3 |
| `uninstall --purge` (all three) | unit files, users, groups and directories equal to the lists taken before; no `failed` unit; ports closed |

Not run: a host with nothing installed at all (this one already had Bun and build tools), a second architecture, the
copy of the Bun binary for a caller whose Bun other users cannot reach (covered by the unit test only), a TLS proxy in
front, and an upgrade of a service that holds real data.
