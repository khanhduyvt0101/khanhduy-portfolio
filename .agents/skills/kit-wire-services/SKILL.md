---
name: kit-wire-services
description: Use when wiring watch, cashbook, feedback into a product.
---

# kit-wire-services

Use when a product must start reporting: errors and events, money, user feedback. The kit ships three
self-hosted services, each with a client the product imports: watch (`kit/core/watch` -> `services/watch`),
cashbook (`kit/core/cashbook` -> `services/cashbook`), feedback (`kit/core/feedback` -> `services/feedback`).
Each layer below states the capability and the outcome to verify. If the product swapped a layer (recorded in
`.kit/customizations.md`), keep the outcome and follow skill `kit-stack` for the wiring. Rules:
`kit/core/docs/standards/secrets.md`, `naming.md`, `data-ownership.md` (who owns which data), `environments.md`.

Setting a secret or a variable is done with the tool of the runtime that hosts the package: check that tool's
current official docs or `--help` first. Never copy such a command from memory.

## Conventions

- Run from the product repo root on a branch. Pass `--json` to every `kit` command and follow `next`.
- The product id is the only identifier: the identical string in `fleet.json`, the error tracker's project,
  the cost guard's client and the autopilot ledger. No suffix, prefix or other casing.
- Agents never write metrics, costs or issue state. Only SDK calls from the running app do.
- The clients are TypeScript source importing siblings with `.ts` paths: a package that imports one and is
  typechecked needs `allowImportingTsExtensions` (allowed with `noEmit` or `emitDeclarationOnly`, as in
  `kit/core/config/tsconfig.base.json`); a package that emits JS bundles them instead of compiling them with `tsc`.

## Steps

0. Which services: a company chooses its services one by one, and a product works with any of them absent (the
   client of an absent service is a quiet no-op and the gates stay green). Ask the user which of watch, cashbook and
   feedback they want; `bun run kit services list --json` in the company repo shows what each does, what it needs
   (RAM, ports, accounts) and whether it is installed and healthy. A chosen service that is not installed:
   `bun run kit services install <name> --json` there (on the service's machine), then
   `bun run kit services check <name> --json`. Below, do only the layers of services that exist. For an absent one say
   so in the production config instead of leaving it empty: `CASHBOOK_URL=none` (unset, production refuses to run
   paid calls unguarded), `FEEDBACK_URL=none` and no widget; watch needs nothing (no `WATCH_KEY` = nothing sent).
1. Read the id: `product.id` in `.kit/manifest.json`.
2. Confirm it is in the fleet: `bun run kit doctor --fleet <platform-repo>/fleet.json --json`. Verify: no
   `fleet-unknown-id` finding, and the entry's `services` name this id. Missing: add the entry on a branch in
   platform repo, open a PR, and stop until it is merged.
3. Build the work list: the env names each pack needs are in `.kit/packs/<id>/pack.json` under `wire.env`
   (name, kind, required, package). Doctor does not check whether they are set.
4. Errors and events (default: watch, `kit/core/watch/<runtime>/README.md`).
   - Capability: the app reports unhandled errors and named events with the product id and the release.
   - Add the init from the README at the entry point of each package. Non-secret config (endpoint, project,
     release) goes into the package's config file.
   - Verify: step 9 shows a marker error and event under the exact product id.
   - Uptime monitors (`watch uptime set`, `services/watch/docs/OPERATIONS.md#uptime`): a store listing is type
     `appstore` with the numeric app id (one shared lookup, 30 min), never an `http` probe of `apps.apple.com`
     (rate-limited per IP: false "down"); a `/go` store redirect checks only our own 3xx (`follow_redirects: false`,
     `location`). A 429 never counts as down.
5. Money (default: cashbook, `kit/core/cashbook/README.md`).
   - Capability: every paid outbound call is checked against a budget before it runs and recorded after, in
     EVERY environment, tagged with its real environment; revenue entries carry the tag too. Guard and budgets
     apply to cost only.
   - Find the calls (`rg -n 'fetch\(' packages --glob '!**/*.test.*'`, plus the paid SDKs the package imports)
     and wrap each with the module's `guard()` or `guardedFetch()`. Client id = product id.
   - Budgets live in the cashbook service, never in app code.
   - Verify: step 9 shows one guarded call recorded under the exact product id.
6. Feedback (`kit/core/feedback/README.md`). Two kinds, two owners; the product stores neither:
   - `report` (bug, idea, question, praise, with screenshots and a status): the web widget, the Discord modal or
     the native form sends it through `core/feedback` to `services/feedback`. Mount the route and the UI from the
     README; set its env names (step 7). Only production sends; every other environment captures.
   - `signal` (thumbs, cancel or paywall reason, corrections): one watch event, never sent to the service.
   - Verify: step 9 shows the marker report in the feedback service.
7. Secrets and variables (the secrets store of the hosting layer).
   - Capability: each `wire.env` name is set by name in the runtime that runs the package; the value comes from
     stdin, a file or the tool's own prompt.
   - Declare every name the code now reads in the package's env schema. Verify: a missing name fails at boot
     or build, not at the first event; the tool lists the names (names only).
   - No value available: one checklist item per name, continue with the next layer.
8. Contract tests (protocol level, no network to production): every path under `wire.checks` of each pack,
   for example `bun test kit/core/watch/js/contract.test.ts`. Verify: all pass.
9. One real event per layer. Telemetry and reports leave only `production` (other environments print or
   capture them), so use the first production deploy; before it, test watch from a non-production run with the
   escape hatch of `kit-tracking` section 1. Cost is recorded from any environment.
   - Trigger one test error and one event with a unique marker string, for example `wire-check-<date>`.
     Submit one report with the same marker. Make one guarded call (or the documented no-cost probe).
   - Confirm arrival once, about a minute later, no poll loop: `bun run kit context --job bugfix --json`
     holds the marker issue and report (`data.briefing`). A service listed in `data.unavailable` is not
     wired for reading yet (`services` in `kit.config.ts`): check in the service's own UI instead.
10. `bun run kit gate full --json` exits 0. Commit, open a PR listing the env names added (names only).

## Stop and ask

- Exit `2` (login) or `3` (human task): finish the other layers, add each item to one human checklist,
  present it once, stop.
- A secret value would have to be typed, printed, passed on a command line or guessed by you.
- An account, project or key for a layer does not exist yet, or creating it costs money.
- The product id is not in `fleet.json`, or a service knows the product under a different id.
- Events arrive in a different project or environment than intended (for example a dev database).
- A contract test or the gate fails after 2 fix rounds (exit `5`). Exit `1`: report and stop.

## Done when

- Every required `wire.env` name is set, or is an open item on the checklist.
- Every wired module's contract test passes.
- The marker error, event, report and one guarded call are recorded under the exact product id.
- `git diff main --stat` shows no file holding a secret value; `rg -n '<marker>'` prints nothing.
- Reported per layer: wired, env names set, contract test result, first event seen; then open checklist items.
