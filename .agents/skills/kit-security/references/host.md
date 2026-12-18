# Host parts: units, containers, isolation (app-security rows 36-38)

## systemd (service and discord pack templates)
- User: a stable `kit-<id>-<env>` system user owns the state directory (`/var/lib/<id>-<env>`); never `DynamicUser`
  for stateful apps (SQLite, WAL and backups need one owner across slots).
- The template drop-in (`hardening.conf`): `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`,
  `PrivateTmp=yes`, `PrivateDevices=yes`, `CapabilityBoundingSet=`, `ReadWritePaths=<state dir>`. Add
  `SystemCallFilter` only after the runtime and bot handoff are verified with it.
- `HOST` defaults to `127.0.0.1`; the proxy or tunnel is the only listener on public interfaces.
- The profile is code: `host/cli/src/service-hardening.ts` (shared installer: `service.json` `hardening`; any other
  unit: `service-harden.ts` drop-ins from a site config, standard service-installers "Hardening drop-ins"). Keys
  relax it one by one (`readWritePaths`, `capabilities`, `addressFamilies`, `protectHome`, `privateDevices`,
  `namespaces`, `memoryDenyWriteExecute` for JIT-less runtimes, `systemCallFilter` opt-in); root, capabilities, a
  writable system and namespaces need `exception: {reason, until}` and turn into `--check` drift when it expires.
- Migrating an existing unit: create the user, `chown` the state dir, add the unit to the site's hardening config,
  `install --restart <unit>` (one unit at a time: waits for health, rolls the drop-in back itself on failure), check
  `score` before/after; blue/green units take `restart: false` and move on the next release switch.
- What breaks under the profile (seen live): writes outside `ReadWritePaths` (logs in /var/log/<x>, caches in
  $HOME: give the path or `protectHome: "tmpfs"`), `sudo`/setuid helpers (NoNewPrivileges), a docker client (the
  socket is root's: keep such units on an exception), `PrivateDevices` for FUSE/GPU, raw sockets/netlink
  (`addressFamilies: [..., "AF_NETLINK"]` for interface lookups).

## Docker compose
- `user: "<uid>:<gid>"` (non-root), `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `read_only: true`
  with `tmpfs` for scratch, ports bound to `127.0.0.1`, image `tag@sha256:<digest>`. Never `privileged`,
  `network_mode: host` or the docker socket; a time-boxed exception records its reason and expiry.

## Fixing an `isolation` item
Read the item (unit or container, rule, slot); apply the matching recipe above on one slot; verify health and the
item gone from host-security `--check`; then the other slot. Never mass-edit units.
