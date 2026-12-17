---
name: kit-release
description: Use when releasing. Reuse gate full, roll out, roll back.
---

# kit-release

Use when a platform release is run or a rollback must be handled. The ordered steps of one deploy are in
`.agents/skills/kit-deploy/SKILL.md`. Rules (reuse of `gate full`, no tests at release time, scripted rollback
decision, one migration per PR, no open session during an external wait): `kit/core/docs/standards/deploy.md`.
Release speed (one batched release, deploy gate only, parts rolled out together, old clients kept working):
`deploy.md` rules 2, 18, 19 and `gates.md` rules 10-13; follow them, do not invent another flow.

The scripts below are the default stack's and ship in the packs. They call external tools (hosting CLI, build,
signing, store tools): never copy such a command from memory; check the tool's current docs or `--help` and the
script header. Swapped hosting, signing or store layer: skill `kit-stack` and the package `AGENTS.md`.
Announcing: demo videos and marketing have included, optional tools (`STACK.md`, Operations;
`kit/core/docs/INCLUDED-TOOLS.md`): ask the user; if wanted, follow that file. Growth
work in general: skill `kit-growth`.
Store and desktop apps (signing, notarization, testers, review, phased rollout, update feeds): `kit-app-release`.

## Cadence, order and client apps

- Web, API, bot and service changes release automatically after the green merge. Store apps and direct-download
  macOS batch merged work into one scheduled release. Across repos: backend first, then clients.
- Client apps: before shipping, upgrade the production version to the new build and prove data and sign-in
  survive, on a Simulator/emulator (install the production build, then the new one over it, no uninstall); never
  ask for a physical device for this proof. For mobile, include that proof in the one representative run (`testing.md` rule 10). After release,
  run the key flow on the live build and see its events and errors tagged with it.
- When a store release is live, update the product website and listing metadata that point to it. The kit
  schedules no bulk email; posts only through an owner-enabled growth extension point (`growth.md` rule 6).

## Steps

1. Confirm the gate: `bun run kit gate deploy --strict --platform <pack> --json` on the commit to release, alone
   (it holds every `full` step; never `gate full` first, never inside the heavy slot: `deploy.md` rule 2, `gates.md`
   rule 7). Verify: exit 0, `data.needsHost` is empty, the steps `full` proved are `hit`.
2. Preview where the script has a dry run (see the platform below). Verify: the printed plan names the restore
   point, the gradual step, the observation window and the decision.
3. Run the platform's release script. Verify: its exit code is 0. Exit `5` means it rolled back: go to
   "On rollback". Exit `3` or `4`: see "Stop and ask".
4. If the script hands off to external processing, do not wait in the session ("Waiting").
5. Report: the release id, the restore point, the rollout decision, health.

