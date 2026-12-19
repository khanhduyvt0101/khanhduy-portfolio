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
2. Host runner: `infra/host-runner/<host>.json` from the example (one entry per product), `install.sh --config ... install`,
   `kit-fleet plan --all`, show the owner, `kit-fleet install --all`, enable each `kit-listen-<product>` once.
   Fleet lanes (many products on one host): `lanes` in the host config, `kit-fleet lanes install`, then per product
   `kit-fleet migrate <p> --shadow`, and `--cutover` once `autopilot fleet diff` is clean (old jobs paused 7 days,
   then `purge-old` deletes them; `--rollback` before that). Restart the agent host only via `kit-gateway-guard`.
   Pinned runners (`standards/host-operations.md` rule 9): host tool `kit-release` installs each Kit revision once at
   `/opt/kit/releases/<sha>`; `runner: "pinned"` on a product makes its jobs start through `kit-release exec --repo`
   (pin = `kit.commit` of `.kit/manifest.json`, read at each start; exit 78 when missing or not installed), and
   `lanes.kitSha` pins the fleet ticks. Install the pin before cutting a product over (`kit-release install --repo
   <checkout>`, `kit-fleet install <p>` does it too); revert = change the pin after its running job drained.
   Build machines get every installed revision from `kit-release peers` (git bundle, `sync --prune` there; timer
   `kit-release-upkeep` every 10 min, prune daily with pins from `KIT_RELEASE_PINS` + the newest two); after a new
   pin run `kit-release peers` at once, else an offloaded gate on a build machine exits 78 until the next tick.
3. Report router: one host command every product names as its `command` sink (`kit-reporting`). It reads the message
   on stdin and `KIT_REPORT_PRODUCT`, `KIT_REPORT_JOB`, `KIT_REPORT_SEVERITY`; it sends at once only what the owner
   wants at once and queues the rest for the owner's summary. Its source lives in the platform repo `infra/`.
4. Off-machine backups: one ship command in the platform repo `infra/` (store, verify checksum, prune local); each
   product's backup job ends with it (standard rule 7). The forge's nightly backup (`infra/forgejo`,
   `backup.ship`) uses the same command.
   Data that must survive the host itself: `host/host-tools/vault-push` (every durable store hourly into an
   append-only restic vault on another machine; inventory the stores first, `vault-push run --seed` once, then
   `prove-append-only` and one timed `restore` per drill).
5. Forge: the company's Forgejo from `infra/forgejo/` (skill `kit-forge`, `standards/forge.md`): `install.sh`,
   `install.sh --check` clean, uptime and backup monitors in watch, a restore drill passed.
6. Hardening: the kit's `host-security` module (`kit/services/host-security/README.md`): `install --dry-run`, install in
   `observe`, NEW ssh session, `confirm`; after a clean day of `--check`, `enforce` the same way. Set
   `KIT_HOST_SECURITY_CHECK` (host.env) so the daily `security` job reports drift.
   Post-quantum (`kit/docs/standards/crypto.md`): `install.sh pq-check` must exit 0. Backups that leave the host:
   pinned age (`/usr/local/lib/kit-security/bin/age-<v>`) to `age-keygen -pq` recipients only, then `pq: true` on
   that backup. `ssh.pqOnly` only after every ssh client of the host has shown a hybrid `kex: algorithm` (`ssh -vv`);
   a macOS client needs `KexAlgorithms ^mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com` in `~/.ssh/config`.
   Vulnerability scans (same module, results through that `security` job's digest, only new findings): `vulns` (daily
   CVE scan of running images + host packages, default on; needs ~10 GB free; first run makes every image SBOM,
   later runs only new image IDs) and `surface` (weekly; list the site's own names in `surface.domains` and every
   address they may resolve to, CDN ranges included, in `surface.ips`; `surface.vantage` = an argv that runs a
   stdin script on another network, e.g. ssh to a second machine, else open ports are not probed). Prove each once:
   `install.sh scan` / `install.sh surface`, then `--check` lists their items. The support desk's weekly red-team
   (`support-chat-redteam.timer`) is installed by the desk installer, spend capped by `--max-usd`.
   Edge HSTS: set `edgeHsts.provider` + `envFile` (the DNS/edge API token file) and every zone of the account gets
   HSTS daily (`install.sh edge-hsts --dry-run` first: it names zones whose DNS-only names lack HTTPS).
   Auto-fix (what reaches the owner is only what needs a person): `kit-host-security-heal.timer` (hourly) puts back
   the confirmed sshd drop-in, firewall file/live table and upgrades config when the config is unchanged since the
   last `confirm` (a config edit always needs install + confirm; nothing while someone is logged in); prove it once by
   changing the drop-in, `install.sh heal`, `--check` shows `auto-fixed`. The daily `security` job takes patch fixes
   and High/Critical same-major minor fixes itself (72 h hold); majors, an unknown open port, a certificate within a
   week of expiry and a live leaked vendor secret come to the owner (urgent ones at once). Secrets the company issues
   itself get a `rotate` entry in the site config (README "Secret rotation"); set `KIT_SECURITY_ROTATE` (host.env) to
   `install.sh rotate leaks --config <file>` so a leaked one is rotated without a person; `install.sh rotate check`
   clean and one `rotate run <name>` per new entry prove it.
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

Generic host logic (rule 12): build it in the kit (module verb, template, kit command) and install it from a kit
checkout with the platform's values only; a company-only tool goes in the platform allowlist with its reason.

Production never runs from a checkout or work dir: install code with `host-release install <id> --repo <git>
--ref <sha>` (`/opt/<id>/releases/<sha>` + `current`), render units/scripts onto it with `host-release render`, PATH
tools with `host-release link`; restart on the copy, keep the old unit until it restarted clean.
`host-release paths` (in the host-tools `--check`) must list nothing.

A product repo must not carry its own copy of a file another installer writes (a second source of one installed file
drifts): delete the copy and point to the owner of the file.

## Stalls (nothing stuck without an owner)

Rules: `docs/standards/stalls.md`. Install the host tool `kit-stuck` (host-tools site config: watched locks with
budgets, git roots, unit globs, agent host home, site probes such as a merge train's `stuck` verb, watch check-in,
report-router commands). Add one scheduled lead agent job every 5 min whose pre-run script is `kit-stuck lead-gate`
(no model turn while nothing is stuck), delivering to the local log; it acts on each item, then `kit-stuck ack`.
A tool that ends with "a human must fix this" leaves a state file or a failed unit, never only an exit code. Prove
an install with one injected stall per class you rely on (a quiet build job, an idle lock holder, an idle agent
tool): each must show in `kit-stuck status` and be handled within its budget + 2 min. Item SLA: `kit-sla` README.

## Incidents and runbooks

Postmortem format and when one is required: `references/postmortem.md`; runbook format (rollback, restore):
`references/runbook.md`. Host runbooks: unit failing under its hardening `references/runbook-hardening-rollback.md`;
production host down, serve from the spare machine `references/runbook-emergency-host.md`.

## Done when

- Every installer's `--check` is clean (`kit-fleet-sync drift` exits 0, daily; `service-installers.md` rule 11 also
  reinstalls them nightly, company services by their own deploy command + `rollback` verb), `kit-fleet check` no drift.
- Each product row above is green or has an issue with the reason it cannot be yet.
