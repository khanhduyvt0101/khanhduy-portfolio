---
name: kit-deploy
description: Use when shipping a green tree. Gate, staged rollout, check.
---

# kit-deploy

Automatically release green web/API/bot/service through the configured path. Batch store apps and
direct-download macOS on the release schedule (`kit-app-release`). For pack scripts and rollback, read
`.agents/skills/kit-release/SKILL.md` first.
Rules: `kit/core/docs/standards/deploy.md`; release speed: its rules 2, 18, 19 and `gates.md` rules 10-13.

## Conventions

- Pass `--json` to every `kit` command. Read `status`, `reason`, `data`, `next`; follow `next`.
- Exit `5`: fix, at most 2 rounds per gate, then report. A fix creates a new tree: restart at step 2.
  Exit `1`: report and stop. Exit `2` / `3`: add to one human checklist, present once, stop.
- The pack's own deploy script (package `AGENTS.md`) is the deploy path. When it does steps 4 to 8 itself,
  let it and read its output.
- Never wait in a poll loop. In an autopilot run the runner's verify step does the waiting with no session
  open (`kit/core/autopilot/README.md`).
- Never write issue state, metrics or run records: the runner owns them.
- Pull requests, commit statuses and release pages: `bun run kit forge ... --json` (the company Forgejo by default,
  or GitHub; picked from the origin), never a vendor CLI. Deploy from the forge's commit, never from a GitHub
  publish mirror (it may lag by a sync). `kit forge pr view <url>` gives the head and merged commit to pin in step 1.

## Steps

1. Pin the tree. Verify: `git status --short` prints nothing; record the commit id as `<sha>`
   (`git log -1 --format=%H`).
2. Check the merge proof: `bun run kit forge status get <sha> --context kit/gate-full --json` is `success` for
   `<sha>` or the PR head it came from. Do not run `gate full` again.
3. `bun run kit gate deploy --strict --platform <pack> --json` on `<sha>`, alone and not inside the heavy slot
   (`deploy.md` rule 2, `gates.md` rule 7; without `--platform` any skipped step fails it). Verify: exit 0, an empty
   `data.needsHost`, the steps `full` proved are `hit`. A step skipped for a missing capability must first pass on
   a machine that has it (`kit-hosts`). Run no other test and no device matrix.
4. If the release holds database migrations:
   - Verify at most one per PR; apply the batched migrations in merge order.
   - Record a restore point before applying migrations (the default stack's deploy scripts do this; otherwise the
     snapshot the package `AGENTS.md` names). Verify: its id is in the deploy output or the PR.
   - It must work with the version that is running now. If not: stop and report.
   A service's pre-deploy full backup: skip it when a verified backup is under 2 h old and continuous replication
   runs, and name that backup in the deploy log; otherwise take one (`deploy.md` rule 15).
5. Roll out gradually with the pack's deploy script: a small share of traffic, the idle slot, or the first
   stage of a store rollout. An adopted web product's own script goes through `kit/core/rollout` (its CLI or
   `rollout()`); while `kit doctor` warns `deploy-not-gradual` it deploys at 100%: stop and wire it first (`kit-adopt`
   step 5).
   - Before a production cut-over that can disconnect a bot, the release command must verify a maintenance notice
     reached affected users at least **15 minutes** before cut-over. Once notice and normal gates pass, proceed
     without another approval. Defer if notice cannot be verified. Non-disruptive releases do not wait; advance
     notice is separate from the canary and post-release monitoring budget.
6. Set one deadline of **at most 5 minutes** for canary observation and post-release/cut-over proof together.
   Budget across all stages and components; leave time for the triggered checks. Never restart the clock at promotion.
7. Let the script promote on healthy canary and acceptable release-scoped errors, or roll back on failure.
   Follow "On rollback" in `kit-release`; do not retry the rollout. Report when only health could be checked.
8. Trigger live smoke/E2E immediately after promotion, publication or cut-over. On the unpinned serving path,
   require healthy and the exact `<sha>` (for apps, verify the published build/artifact mapped to it). Exercise
   the critical flow. Where applicable, send a tagged synthetic error/event/feedback through the real path,
   assert it lands, and resolve or clean it up. Force the relevant changed or resumed job once and check its
   result; do not re-run the release. In autopilot use a `verify.run` script with `KIT_COMMIT`; `verify.url`
   only proves liveness. Run independent checks in parallel. At the deadline, report any missing proof as
   unverified or failed, not as green. Do not wait for the next scheduled run.
9. Report: `<sha>`, version id, packages deployed, gate results, observation window and decision (promoted or
   rolled back), migration and restore point (or none), health result, open human items. Write
   `Fixes: <ISSUE-ID>` only in the commit or PR; the runner moves issue state.

## Database and other stateful images (deploy.md rule 17)

A release recreates only app services, so a new database image pin waits for the nightly backup job, which ends
with `bun kit/core/rollout/stateful-cli.ts --service <svc> --apply --state <dir> -- <compose command>` (quiet hour,
fresh backup, healthy in 60 s or back on the old image). Base OS move (C library changes): sort the same large string
sample with the database locale in the old and new image (identical), restore the latest backup into a throwaway
container on the new image and run `pg_amcheck --heapallindexed` (exit 0), do staging first, then after the prod
recreate `REINDEX INDEX CONCURRENTLY` the indexes on collatable columns and `ALTER DATABASE <db> REFRESH COLLATION
VERSION` (also `template0`) until Postgres logs no "collation version mismatch". Never move the database major here.
Distro fix not in the upstream image yet: `bun kit/core/rollout/patch-image-cli.ts --base <image@digest> --name
<product>/<svc> --package <pkg> ...` (only those packages upgraded, tag names the image ID), scan it, pin that ref,
apply as above; back to the upstream digest once it carries the fix.

## Moving to another host (cutover) and removing the old one

1. Inventory everything the old host runs: scheduled jobs, webhooks, DNS records, secrets, monitors, workers,
   backups. Each gets a line in the plan with its new home.
2. Bring the services up on the new host beside the old one, check their health there, state the expected downtime,
   and switch at once when they are green. No separate rehearsal (`kit/core/docs/standards/deploy.md` rule 2).
3. Roll the replacement to every machine, resume migrated jobs, and trigger step 8 within the same deadline.
   Once verified, back up data, env and
   config of the old one to durable storage, then delete it fully (`working-style.md` rule 16; deleting
   accounts and resources: `environments.md` rule 10).
4. A live site on Cloudflare Pages custom domains moving to the web pack's Workers: manual checklist in
   `references/pages-to-workers.md` (workers.dev first, smoke, then hostnames one by one, rollback).

## Stop and ask

- Exit `4`, a step would spend money or change DNS, or a store submission is not already authorized under
  `kit-app-release`. Use `--yes` only within recorded owner approval.
- `gate deploy` is not green on exactly `<sha>` after 2 fix rounds, or `<sha>` has no green `kit/gate-full`.
- More than one migration is in a PR, a migration is not backward compatible, or no restore point
  could be recorded.
- Undoing a migration: it loses data written since the restore point.
- The new version was rolled back, or the wait timed out (treat as unhealthy, roll back): report, do not
  redeploy the same `<sha>`.
- A secret value or a hosting account is missing.

## Done when

- The rollout reached its intended target and the triggered checks proved the exact SHA and critical flow.
- The scripted canary decision and post-release/cut-over proofs are recorded within the same budget.
- The restore point id is recorded if a migration ran.
- The previous version is still available for rollback.

The hosting layer is Cloudflare Workers (web) and blue/green slots on the owner's server (service, discord) in
the default stack. If the product swapped it: skill `kit-stack`.
