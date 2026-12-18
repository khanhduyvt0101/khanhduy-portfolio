---
name: kit-hosts
description: Use when choosing machines for dev, builds, autopilot.
---

# kit-hosts

Use when the user asks which machines the products need, or a gate step has no machine that can run it. You
find out what exists, estimate, ask, and write down what the user chose. There is no host command, and the kit
never decides for the user. Rules: `kit/core/docs/standards/hosts.md`.

Numbers and formulas live in one place: `kit/core/docs/RESOURCES.md` (`docs/RESOURCES.md` in a kit checkout).
The default stack and its vendors' pricing pages: `kit/core/docs/STACK.md`. Do not restate either from memory.

Inspecting a machine uses that operating system's own tools: check their current official docs or `--help`
first. This skill names what to find out, not the command.

## Conventions

- Everything you present is an ESTIMATE, not a measurement of the user's machines. Say so, and give the basis of each number.
- Never state a vendor price as a fact. Link the vendor's own pricing page (or `kit/core/docs/STACK.md`) and let the
  user read the current figure.
- Do not buy, rent, install or reconfigure anything.
- One machine is a valid answer.
- `hosts.json` is optional and hand-written. Nothing in the kit reads it. No secrets in it.

## Steps

1. Inspect the current machine. Outcome: OS and version, CPU architecture, core count, RAM, free disk, and for
   each tool the installed packs need (Bun, git, a container runtime, the platform build tools) whether its
   version query answers. A missing tool is an answer, not an error.
2. Map what you found to capabilities, the names gate steps (`host`) and autopilot jobs (`needs`) use:

   | Capability | The machine has it when |
   |---|---|
   | `macos`, `linux`, `windows` | the operating system (always detected) |
   | `xcode` | it runs macOS and the Apple build tools answer |
   | `simulator` | `xcode`, and at least one iOS Simulator runtime is installed |
   | `signing` | the signing identity is installed (ask the user; do not list keychains). Declared, never detected |
   | `android-sdk` | the Android SDK directory is set and exists |
   | `android-emulator` | the Android SDK with its emulator, plus Java and hardware acceleration |
   | `docker` | the container runtime is installed and its daemon answers |

3. See what the products need: `bun run kit gate full --plan --json` in each product. Outcome: the list of
   steps with a `host` field. No such step: no extra machine is needed for gates.
4. Ask the user the questions under "Questions to ask the user" in `kit/core/docs/RESOURCES.md`, in one message, plus:
   which machines may be used, and how each is reached. Stop until the user answers.
5. Inspect the other machines the same way, only through the access the user gave you. Outcome: step 1 and 2
   for each machine.
6. Estimate with the formulas in `kit/core/docs/RESOURCES.md`: RAM for heavy jobs at once (`maxHeavyJobs`), disk for
   build caches, concurrent agent runs, AI accounts. Outcome: one number per machine, each with its source row.
7. Present two or three options. For each: the machines, the role of each, what runs where, which steps would
   stay unchecked, the numbers used and their basis, and what it costs the user (money or waiting; money as a
   question or a link, not a figure). Typical set:
   - A. One machine does everything: whatever the user has (a Mac mini, a Windows PC, a Linux server or VPS).
     State which capabilities are then missing.
   Every option puts the company forge (skill `kit-forge`) on the always-on machine that runs the services: about
   0.2-0.3 GB of memory idle, capped at 1.5 GB, plus disk for the repos and one local backup. It needs no build
   machine of its own: there are no forge CI runners (`standards/forge.md` rule 6).
   - B. The current machine for dev, autopilot and services, plus one build machine for the missing capability.
   - C. As B with more RAM or a second build machine, when several heavy jobs must run at once.

   Ask which option the user wants. Stop until the user answers.
8. Only after the answer, and only if the user wants the note, write `hosts.json`: in the platform repo root, or
   `.kit/hosts.json` in a single product without a platform repo. On a branch. Shape:

   ```json
   {
     "machines": [
       { "id": "<name>", "os": "linux", "arch": "x64", "cores": 8, "ramGb": 16, "diskFreeGb": 120,
         "capabilities": ["docker"], "reach": "local", "roles": ["dev", "autopilot", "services"],
         "maxHeavyJobs": 1 }
     ]
   }
   ```

   `reach` is `local` or the alias the user gave. `roles`: `dev`, `build`, `autopilot`, `services`, `forge`.
   Verify: every value was inspected, not assumed.
9. Gates detect the OS and the probed capabilities by themselves; `KIT_HOST_CAPS` (comma separated) replaces
   that list, and is the only way to declare `signing`. The autopilot runner matches a job's `needs` the same
   way (`autopilot.hostCaps` first, then `KIT_HOST_CAPS`, else the detected capabilities). Ask the user to set it on each machine
   where the shell and the scheduler read their environment (a human step). Verify: on that machine
   `bun run kit gate full --json` lists only the steps it lacks in `data.needsHost`.
10. Steps in `data.needsHost` must be run on a machine that has the capability: same commit,
    `bun run kit gate full`, or set the optional remote command `gates.remote` (`kit/core/gates/README.md`).
11. Production machine with a build queue (`hosts.md` rule 9): it is the overflow, not the first choice. Its own
    `services/buildq` host gets `last_for: ["mem>=0"]` (every job takes it last, never a wait), and any wrapper that
    runs heavy work in place when there is room asks the queue first (`build-run --pick` with the job's caps) and
    stays in place only when no other machine can start it now. Deploy steps that need this machine stay local.
    Verify: a typical gate's `--pick` names another machine while one is free; its `placed_why` says `last_for`.
12. For autopilot, set each job's `needs` (`kit-autopilot-setup`) and the agent host's limit on parallel
    scheduled jobs (`kit-agent-host`) from the estimate the user accepted. Account limits are the host's too.

Host on any operating system: `references/any-operating-system.md`

## Stop and ask

- The user has not answered the questions or has not chosen an option.
- Any decision that spends money, or installs or changes something on a machine: it is the user's step.
- A machine can only be reached with credentials you do not have. Never guess hostnames or credentials.
- A number you need is not in `kit/core/docs/RESOURCES.md`: say it is unknown instead of inventing one.

## Done when

- The user chose an option, and `hosts.json` (if they want one) records the machines as inspected.
- `KIT_HOST_CAPS` is set on each machine, or the request is in `.kit/human-checklist.md`.
- Every step with a `host` has a machine that can run it, or the user accepted that it stays unchecked.

Report: the chosen option, the machines with roles and capabilities, steps with no capable machine, open
human items.
