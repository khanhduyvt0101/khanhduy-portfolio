---
name: kit-host-ops
description: Use when setting up or auditing a product host's ops.
---

# kit-host-ops

Set up, or audit, the machine that runs the products' production, staging and autopilot. Rules:
`kit/core/docs/standards/host-operations.md`. Templates in the platform repo: `infra/host-runner/` (autopilot
scheduling), `infra/host-resources/` (resource tiers) and `infra/forgejo/` (the company forge). Machine choice comes
first (`kit-hosts`). Every installer the kit ships has the same verbs and exit codes (`install`, `--check`: 0 healthy,
1 drift, 3 not installed, `uninstall`): `kit/core/docs/standards/service-installers.md`.

Commands of systemd, container tools and the agent host change between versions: check the installed version's docs
before writing a unit or compose key. Never restart a production process to apply a setup change; it moves on its next
release.

## Set up a host

1. Resource tiers: size `infra/host-resources/systemd/*.slice` with the owner (README there: measure first), one
   `prod-<product id>.slice` per product that runs production here. Branch, merge, `install.sh` on the host,
   `install.sh --check` clean.
2. Host runner: `infra/host-runner/<host>.json` from the example (one entry per product), `install.sh --config ...`,
   `kit-fleet plan --all`, show the owner, `kit-fleet install --all`, enable each `kit-listen-<product>` once.
   Fleet lanes (many products on one host): `lanes` in the host config, `kit-fleet lanes install`, then per product
   `kit-fleet migrate <p> --shadow`, and `--cutover` once `autopilot fleet diff` is clean (old jobs paused 7 days,
   then `purge-old` deletes them; `--rollback` before that). Restart the agent host only via `kit-gateway-guard`.
3. Report router: one host command every product names as its `command` sink (`kit-reporting`). It reads the message
   on stdin and `KIT_REPORT_PRODUCT`, `KIT_REPORT_JOB`, `KIT_REPORT_SEVERITY`; it sends at once only what the owner
   wants at once and queues the rest for the owner's summary. Its source lives in the platform repo `infra/`.
4. Off-machine backups: one ship command in the platform repo `infra/` (store, verify checksum, prune local); each
   product's backup job ends with it (standard rule 7). The forge's nightly backup (`infra/forgejo`,
   `backup.ship`) uses the same command.
5. Forge: the company's Forgejo from `infra/forgejo/` (skill `kit-forge`, `standards/forge.md`): `install.sh`,
   `install.sh --check` clean, uptime and backup monitors in watch, a restore drill passed.
6. Hardening: the kit's `host-security` module (`kit/services/host-security/README.md`): `install --dry-run`, install in
   `observe`, NEW ssh session, `confirm`; after a clean day of `--check`, `enforce` the same way. Set
   `KIT_HOST_SECURITY_CHECK` (host.env) so the daily `security` job reports drift.
7. Model retirement: one weekly no-LLM job in the platform repo (standard rule 10) reads the AI vendors' retirement
   pages and their per-model usage metrics for every company project (last two weeks) and reports only models
   retiring within 60 days. Dates that came only by vendor mail go in a small file next to the job. Before switching
   a product to the named successor, make one real call on the product's exact API: a successor can exist on one
   vendor API and not yet on the streaming or speech API the product uses.

## Audit a product (one row per product)

| Check | Where it must be | Fix in |
|---|---|---|
| production processes in `prod-<id>.slice` | product units / compose | product repo install script |
| staging in `work-staging.slice`, own stores | product units / compose, `kit doctor` | product repo |
| every host file has a source + `--check` | product `ops/` installer | product repo |
| backup ends with the ship command, restore test written | product backup unit + docs | product repo |
| every timer sends a watch check-in | product units | product repo |
| report sink = the host router | `kit.config.ts` | product repo |
| shared tool: dev/tests refuse production, restart waits for quiet | product release command, tests | product repo |
| autopilot entries only from `kit-fleet` (no product copy of `kit-listen-*`) | `infra/host-runner/<host>.json` | platform repo |
| no model it calls retires within 60 days (weekly job, standard rule 10) | the job's last report | product repo |
| repo on the company forge, default branch requires `kit/gate-full` (`kit doctor`: no `forge-*` finding) | forge protection, `fleet.json` repo URL | skill `kit-forge` |

A product repo must not carry its own copy of a file another installer writes (a second source of one installed file
drifts): delete the copy and point to the owner of the file.

## Done when

- Every installer's `--check` prints no difference (`infra/forgejo/install.sh --check`: `forgejo: no drift`),
  `kit-fleet check` prints `no drift`.
- Each product row above is green or has an issue with the reason it cannot be yet.
