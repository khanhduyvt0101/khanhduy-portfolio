# Run a company with the kit

For a coding agent that receives this kit on a fresh machine together with the owner's own accounts (git host,
hosting/DNS, domain, chat, model accounts). The end state: one company repo, the self-hosted services, one host that
runs every product's autopilot, the owner looking at one hub and hearing only what needs them. Each step names the
skill that holds the procedure; this page is the order and the map. `KIT` = a checkout of this repo.

## The shape

| Piece | Where it lives | Kit source |
|---|---|---|
| Company repo: `fleet.json`, `kit.company.ts`, company rules, host installers | one repo per company | `kit init platform` |
| watch (errors, events, uptime, cron check-ins, run events), cashbook (cost, revenue, budgets, guard), feedback (in-app + mail reports), hub (one UI, pulls from the others) | the company repo, `kit/services/<name>` | `kit add modules <name>-server` |
| buildq (optional: a second machine for builds the host cannot run) | same | `kit add modules buildq-server` |
| Forge: every repo's git host (Forgejo on the company host; GitHub only as publish mirrors), branch protection requiring `kit/gate-full`, nightly off-host backup | the company host, installed from the company repo `infra/forgejo` | `kit init platform` (or `kit add modules forgejo`); skill `kit-forge`, `standards/forge.md` |
| Product repos (code, gates, release command, `autopilot.jobs`) | one repo per product | `kit init product` |
| Product host: resource tiers, the scheduler entries of every product, runner checkouts | one always-on machine of any OS: Linux, macOS (e.g. a Mac mini) or Windows with WSL2 (`standards/hosts.md` rule 11) | company repo `infra/host-resources`, `infra/host-runner` |
| Agent host: runs sessions (and, if it can, schedules and delivers chat messages), holds model accounts | the product host | Hermes Agent, Claude Code or Codex (skill `kit-agent-host`); without a host scheduler the OS timers of `kit/core/autopilot/schedulers/os-timers.ts`; without chat a webhook or mail `command` sink |

## Order

0. **Ask once.** Collect every human item in `.kit/human-checklist.md` (format: skill `kit-bootstrap`) and present
   them in one message: company domain with DNS at the host, the mailbox `team@<company domain>`, the forge
   (hostname, how people reach it, where its backups go; skill `kit-forge`) or a GitHub org if the owner keeps GitHub,
   hosting account + deploy token, chat for reports, model account(s), which machines exist (skill `kit-hosts`), the
   default stack or a swap (`STACK.md`). Nothing below that needs a login, money or an account waits on the others.
1. **Company repo.** `bun $KIT/core/cli/src/main.ts init platform --id <company> --name <Name> --domain <domain>
   --company <company> --dir <dir> --json`, then `bun install`, `bun run kit doctor --json`. `init` leaves the tree
   uncommitted: make the first commit. Then the forge, before any product repo (skill `kit-forge`, "Set up";
   `standards/forge.md`): fill `infra/forgejo/forgejo.json`, install it on the company host, and push the company
   repo to it as its first repo. Keeping GitHub instead is a recorded swap (`STACK.md`, Git host).
2. **Services.** Ask the owner which services they want; none is required and a product works without any
   (`bun $KIT/core/cli/src/main.ts services list --json`: what each does, what it needs, is it installed and healthy).
   In the company repo add the modules of the chosen ones, e.g. `bun run kit add modules watch-server cashbook-server
   feedback-server hub-server --json`, `bun install`, `bun run gate:full` (needs `python3` on the machine: the cashbook `cost-log`
   client is tested there; without it two cashbook tests fail). Each service's README has "Running locally" and the
   settings to decide (`kit/services/<name>/README.md`; feedback deploys as an edge Worker,
   `kit/services/feedback/docs/OPERATIONS.md`). Run them on the always-on machine behind your own TLS proxy or tunnel
   (watch, cashbook and hub bind loopback by default); hub login mail goes through `kit/services/watch/mail-relay`.
   Install each chosen one on its machine with `bun run kit services install <name> --json` (its own user, unit and
   bounded slice; `standards/service-installers.md`), prove it with `bun run kit services check <name> --json`; the
   proxy or tunnel, backups and monitors around it are yours (`standards/host-operations.md`). Then the hub (skill `kit-hub`): one hostname, one allow-list, read tokens only.
3. **Product host.** In this order: resource tiers (`infra/host-resources/README.md`); the agent host with a lean
   profile for unattended runs (skills `kit-agent-host`, `kit-autopilot-setup` step 2); the report router (below);
   the host runner (`infra/host-runner/README.md`, skill `kit-host-ops`), including a clone of this kit at
   `<stateDir>/kit`, which `ops-followup` and `kit-record` run from.
4. **Each product.** Skill `kit-bootstrap` end to end: the `fleet.json` entry first, `init product` (the full skeleton unless
   `--platforms` narrows it), services wired
   (`kit-wire-services`), first deploy (`kit-deploy`), then `kit-autopilot-setup` and `kit-fleet install <product>`.
5. **Keep it running.** Nightly: `bun run fleet:update -- --root <dir with one checkout per product>` in the company
   repo applies the kit update in each checkout; gate, open a PR and merge each one (skill `kit-update`). Your own
   fleet may follow the kit's `main` for speed; tag a version only on a commit all products ran green on
   (`standards/naming.md` rule 11, README "Versions and updates"). Then
   `kit-fleet doctor --all` (release preflight per product). Every fix made outside a run ends with
   `kit-record` (`infra/host-runner/README.md`). Pause one product with the file `PAUSED.<product>` in the runner's
   state directory. Owner asks are only money, identity, legal, destructive or device (`standards/autopilot.md` rule 17).

