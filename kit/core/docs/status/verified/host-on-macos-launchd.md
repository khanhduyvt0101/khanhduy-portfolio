# Always-on host on macOS with launchd: schedule, a service and the forge (2026-12-11, Mac mini, macOS 27.2.1 arm64, Bun 1.4.4)

Real runs as build-queue jobs on a Mac mini (user `gui/501` domain, user scope: LaunchAgents of the signed-in user,
every path under the home folder; time zone UTC+7). Each job used its own labels and folders and removed them at the
end: the LaunchAgents folder held the same 29 files before and after, and `launchctl list` showed none of the job's
labels.

Why the first real launchd timer never wrote its log: the job's checkout and log were on another volume
(`/Volumes/...`). macOS privacy protection (TCC) denies a process that launchd starts access to other volumes and to
Desktop, Documents, Downloads and cloud folders, and nobody can grant it from a prompt. The job's `/bin/sh` failed with
`<log>: Operation not permitted` before the command ran (exit 1; a kept-alive job cycled in `spawn scheduled`), and the
generated job file had no `StandardErrorPath`, so the error went nowhere. A probe with the same agents in the home
folder worked (calendar job ran at its minute, kept-alive job running); the same agents in the job's folder on the
other volume failed every run with that error. A job file without `PATH` got `bun: command not found` (launchd's
default PATH has no Bun): `os-timers.ts` already exports the installer's PATH.

Fix (`core/autopilot/schedulers/os-timers.ts`): launchd's stdout and stderr go to the entry's own log, and a product
directory, log directory or env file on another volume or in Desktop, Documents, Downloads or a cloud folder is refused
at render with the reason. Unit test: `bun test core/autopilot/schedulers/os-timers.test.ts` ("launchd plist").

What ran after the fix:

- `os-timers.ts` (`render` + `install` + `check`, kind `launchd`, user scope): a calendar entry at the next minute ran
  at that minute (21:32 local, log line `kit timed run ok` at 14:32:05 UTC, last exit code 0); an entry whose directory
  did not exist left `cd: ... No such file or directory` in its log (before the fix such an error was lost); the
  kept-alive entry stayed running; `check` printed no drift; an install from the job folder on the other volume was
  refused with the message; removing the entries booted them out and deleted their files.
- Service installer (`services/cashbook/deploy/install.sh`, launchd driver `core/cli/src/service-launchd.ts`, prefix
  `kitprobe-`, a random port): installed as LaunchAgent `dev.kit.kitprobe-cashbook` under
  `~/Library/Application Support/kitprobe-cashbook`, healthy; `--check` exit 0; after `kill -9` launchd started a new
  process (runs 2, health 200); a second install restarted nothing; logs in `~/Library/Logs/kitprobe-cashbook`;
  `uninstall --purge` removed everything and `--check` then exited 3.
- Forge (`templates/platform/infra/forgejo/install.sh`, launchd): Forgejo 17.0.3 for macOS (Homebrew's arm64 bottle,
  sha256 checked against the formula API, given as `FORGEJO_BIN_FROM`) installed as LaunchAgents `dev.kit.forgejo` and
  `dev.kit.forgejo-backup` under `~/Library/Forgejo`; `/api/healthz` pass; `--check` clean except the expected
  `watch.project is empty`; after `kill -9` launchd restarted it (health 200); the backup job loaded with 04:05 UTC as
  11:05 local; `forgejo-backup dump` wrote a dump (89 KB) with the snapshot inside; a second install restarted nothing;
  `uninstall --purge` removed everything and `--check` then exited 3.

Not run: system scope (LaunchDaemons as root, run as another user: same code with `UserName`, tested with stand-ins in
`core/cli/service-install.test.ts` and `test_forgejo.py`); a reboot with automatic sign-in; the host runner
(`kit-fleet`) with `"scheduler": { "type": "os-timers" }` on macOS; watch, hub and buildq as services on macOS (same
driver, rendered in `test/service-installers.test.ts`); a real autopilot agent session started by a launchd timer; the
restore drill (needs systemd).