Git host objects of a release go through `kit forge` (GitHub or Forgejo, from the repo's origin), never a vendor
CLI: a release page with build artifacts `bun run kit forge release create <tag> --target <sha> --notes-file <f>
--asset <file> --json` (repeat `--asset`); a commit status `bun run kit forge status set <sha> --state success
--context <name>`; read them with `kit forge status get <sha>` / `kit forge pr view <url>`. Merges need commit
status `kit/gate-full` green on the exact head (`kit gate full` posts it; branch protection requires it,
`standards/forge.md` rule 3): check it with `bun run kit forge status get <sha> --context kit/gate-full --json`
before merging by hand. Source lives on the company forge (Forgejo by default); a step that only GitHub can run
(registry provenance through GitHub Actions, a package tap) works on the read-only GitHub push mirror: push the tag
to the forge, wait until the mirror has it, never push to the mirror directly (skill `kit-forge`, "Mirrors").

## Web (pack `web`; default hosting: Cloudflare Workers)

In the server package: `bun run deploy:production`, preview with `bun run deploy:production --dry-run`
(`scripts/deploy.ts`). It does, in order:

1. Plans: deploys only the Workers whose inputs changed since the release their `/healthz` reports (`--all`: every
   one; pending migrations deploy the API). A Worker it keeps goes on reporting its own older release.
2. Builds the deployed Workers at the same time; their source maps (only theirs) upload in the background in one
   request for the release (the shared uploader, `@kit/watch/bundle`), retried and verified, while the versions
   upload. The first traffic move waits for them (at most 60 s). Maps that still fail are a warning (output,
   `sourceMaps` in the deploy log, a watch warning of the release), wait in the pending queue (`watch sourcemaps
   pending --flush`) and reach the owner through the host's hooks; never a failed release. Any other release
   script uploads maps only with `watch sourcemaps upload <dir> --release R` (exit 0 with a warning on failure).
3. With the API in the release: records a database restore point in `.kit/deploys/`, then applies pending migrations.
4. All deployed Workers at once: uploads a version without traffic, then gives it a small share (10%).
5. Polls health pinned to the new version, then observes (120 s with the API in the release, 45 s without):
   health plus the watch error count of the release. It needs `WATCH_URL` and `WATCH_READ_TOKEN` on the deploying
   machine; without them it decides on health alone and says so.
6. Promotes to 100% (website and app after the API), or sends every Worker of the release back to its previous
   version and exits `5`.
7. Runs `scripts/smoke.ts`, then tags the commit `deploy-<stamp>`. The last line and the deploy log's `timings`
   give the seconds of each phase (preparation, builds, source maps, rollout).

Flags: `--all`, `--observe <s>`, `--max-errors <n>`, `--canary <pct>`, `--allow-dirty`.

A product without such a script needs the same capabilities from its hosting provider, in the same order:
a restore point before the migration; an uploaded version that gets no traffic; a small traffic share; one
wait on health and error rate; promote or return to the previous version. Verify each from the provider's
output. Undoing a migration loses data written since the restore point: stop and ask.

## Service and Discord bot (packs `service`, `discord`; default: blue/green slots on the owner's server)

On the server, from a checkout of the commit: `bun scripts/deploy.ts production --dry-run`, then
`bun scripts/deploy.ts production --yes`. It builds, backs up and migrates the database, starts the idle slot, polls its
health and stops the old slot; a slot that never gets healthy is stopped and the old one keeps serving
(exit `5`). `bun scripts/verify.ts` runs the observation window and switches back on failure. With `--detach`
the deploy exits after the switch, so `verify.ts` can run with no session open.

## Native

One smoke, in `gate full`; for mobile it uses one configuration (`testing.md` rule 10). Reuse that proof at
handoff. The release does not repeat device tests.

- macOS (pack `mac`): `scripts/release.sh start <version> <build>` archives, signs, builds the disk image,
  submits it for notarization and returns. `scripts/release.sh finish --yes` waits for the verdict, writes
  the update feed and publishes. Without `--yes` it exits `4` before publishing.
- iOS (pack `ios`): `scripts/release.sh start <version> [build] --yes` archives, uploads and returns.
  `scripts/release.sh finish` polls the store until the build is processed. Submitting for review is not
  scripted: a human does it.
- Android (pack `android`): `bun scripts/upload.ts --dry-run`, then `bun scripts/upload.ts --yes` uploads the
  signed bundle (internal track, draft) and exits. `bun scripts/play-status.ts` waits for processing.
- Staged store rollout and automatic rollback on error rate for native releases: not built yet. Use the
  store’s own phased release. On publication, trigger the checks in `kit-deploy` within the five-minute budget.

## Waiting (no session open)

Native release scripts have a submit half that returns at once (`release.sh start`, `upload.ts --yes`) and a
poll half that blocks with a deadline (`release.sh finish`, `play-status.ts`). Rule: `deploy.md` rule 3.

1. Run the submit half and end your turn. External processing is not post-release monitoring. Never run the poll half inside an agent session, never write a poll
   loop, never use a fixed sleep.
2. In an autopilot run the poll half is the job's `verify.run` in `kit.config.ts`
   (`verify: { run: "<the poll script>", timeoutS: <deadline> }`, `kit/core/autopilot/README.md`): the runner
   executes it after the deploy gate, with no session open, and reports a failure as `verify_failed`.
3. Outside an autopilot run a person starts the poll half and reads its exit code: `0` done, `5` failed or
   timed out (the next session gets the output and fixes or reports it), `3` credentials.

## On rollback

1. Do not redeploy the same commit. Do not retry the rollout.
2. Make sure an issue exists in watch for the failure. Error events that triggered the rollback are grouped
   there by release. If there is none (a health-only rollback), report the release id and the script output so
   a human files it.
3. The autopilot `bugfix` job picks the issue up. The fix ships as a new release.
4. Inside an autopilot run, do not write issue state. Say "rolled back", the release id and the reason in your
   last message.

## Stop and ask

- A step exits `4`, costs money, submits to a store or changes DNS. Never pass `--yes` without approval for
  that step in this session or in the job prompt.
- Exit `3`: a tool, account, signing identity or secret is missing. Never print or guess a secret.
- A gate is not green on the exact commit after 2 fix rounds, or `data.needsHost` is not empty.
- No restore point could be recorded, or the migration is not backward compatible.
- A rollback failed: report the manual step the script printed, at once.

## Done when

- The intended SHA or store build is live and the triggered verification in `kit-deploy` passed.
- No test, matrix or full gate ran during the release, no session stayed open during an external wait, and the
  restore point, the release id and the rollout decision are in the report.
