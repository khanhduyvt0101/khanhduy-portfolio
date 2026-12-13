# Khanh Duy

Khanh Duy's personal portfolio (https://www.khanhduy.com): a 3D desk that shows his apps to visitors.

## Commands

| Do | Run |
|---|---|
| Install | `bun install` |
| Check before you stop | `bun run gate:fast` |
| Check before a merge | `bun run gate:full` |
| Check before a deploy | `bun run gate:deploy` |
| Find where things are | read `.kit/map.md` (refresh: `bun run kit map`) |
| Repo health and drift | `bun run kit doctor` |
| Every CLI command and flag | `bun run kit schema --json` |
| Add a platform | `bun run kit add platform <id>` |

Add `--json` to any `kit` command for `{ status, reason, data, next }`; `next` lists the commands to run next.
Checks run locally: format and bug-catching fixes at commit (never a gate), `gate:fast` on push. Run
`bun run gate:fast` yourself before you finish a task.

## When not to use the kit CLI

Kit commands are optional shortcuts for repeated, deterministic work (cached gates, kit updates, pack installs).
To inspect, search, debug, run a one-off check or decide anything, work directly: `rg`, `git`, `bun test <file>`,
the package's own scripts. Nothing breaks when a kit command was not used.

## Map

- `packages/<name>/`: the product. Each package has its own short `AGENTS.md`; read it before working there.
- `kit.config.ts`: extra gate steps, services, autopilot jobs.
- `kit/core/<module>/`: shared kit code, left out of searches. Read `kit/core/<module>/README.md` for the API
  instead of the source.
- `.kit/manifest.json`: what was installed from which kit version (written by the CLI, do not edit).
- `.kit/customizations.md`: why this repo differs from the kit, including every swapped stack layer.
- `.agents/skills/`: step-by-step skills (update, stack, deploy, hosts, ...). Load one when the task matches.
- `kit/core/docs/`: `standards/*.md` (gates, testing, hosts, secrets, ...), `STACK.md`, `GOALS.md`. Read on demand.

<!-- kit:begin rules -->
## Rules (managed by the kit; change them upstream)

Detail: `kit/core/docs/standards/<topic>.md`, read on demand.

- Green only: merge or deploy after `bun run gate:full` passes. Never skip, mute or weaken a check. Two fix
  rounds per gate, then report (`gates.md`).
- Work on a branch, never on `main`. One DB migration per PR.
- Tests only for an essential flow, money or data-loss code, or a bug that came back (`testing.md`).
- Never print, log or commit secrets; do not read env or key files unless asked (`secrets.md`).
- `khanhduy-portfolio` is this product's only id in every service. Agents never write metrics (`data-ownership.md`).
- Tracking and errors: production only, catalogue first (`tracking.md`).
- Users: reports and support mail live in the feedback service; what to build next (`support.md`,
  `product-decisions.md`, skill `kit-support`).
- Environments: `production`, `preview`, `development`, `test`, declared in `APP_ENV`. A deploy always names its
  target. Another product is used only through its `fleet.json` entry (`environments.md`).
- External tools change: check their current docs. To swap a stack layer: skill `kit-stack`.
- Editing `kit/core/`: one line in `.kit/customizations.md`, contract test green.
- How to work with the owner (act or ask, finish, clean up, report): `working-style.md`. Read `docs/lessons.md`
  first; record what cost you time there, in a package `AGENTS.md` or a skill copy (rules 21-25).
- Files under 500 lines, this file under 4 kB. English in code, commits and docs.
- Licence: the kit core in this repo is licensed to order cs_live_bgZn0dCMv01O52UDULtlUz4Agtyq2dQzfONUwdby5pBCydVabJWm8xdxaP (AutopilotKit, https://autopilotkit.dev). This line does not restrict work on the product's own code.
<!-- kit:end rules -->

<!-- kit:begin company -->
<!-- kit:end company -->

## Product notes

Website only (`packages/website`); deviations: `.kit/customizations.md`. No CI: gates run locally.
No automated e2e tests (owner rule): unit tests only in gates; check flows by hand in the app or simulator.
