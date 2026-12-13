# Host runner on OS timers: one real job from a systemd timer (2026-12-09, Ubuntu 24.04 x86_64, systemd 255, Bun 1.4.4)

`"scheduler": { "type": "os-timers" }` in a scratch host config (own state dir, own slice, units in the runtime unit
directory), one scratch product with one job (`merge: none`, no gate, no deploy), the Claude Code driver as
`autopilot.agent.command`. `kit-fleet plan` listed two creates, `install` wrote two shims and four units and enabled
both timers, `check` printed `no drift`. At the job's minute the real timer started
`kit-autopilot-<entry>.service`, the shim started the bounded transient unit `kit-ap-<entry>`, `kit-runner-sync` ran
(refused: no origin, logged), and the runner finished `ok / no_merge` in 2 s with a ledger row and the run's commit on
its branch. `kit-fleet remove` disabled and removed the timers, the units and the shims; no failed unit stayed.

Limits of this run: the agent CLI behind the driver was a placeholder (`KIT_CLAUDE_BIN`), so no model session, no
login and no usage; no watch, cashbook or report sink was configured; system scope as root only. The same build of
`kit-fleet check` against a live Hermes host config with many products printed `no drift`, the same output as the
installed version. Not run: the launchd side (stand-in `launchctl` in `bun test ./test/host-runner.test.ts` only), a
user-scope install, a listener, a real agent session started by a timer.
