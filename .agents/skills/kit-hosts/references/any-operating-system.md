## Host on any operating system

Any machine the user has can be the always-on host (`hosts.md` rule 11): Linux, macOS (a Mac mini is a good one) or
Windows, desktop or server, local or cloud. Without one, everything still works by hand; only the schedules wait.
Use the system's own service manager; look up its current docs for every OS command.

- Every system: the host must not sleep (display sleep is fine), must restart after a power cut, and must start the
  services and the schedule with no one signed in. The model accounts are signed in once by the user on that machine.
  Then reboot once and run the check of `hosts.md` rule 11.
- Linux: systemd. Services `bun run kit services install <name>` (`service-installers.md`), the forge
  `infra/forgejo`, schedules `infra/host-runner` (`kit-fleet`) or `kit/core/autopilot/schedulers/os-timers.ts`.
  User-scope timers need lingering on.
- macOS (Mac mini or any Mac): launchd. Schedules: `os-timers.ts` (default kind `launchd`) or `infra/host-runner` with
  `"scheduler": { "type": "os-timers" }`; use system scope (LaunchDaemons) so jobs run with no one signed in, or
  user scope plus automatic sign-in. launchd reads local time: re-run `--check` after a daylight-saving change.
  Services: `bun run kit services install <name>` as on Linux; the installer writes a launchd job (as root a
  LaunchDaemon run as an existing user you create first, else a LaunchAgent of the signed-in user under
  `~/Library/Application Support/kit-<name>`). The forge: `infra/forgejo/install.sh` with `FORGEJO_BIN_FROM` set to a
  Forgejo binary for macOS (README "macOS"). Keep every product checkout, state dir and env file on the system volume
  and outside Desktop, Documents, Downloads and cloud folders: macOS privacy protection makes a launchd job fail there
  with "Operation not permitted" before it starts (`os-timers.ts` refuses such paths; the job's log shows the error).
  Disk encryption that waits for a password at boot keeps everything down after a power cut: tell the user and let
  them choose.
- Windows (desktop PC or cloud): turn on WSL2 with a Linux distribution and systemd on, then follow the Linux path
  inside it. Keep WSL running: a Task Scheduler task at startup ("run whether the user is signed in or not") starts
  it, and the machine's power plan never sleeps. Reach services from the network through the tunnel or proxy run
  inside WSL2. Native Windows (no WSL2) runs the CLI, gates and agents; it then needs one Task Scheduler task per
  `autopilot schedule` entry, created by hand (no kit driver).
- Runs fed by outsiders (support, bug reports, feature requests, follow-ups of them: `security.md` rule 13) work only
  in the OS sandbox, which needs Linux with systemd and the runner as root. On macOS or native Windows those runs end
  `skipped/no_contained_host` (operator jobs run as usual); tell the user before they pick the host, and offer a Linux
  machine (a small VPS, or a Linux VM) for the autopilot when they want those jobs. `KIT_CONTAINED_UNBOXED` runs a
  kind unboxed instead: the owner's choice, never the default, each such run in the digest.
- Record what you set up in `hosts.json` (`os`, `roles`) and the human steps (sleep, sign-in, encryption) in
  `.kit/human-checklist.md`.

### Support desk in a Linux VM on a Mac

1. Use a Linux guest with systemd. In the guest, satisfy the support desk README's setup prerequisites, including
   the container runtime, tools and secret store. Run the existing installer there with root privileges, the same
   Kit revision and the product-owned site config. Do not copy secret values into the config.
2. Keep the desk's loopback listeners private. Prefer running the tunnel in the guest so it can reach them. If
   the tunnel stays on the Mac, use a private host-to-guest forward and test each configured origin from the
   tunnel's host. Confirm the public widget loads and the operator UI still requires access control.
3. Restart the guest and verify the desk, responder and tunnel recover. Send one synthetic notification through
   the configured notifier from inside the guest and confirm it arrives at the intended team destination. A
   working widget does not prove that the notification route works.
