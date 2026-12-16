# Company host tools the kit does not template (by design)

A fresh-agent simulation (new company repo, four services on loopback, one web product, host runner in a scratch
prefix, every job dry-run) worked from the kit alone, but these pieces of a running company still have to be written
by the user's agent from the high-level guide (`docs/COMPANY.md`, "Operating layer you build yourself"). The owner
decided the kit ships no templates for this layer (it differs per company and must stay small):

- the report router every product's `command` sink names (at-once only for `needs you` and unfixed urgent, the rest
  in one or two daily summaries);
- the off-machine backup ship command (`standards/host-operations.md` rule 7);
- the secrets tool (`standards/secrets.md`);
- the TLS proxy or tunnel in front of the watch, cashbook and hub processes, their backups and their watch monitors
  (the processes themselves install from `services/<name>/deploy/install.sh`, `standards/service-installers.md`).

The nightly fleet sync is a template now (`infra/host-runner/kit-fleet-sync`, values in `fleet-sync.json`).

The host runner schedules through Hermes cron (default) or the operating system's timers (`"scheduler": { "type":
"os-timers" }`, `infra/host-runner/kit-fleet.ts`); any other scheduler means code there. Not verified: a live Hermes
scheduler run and chat delivery from a fresh host; the host runner with launchd timers (the timers themselves ran:
`verified/host-on-macos-launchd.md`).
