# Standard: service installers

Applies to every self-hosted service and host tool the kit ships (`kit.json` `installable`): each is a module a
company installs on its own, only when it wants it. A product must keep working with any of them absent. Host rules:
`host-operations.md`. The shared implementation for Bun and binary services is `host/cli/src/service-install.ts` (spec:
`services/<name>/deploy/service.json`): systemd on Linux, launchd on macOS. An installer written by hand (the forge,
the host tools) follows the same rules.

1. An installer MUST offer three verbs from one script, `deploy/install.sh` (or `install.sh` of an `infra/` module):
   `install`, `--check`, `uninstall`. No verb (also with only `--config`/`--site`) or an unknown argument prints the
   usage, exits 2 and changes nothing (cli.md 14): `install` is always named. A service with stores of its own also offers
   `backup` and `restore-drill` (rule 10) and lists all five in `kit.json` `verbs`.
   Why: an agent that knows one service's installer knows them all, and a chooser can drive every service the same way.
   Check: each verb runs with no other argument on a host with default settings.

2. `install` MUST be idempotent: a second run with nothing changed writes nothing and restarts nothing; a run after a
   change restarts only that service, once. It ends by proving health and exits non-zero when the service does not
   answer.
   Why: installers are re-run by updates and by agents that are not sure of the state; a restart per run is an outage.
   Check: run it twice; the second run prints one line.

3. `--check` MUST change nothing and report drift and health with these exit codes: `0` installed, no drift, healthy;
   `1` drift or unhealthy (one line per difference: file, unit state, setting name); `2` wrong usage or site config;
   `3` not installed.
   Why: "is it there and is it fine" is asked far more often than anything is installed, by people, agents and jobs.
   Check: on a host without the service the exit code is 3; after `install` it is 0.
   `--check` compares against what is INSTALLED: the app copy records the Kit commit it came from, and a checkout
   that has moved on (a host clone that follows main) is checked against that commit's tree (the host's `kit-release`
   revision, else `git archive` from the checkout); an update waiting is said in one line, not counted as drift.
   Why: a check against the moving checkout turned every unrelated Kit merge into drift until the next release.

4. `uninstall` MUST stop the service and remove everything `install` wrote except the data, the secrets and the
   service user; `uninstall --purge` removes those too and leaves nothing. A service the installer cannot remove
   (a hosted one whose stores hold user data) says what is left and how to remove it.
   Why: a trial install that cannot be taken back makes people avoid trying; deleting data by default loses it.
   Check: after `uninstall --purge` no unit, user, or file of the service exists and no unit is `failed`.

