# A unit or container fails under its hardening profile (host)

Trigger: a unit restarts in a loop or answers errors right after `service-harden install --restart <unit>`, a
release switch, or a compose recreate with `cap_drop`/`read_only`; journal shows `EACCES`, `EROFS`, `EPERM`,
"Operation not permitted" or "Read-only file system".
Check (read-only, expected result after each):
1. `systemctl status <unit>`; `journalctl -u <unit> -n 50` -> the failing path or call is named (write outside
   `ReadWritePaths`, a socket dir owned by another user, a helper under root's home, a raw/netlink socket).
2. `bun <kit>/host/cli/src/service-harden.ts --config <site hardening.json> --check` -> names the unit's drop-in
   (`60-kit-hardening.conf`), a pending restart or an expired exception.
3. Containers: `docker inspect -f '{{.HostConfig.CapDrop}} {{.HostConfig.ReadonlyRootfs}}' <c>`; `docker diff <c>`
   on the old container shows what it wrote outside volumes.
Act (each step with its Verify):
1. Roll back one unit now: `rm /etc/systemd/system/<unit>.d/60-kit-hardening.conf && systemctl daemon-reload &&
   systemctl restart <unit>`. Verify: health URL 200, `systemctl is-active` stays active 30 s. (`install --restart`
   does this by itself when the unit does not come up; template units `x@.service` cover every instance.)
2. Containers: put the previous compose file back (the installer keeps `*.bak-*`), `docker compose up -d <svc>`.
   Verify: `docker inspect` health `healthy`, the service's own probe.
3. Fix narrowly in the site config, never by dropping the profile: add the path to `readWritePaths`, the family to
   `addressFamilies`, one capability with an `exception {reason, until}`, `protectHome: "read-only"` for a runtime
   under a home dir. Reproduce first without touching the unit: `systemd-run --wait -P -p <each drop-in line> <cmd>`.
4. Re-apply one unit: `install --restart <unit>`. Verify: healthy, `score` drops, `--check` clean.
Stop / rollback: a Tier A product (real daily users): one restart per change, outside probe running, back out at
30 s of failure; never retry without the root fix. Blue/green units take `restart: false` and move on their release.
Escalate: the release owner of the product (status line) with the journal lines and the drop-in diff.
Last drill: company repo `infra/hardening/DRILLS.md` (newest row: rollback drill).

Seen live: a socket dir owned by another user (root without `CAP_DAC_OVERRIDE` cannot create the socket); a Python
venv symlinked into root's home (keep root + `protectHome: read-only`); a tunnel token readable by root only (use
`LoadCredential=` with `dynamicUser`); postgres/redis entrypoints need CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID.
