# Machines and sizing

The kit does not sell, provision or choose infrastructure. This page says what to measure and gives starting
values and simple formulas so an agent can prepare options. **Every number here is a starting estimate, not a
measurement of the user's machines. Ask the user; do not decide for them.**
Procedure: the `kit-hosts` skill. Rules: `docs/standards/hosts.md`. There is no host command. Prices of machines
and plans are not on this page: `docs/STACK.md` has dated ones, and the vendor's own page is checked before
any advice.

The kit runs entirely on the owner's own machines, for example one Linux server, a Mac, a Windows box and a
Linux build box. One machine alone is a valid setup. The CLI, gates and runner are written for macOS, Linux and
Windows (on Windows 11: CLI, tests, product gates and hooks run; `docs/STATUS.md`).

## Inputs to collect

- Products: how many, and which platforms each has (web, mac, ios, android, discord, service, windows).
- Agents: how many run at once (people with interactive sessions plus autopilot jobs).
- Machines that already exist: os, arch, cores, RAM, free disk, installed tools.
- Budget, and whether a new machine or a rented one is acceptable.
- AI accounts: how many, and which plan.

## What to measure

Measure on the user's own machines before and after adopting; replace the starting values below with these.

| Fact | How to measure |
|---|---|
| RAM peak of one iOS Simulator or Android emulator job | the OS's memory monitor during one `kit gate full` of a native product |
| Build cache per native product | size of the product's build and package caches after a full gate |
| Gate time per platform | `bun run kit gate full --json` duration, cached and uncached |
| Time a job waits vs runs | timestamps of the job runner or agent host the user already has |
| Agent host load | CPU, available memory and disk at the busiest hour, and runs at once |
| AI account limit stops | how often the agent host reports a usage limit, per account |

## Starting values (estimates)

| Fact | Starting value |
|---|---|
| One iOS Simulator job | 12-16 GB RAM at peak; more for large apps |
| One Android emulator | Linux x86_64 with KVM, about 8 GB RAM |
| macOS plus Xcode, idle | about 4 GB RAM |
| Build cache of one native product | tens of GB per copy; share one cache per product (`standards/builds.md` rule 3) |
| Web gate, whole run | about one to two minutes; no build machine needed |
| watch, cashbook and the hub together | one small machine (about 8 GB RAM) |

## Formulas (estimates)

- **Mac RAM for iOS.** `ramGb >= simJobGb x simulatorJobsAtOnce + 4`, with `simJobGb` measured (start with 13).
  So a 16 GB Mac runs one Simulator job at a time; 32 GB runs two.
- **Heavy jobs on a machine.** `maxHeavyJobs = max(1, floor((ramGb - 4) / simJobGb))` for Simulator work.
  For Android emulators use 8 GB per job (estimate).
- **Disk on a build machine.** `cache per native product x nativeProducts + one worktree per running job + OS and
  tools`. A shared cache per product needs far less than one cache per worktree.
- **Agent host.** Start with 2 to 3 concurrent runs on an 8 vCPU / 16 GB machine (the limit is set in the agent
  host) and raise it while CPU stays under about 50% and available memory stays above about 4 GB.
- **AI accounts.** Usage limits, not CPU, usually cap concurrent runs. If runs stop on a limit, plan fewer
  concurrent runs per account or more accounts. Account limits belong to the agent host (skill
  `kit-agent-host`).
- **Web only.** Web gates are light. No build machine is needed.

## Example: one machine

- **One Linux server (about 8 vCPU / 16 GB), web and service products.** It does dev, gates, autopilot and the
  internal services. `KIT_HOST_CAPS=docker`, or unset (detected). Nothing is skipped.
- **One Mac (Apple Silicon, 16 GB or more), any mix including iOS and macOS.** It does everything.
  `KIT_HOST_CAPS=macos,xcode,simulator,signing,docker` as installed (unset: all but `signing` are detected). With 16 GB keep one Simulator job at a time,
  and expect agents to wait on it when several products have iOS gates.
- **One Mac mini (or any Mac, a Windows PC with WSL2, a Linux desktop) as the always-on host.** The same as the
  rows above for its system; the host set-up per system is in skill `kit-hosts`, "Host on any operating system".
- A single Linux server cannot run `xcode`, `simulator` or `signing` steps. `kit gate` skips them, reports the
  gate as `incomplete` (`data.needs`) and exits 5 with `--strict`; they stay unchecked until a Mac exists.

## Example: dev machine plus build machines

- **Linux server** (roles dev, autopilot, services): agents, web gates, internal services.
- **Mac** (role build): `xcode,simulator,signing`. `maxHeavyJobs` from the RAM formula.
- **Linux box** (role build): `android-emulator,docker`.
- **Windows box** (role build): `windows`.

The kit does not send work to another machine. A person or an agent with access to that machine checks out the same commit
there and runs `bun run kit gate full`. Steps that already passed are cache hits per machine.

## What to do before adding hardware

- Waiting is usually the limit, not CPU: native jobs queue behind each other far longer than they run. Cut
  Simulator runs first: one smoke test per PR, the matrix only in the nightly `extended` gate
  (`standards/builds.md` rule 4).
- Keep Xcode-only and web steps off the Simulator Mac (`standards/hosts.md` rule 2).
- Leave disk room for one worktree per running job.

## Questions to ask the user

1. How many products, and which platforms does each one have now and within the next months?
2. How many agents should run at the same time, at most?
3. Which machines do you already have (os, RAM, disk), and which may the kit use?
4. Is there a budget for a new or rented machine? Is waiting in a queue acceptable instead?
5. How many AI accounts are available for unattended runs?
6. Where must signing keys live? (That machine gets the `signing` capability.)

Present two or three options with the basis of each number, mark each as an estimate, and wait for the answer.
Re-measure after adopting, from the runner ledger (`docs/standards/autopilot.md`).