5. A service process MUST run under the init system as its own unprivileged user, in a slice with a memory bound
   (its own, or an existing one named in the site config), with a read-only file system outside its data directory.
   macOS has no slices or file-system sandbox in launchd: there the process runs as an existing unprivileged user
   (a LaunchDaemon with `UserName`), or as the signed-in owner (a LaunchAgent) when the installer runs without root.
   On Linux the unit carries the kit's hardening profile (`host/cli/src/service-hardening.ts`: no capabilities,
   `ProtectSystem=strict`, private /tmp and /dev, kernel/cgroup/clock protection, only the data directory writable);
   a spec relaxes it with its `hardening` block, and a relaxation that leaves the baseline (root, a capability, a
   writable system or /, namespaces) needs `exception: { reason, until }`. Units the shared installer does not render
   (hand units, product units, other installers) get the same profile as a drop-in from `service-harden.ts`.
   Why: one service's bug or leak must not take the host or another service's data with it.
   Check: the unit shows `User=`, `Slice=` and the slice or unit a `MemoryMax=`; on macOS the job file `UserName`;
   `systemd-analyze security <unit>` is advisory (the drop-in tool's `score` prints it per unit).

6. Settings come from a site config file next to the installer (no secrets; safe to commit) and from the
   environment, which wins; every setting has a default, so a first install needs neither. Names, ports, paths and
   the name prefix are settings: nothing about a company, host or network is written in an installer.
   Why: the same module must install on any company's host, twice on one host if needed, without editing kit files.
   Check: `grep` of the installer and spec finds no host name, domain or address other than loopback.

7. Secrets MUST live only in the service's environment file (readable by root and the service user), be generated by
   the installer when the service needs one and it is missing, and never be printed, logged, or passed on a command
   line. `--check` names a missing secret, never a value.
   Why: installer output ends up in agent transcripts, tickets and chat (`secrets.md`).
   Check: the output of `install` and `--check` contains no value from the environment file.

8. A service MUST declare in `kit.json` `installable.<module>.services[]` what it is and needs: `name`, `summary` (one
   line), `installer` (path inside the module), and `needs`: `ramMb`, `ports`, `accounts` (outside accounts a person
   must have), `os`.
   Why: an agent choosing services for a user has to say what each costs before installing it (`kit services list`).
   Check: every `installable` entry with an installer lists it, and the listed ports include the installer's default.

9. Installer logic MUST be tested with a scratch prefix and stand-ins for the init system and user tools; a real
   install on a real host is a one-off proof, never a step of a gate.
   Why: gates stay fast and can run anywhere, including a production host that must not be touched.
   Check: the installer's tests call no real init system, create no user and bind no port.

10. A service with stores of its own MUST declare them in a `backup` block of its `service.json` and offer two more
   verbs that run the host's `vault-push` tool (`host/host-tools/vault-push`): `backup` dumps the block consistently
   into `/var/backups/vault/<name>/` (SQLite online copies, dump commands' output, a manifest with sha256 per file)
   and pushes it to the append-only vault; from then on the hourly vault run does both. `restore-drill` restores the
   newest snapshot into a scratch directory, checks it against the manifest (and SQLite `quick_check`), prints the
   seconds and deletes it. Block keys: `sqlite` (globs), `dump` (`{"argv": [...], "file": "<name>"}`: stdout, or the
   file the command writes at `{out}`), `files` (read directly), `exclude`, `every_h`, `critical`, `env_file` (for
   dump commands); `{data}`, `{etc}` and the site settings fill its placeholders; a site config key `vault` replaces
   the block. Both verbs exit 0 ok, 1 failed, 2 usage, 3 no vault configured on the host (the dump was made, nothing
   left it). A service never ships its own off-host copy job.
   Why: one way to back up and to prove a restore for every service, instead of one per service (8 before).
   Check: `install.sh backup` then `vault-push status` lists the service; `install.sh restore-drill` exits 0.

11. A host's installers MUST follow the company platform repo by themselves: the platform declares every installer
   in one manifest (argv, `install`/`--check` args, the repo paths it reads, its restart class and downtime), and
   the nightly fleet sync (`kit-fleet-sync`, config `installers`) runs, after the platform's merge, each installer
   whose paths changed from a staged tree of the new commit: `install`, then `--check`, and on a failure the previous
   commit's `install` + `--check` with one owner report line. Only installers that restart nothing, or one company
   service for at most 60 s, run unattended; one that restarts a production product or the agent host, or needs a
   person, is reported with a pending item and never run. An installer that needs a person only for a part (firewall,
   sshd) offers an `unattended` install: safe files go in, the rest is held (exit 4). `--check` compares EVERY file
   `install` writes, since a clean check of the new tree reads as "nothing to install". A company service released by its own deploy command
   (staged build, health check, switch only when the new release is ready, its own rollback) follows the same way:
   its `install` runs that command and a `rollback` verb, run from the new tree, puts back the release that ran
   before when the new one is live (a no-op when the deploy already restored it), so a failure costs one switch,
   not a rebuild; the owner hears only failures. A daily `kit-fleet-sync drift` (Watch check-in) runs every
   installer's `--check` and reports new drift once. Changed tests (and an entry's `ignore` globs) run no installer;
   a `service` installer waits (bounded, `releaseWaitS`) while any product release holds its release lock, else it is
   deferred to the next reinstall, so a shared service never restarts under a product's canary.
   Why: a merged platform change otherwise reached the host only when someone remembered to run the installer, and a
   host that silently drifts from its repo turns the next install into a surprise.
   Check: `kit-fleet-sync reinstall --dry-run` names the installers a change picks; `kit-fleet-sync drift` exits 0.

## The shared installer

`services/<name>/deploy/install.sh` calls `host/cli/src/service-install.ts --spec deploy/service.json`. It owns, with
`<base>` = prefix + service name (default prefix `kit-`): user `<base>`, `/opt/<base>/` (a copy of the service and
`core/` in the kit's layout, its dependencies, the previous copy, and the Bun binary when the caller's is not
reachable by other users), `/etc/<base>/env` (site settings and secrets, `KEY=value`; it overrides the unit's
settings), `/var/lib/<base>/` (data), `<base>.service` and `<base>.slice`. Site config: `deploy/service.site.json`
or `--config <file>` (`prefix`, `user`, `port`, `host`, `dataDir`, `memoryMax`, `slice`, `bun`, `env`, `vars`,
`healthWaitS`); environment: `KIT_SERVICE_CONFIG`, `KIT_SERVICE_PREFIX`, `KIT_SERVICE_PORT`, `KIT_SERVICE_HOST`, and
`KIT_SERVICE_ROOT=<dir>` to write the files under a directory without touching users, units or ports (review).
On macOS (`service-launchd.ts`) the unit is a launchd job `dev.kit.<base>` that starts at boot or sign-in, restarts
when the process exits with an error or a signal, and logs to `out.log`/`err.log`; `/bin/sh` reads the env file before
it starts the process, so values with spaces need quotes. As root: `/Library/LaunchDaemons/`, the Linux paths, logs
in `/var/log/<base>/`, run as `user` (default `<base>`), which must exist (the installer creates no macOS user).
Without root: a LaunchAgent in `~/Library/LaunchAgents/` run as you, with app, env file and data under
`~/Library/Application Support/<base>/` and logs in `~/Library/Logs/<base>/`; it runs while you are signed in, so turn
on automatic sign-in. No memory bound is applied on macOS.
After editing the env file run `install` again: it restarts the service when that file changed, apart from keys the
spec lists in `envNoRestart` (labels read at start, such as a release id written on every Kit move: used from the next
real restart). A service that keeps long-lived responses open (event streams) ends them when it drains, so a stop is
quick and exits 0. The installer keeps
the port private (loopback by default); the TLS proxy or tunnel in front, backups (`host-operations.md` rule 7) and
watch monitors stay the company's own. A hosted service (`"kind": "command"`) maps the verbs to its deploy commands
and `--check` to its health URL.

## Hardening drop-ins (units the shared installer does not render)

`bun host/cli/src/service-harden.ts --config <hardening.json> [install | --check | score [--json] | uninstall]` writes
`/etc/systemd/system/<unit>.d/60-kit-hardening.conf` per unit from the same `hardening` block (`<name>@.service`
covers every instance). Config: `{"units": {"<unit>": {"hardening": {...}, "health": "<loopback url>", "restart":
false}}}`. `install` restarts nothing; `install --restart <unit|all>` restarts each active instance, waits for its
health URL (or a stable `active`) and puts the previous drop-in back when it does not come up (exit 1). `--check`:
0 clean; 1 a drop-in missing/edited/stale, an exception past its date, or a running instance started before its
drop-in (`restart: false` units only report it: they move on their next release switch); 3 nothing installed. The
site's config lives in the company repo (rule 6); the drop-in moves into the product's own unit when its pack wave
reaches it. Rollback = `uninstall` (or remove one unit from the config) + restart that unit.