## Runner environment (one env file per product on the host, names only in git)

| Name | Without it |
|---|---|
| `WATCH_URL` (or `services.watch.url` in `kit.config.ts`) | no run events, no issue states |
| `WATCH_KEY` (the product's watch ingest key) | runs never reach watch, so the hub shows no autopilot runs |
| `WATCH_WRITE_TOKEN` | issue work states (`claimed`, `fixed`, `released`) are not written |
| `WATCH_TOKEN` (the product's own read token) | the urgent precheck and `listen` see no urgent issues |
| `CASHBOOK_URL`, `CASHBOOK_CLIENT`, `CASHBOOK_SECRET` | agent-run cost stays in the ledger only |
| `KIT_AUTOPILOT_ENV=production` (or `environment` in the host-runner config) | cost is not booked in cashbook |
| `KIT_HOST_CAPS` | capabilities are detected; `signing` is never detected, so a job that needs it is skipped |

## Operating layer you build yourself

The kit ships no templates for this layer, on purpose: it differs per company and is small (exceptions, because
every company needs the same one: the forge `infra/forgejo` and the nightly Kit sync `infra/host-runner/kit-fleet-sync`). Build each piece in the
company repo `infra/` in your own way, as plain as it can be, and judge it by the goal and must-haves below.

### Owner reports
- **Goal:** the owner hears only what needs them, and hears it once.
- **Must-haves:** urgent items (needs a human, unfixed urgent outcome) go out at once; everything else is batched into
  at most two summaries a day; resolved items drop out of the next summary; items already known or decided stay
  quiet. Every product's `report.sinks` points at the same router (skill `kit-reporting`, `standards/reporting.md`).
- **Pitfalls:** a second old sender (collector, old alert script) still posting next to the router; routine success
  or a retry reported as news.

### Nightly Kit sync across products
- **Goal:** every product runs the same Kit revision, without anyone watching.
- **Must-haves:** one Kit sha for all products in a run; a product in the middle of a release is skipped and picked
  up next night; each product is gated and merged like any change (skill `kit-update`); only failures are reported.
- **Pitfalls:** merging while a release runs (the release ships a tree nobody gated); a red Kit main blocks every
  product, so keep Kit's own full check green before the sync starts.
- **Template:** `infra/host-runner/kit-fleet-sync` with your values in `infra/host-runner/fleet-sync.json` (from
  `fleet-sync.example.json`: Kit and platform repos, report router, per-product release guards, timers):
  `infra/host-runner/kit-fleet-sync install --config infra/host-runner/fleet-sync.json`, then `--check` clean.

### Backups
- **Goal:** losing the host loses no data.
- **Must-haves:** a copy off the host; a checksum written with each copy and verified on arrival; old copies pruned
  on a schedule; a restore actually tested, not assumed (`standards/host-operations.md` rule 7).
- **Pitfalls:** a backup job that silently never fired; a backup that sits on the same disk it protects.

### Secrets
- **Goal:** one place for every secret, and none of them ever visible.
- **Must-haves:** one store for the host and local work; values injected into the process that needs them, never
  printed to logs, chat or agent output; nothing secret in git, only names (`standards/secrets.md`).
- **Pitfalls:** a missing value fails quietly: without `WATCH_KEY` runs never reach watch and the hub goes blind
  (table above). Check presence by name, never by printing the value.

### Service hosting (watch, cashbook, hub)
- **Goal:** the services stay up through restarts and deploys.
- **Must-haves:** behind your own TLS proxy or tunnel (they bind loopback); restart-safe after a crash or a host
  reboot; a deploy causes under one minute of downtime; one install script with a check mode per service.
- **Pitfalls:** deploys must never be offloaded to a build machine: build there if you like, deploy from the host
  that runs the service; a fix made by hand (or an ops follow-up) is closed only after the failing step re-ran and
  passed.

### Growth
- **Goal:** each product is found through a channel measured to the sale; effort goes where the numbers are, and
  nothing risks a locked account or a legal claim (`standards/growth.md`, skill `kit-growth`).
- **Must-haves:** search console and webmaster tools verified for every product domain, sitemap submitted, an
  `llms.txt`; first touch kept to sign-up and purchase; search numbers collected into watch by a script, never an
  agent (`standards/data-ownership.md`); the `blog` job picks its work from those numbers; one launch pass per
  product with the checklist; each product's `docs/growth.md` lists its channels with a status and a review date.
- **Pitfalls:** counting posts and views instead of sales; bulk thin pages that drag the domain down; borrowed
  channels (social, community, listening) left running after their numbers or their accounts died; a queue nobody
  reads. Social posting and community replies are the owner's choice, off by default, never part of the kit.
- **Tools:** a social poster and a demo and promo video tool are included and optional (`INCLUDED-TOOLS.md`,
  `kit tools add`, skill `kit-install-tools`); swap in any other poster or video tool.

## Quick check of a fresh setup

```sh
bun run kit doctor --fleet <company repo>/fleet.json --json    # in each product: id known
bun run kit gate full --json                                   # in each product and the company repo
bun run autopilot run <job> --dry-run --json                   # every job: prompt + filled agent command
kit-fleet plan --all && kit-fleet check                        # scheduler entries = the repos
kit-fleet doctor --all                                         # each product can release from this host
```

Then one real event per service (skill `kit-wire-services` step 9) and one `kit-record` that shows on the hub's
Autopilot page.
