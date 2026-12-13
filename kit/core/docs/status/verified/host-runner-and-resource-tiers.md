# Host runner and resource tiers (2026-12-06, Ubuntu 24.04 x86_64, systemd 255, Bun 1.4.4, Hermes cron)

`bun test ./test/host-runner.test.ts`: shim and listen-unit text, plan (create/keep/update/remove, write only what
differs, on-demand shims), config validation, and `kit-runner-sync` against real git repos (fast-forward, refuses a
dirty checkout and local commits). On a live host that runs many products the template's `kit-fleet` produced the same 129
shims and listen units as the host's previous hand-kept generator (only the header comment differs) and the same 113
scheduler entries, then replaced it; `install.sh --check` and `kit-fleet check` reported no drift after the install.
`infra/host-resources` ran as the template for a host that already had its own tiers (same slice names and keys);
the template's `install.sh` itself was not run on a fresh host. Not run: a scheduler other than Hermes cron.
