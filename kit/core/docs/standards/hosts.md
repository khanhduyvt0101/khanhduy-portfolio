# Standard: hosts

Applies to every machine that runs dev work, gates, builds, tests or autopilot. Numbers and formulas:
`docs/RESOURCES.md` in the kit. Procedure: the `kit-hosts` skill. There is no host command: the kit never picks a machine.

1. One machine MAY do everything (a single VPS, a Mac mini or a Windows PC). A second machine is added only for a
   capability the first lacks or for measured contention.
   Why: agent work is usually limited by agents and tokens, not CPU; hardware is rarely the bottleneck.
   Check: `bun run kit gate full --plan --json` shows which steps need a capability at all.

2. Light steps (typecheck, unit tests, web builds) MUST run on the current machine. They MUST NOT
   be sent to a Mac or another build machine.
   Why: light steps finish in seconds locally but wait in the queue of a scarce Mac or build machine.
   Check: those steps have no `host` field: `rg -n '"host"' .kit/packs kit.config.ts`.

3. A step that needs a capability (`xcode`, `simulator`, `signing`, `android-emulator`, `windows`, `linux`, `docker`, `wine`, `flatpak`: the names are the kit's, see
   `gates.md` rule 7)
   MUST declare it in `host`. A machine MAY state what it has in `KIT_HOST_CAPS` (comma separated, taken as
   written). Unset, the gate detects the operating system and what its steps ask for (`gates.md` rule 7 and
   `kit/core/gates/README.md`); `signing` and names of your own are never detected and MUST be declared. A host
   that has a tool but must not run those steps sets `KIT_HOST_CAPS` without it.
   Why: Xcode-only jobs queued behind Simulator jobs wait far longer than they run.
   Check: `bun run kit gate full --plan --json` shows `data.host` (`declared` or `detected`, and the list).

4. A step skipped for a missing capability MUST be run on a machine that has it (same commit, same command:
   `bun run kit gate full`) before a merge or release that depends on it: by hand, or through the optional remote
   command `gates.remote` (kit/core/gates/README.md; the kit's own build queue `services/buildq` is coming). Without
   it a human or an agent with access to that machine runs it. The pass stays in that machine's cache: nothing carries
   it to another host, so the first machine's gate remains `incomplete` and the release runs
   `bun run kit gate deploy --strict` on a host that has every capability its steps need.
   Why: a skipped step is reported, not passed; nothing else checks that code.
   Check: on the capable machine `bun run kit gate full --json` shows the step `ok` or `hit` and
   `data.incomplete` false.

5. Autopilot jobs MUST name the capabilities they need in `needs`. A machine without them skips the job
   (exit 75), which is not a failure.
   Why: a skip counted as a failure hides the real failure rate.
   Check: `bun run kit doctor --json` has no `autopilot-job` finding; the runner reports the skip (`autopilot.md`).

6. Heavy jobs at once on a machine MUST stay within its RAM: about 12-16 GB per iOS Simulator job (starting
   estimate; measure yours). How many autopilot runs start at once is set in the agent host.
   Why: a Simulator job can use most of the RAM of a 16 GB host; once it swaps, every job on it slows.
   Check: `maxHeavyJobs` in `hosts.json` (when kept) and the agent host's limit match the formulas in
   `RESOURCES.md`.

7. `hosts.json` is OPTIONAL and hand-written: a note of the machines, for people and agents. Nothing in the kit
   reads it, and nothing may fail because it is missing. It lives in the platform repo (`.kit/hosts.json` in a single
   product without a platform repo) and holds no secrets.
   Why: owner rule: sizing is a judgment made with the user, not by a tool.
   Check: `rg -n -i 'token|secret|password' hosts.json` returns nothing.

8. Sizing and buying decisions MUST be made by the user. An agent presents options as estimates with their
   basis and asks.
   Why: owner rule. Estimates are generic and will not match every product.
   Check: review: the options and the user's answer are in the PR or the session before `hosts.json` changes.

9. Development and build work MUST NOT slow or touch production: on a machine that also serves production, cap
   heavy development work (parallel jobs, memory) or move it to another machine, and never stop production
   processes from a development session (`working-style.md` rule 15).
   When a build queue has other machines, the production machine is its overflow only: its own queue host takes
   every job last (`services/buildq` host option `last_for: ["mem>=0"]`), and a caller that may run heavy work in
   place asks the queue first and runs in place only when no other machine can start it now.
   Why: owner rule; dev sessions on a shared box competed with the live services, and "here while there is room"
   still loaded production whenever a build machine sat idle.
   Check: review of the host's job limits against `RESOURCES.md`; `build-run --pick` for a typical gate names
   another machine while one is free.

10. Every service MUST come back by itself after a reboot. OS patches run in a low-traffic window (behind a
    maintenance page when users would see errors), and recovery is checked on the health URL afterwards.
    Why: owner rule; a patch-and-reboot left a service down until someone noticed.
    Check: reboot a non-production host and read health. Service pack: the docker driver restarts the live slot;
    the systemd driver enables only the live slot, so boot starts the last promoted release.

11. The always-on host (forge, services, the scheduler of every product's autopilot, the agent host) MAY be any
    machine the owner has: Linux, macOS (a Mac mini is a good always-on host) or Windows; desktop or server, local or
    cloud. The agent sets it up with that system's own service manager: systemd on Linux, launchd on macOS (the kit's
    service installers, the forge installer, OS timers and `infra/host-runner` by code on both), on Windows WSL2 with
    systemd on, then the Linux path. The host MUST
    stay awake, start its services and schedule with no one signed in, and come back after a power cut (rule 10).
    Procedure per system: skill `kit-hosts`, "Host on any operating system".
    Why: owner rule: the kit works on every machine the owner already has; only the autopilot schedules need one that
    stays on, whatever its system.
    Check: after a reboot with no one signed in, `os-timers.ts --check` (or `kit-fleet check`) prints `no drift` and
    every installed service answers its health URL.

## Not built yet

- Sharing gate passes between machines, a build queue with position and ETA (optional `services/buildq`, coming), and any `hosts` command.
- The kit installs no schedule on its own: the agent host's scheduler or the OS timers hold the entries of
  `autopilot schedule` (`autopilot.md`). On Windows 11 the CLI, kit tests, product gates and hooks were run
  (`docs/STATUS.md`).
- Service and forge installers drive systemd and launchd (`service-installers.md`); a native Windows service or Task
  Scheduler driver does not exist (Windows hosts use WSL2). Resource tiers (`infra/host-resources`) are systemd
  slices: on macOS nothing bounds a service's memory; the runner's job limits still apply. A launchd job cannot open
  other volumes or Desktop/Documents/Downloads (macOS privacy protection): keep checkouts and state on the system
  volume outside those folders.
