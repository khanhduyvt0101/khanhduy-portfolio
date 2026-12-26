# Standard: deploy

Applies to every production deploy: edge workers, long-running services, database migrations, store and desktop
releases. The rules name outcomes, not vendors; the default stack's way is in each pack. Before using a
hosting, store or signing tool directly, check its current official docs or `--help`.
Procedures: `kit-deploy` for deployment and cut-over, `kit-release` for pack mechanics, and `kit-app-release`
for native distribution. How a release talks to the autopilot runner and the machine (preflight, release lock and
merge freeze, exit codes, idempotent steps): `release-contract.md`.

0. Every deploy, migrate and seed script takes its target as an explicit argument and no config deploys to
   production by default: `environments.md` rules 4 and 5 (doctor findings `deploy-no-target`, `env-store-shared`).

1. The safety net for the smaller merge gate is at release time: gradual rollout, automatic rollback on error
   rate, fast fix by the autopilot. A deploy to a host with versioned traffic MUST upload a version, shift about 10% of
   traffic, check candidate health and scoped Watch errors where available, then go to 100% or roll back by
   script. Keep the canary within the monitoring budget in rule 14.
   Why: owner rule. Many hosts have no built-in automatic rollback, so the deploy step must watch; a 20%
   failure on a 5% canary shows as about 1% of total errors.
   Check: web pack: `bun run deploy:production --dry-run` prints the 10% step, the observe window and the decision;
   `git ls-files` lists the deploy script; no prompt asks an agent to judge the rollout.

2. A deploy MUST reuse what `gate:full` proved for the same tree. It runs `gate:deploy` (cache hits, then
   build, upload and switch checks) and MUST NOT re-run merge tests or a device matrix. Live proof in rule 14
   is triggered by the release or cut-over, not a repeat of the merge suite. For mobile qualification before
   handoff, use the one-run default in `testing.md` rule 10, not a separate staging rehearsal.
   No routine drill or rehearsal of a release, a rollout halt, a rollback or a cut-over: the gates before it and the
   real release with its health check and rollback (rule 1) are the proof. Do one only for a named risk that neither
   tests nor the real release can check. It then has an end time, it never holds a release, a rollout or a queue
   (nothing stays at a partial rollout for it), and it is dropped when it cannot run by then. Backup restore checks
   stay: they run on a copy and hold nothing.
   A release script runs `gate:deploy` alone, never `gate:full` before it (the deploy gate holds every full step and
   reuses its passes), and never inside the host's heavy slot (the gate offloads itself: on a host with a build queue
   its steps with declared `outputs` and the full steps it has not proven run in one job whose outputs come back
   into the checkout (`--back`); its own plan/upload/check steps run here after it; a queue that is down runs the
   whole gate here and says so). A build script that wants
   check or test proof reads the gate's pass records of that tree (`collectSteps`, `stepKey`, `hasPass`) instead of
   running them again.
   Why: re-running tests at deploy repeats work the merge gate already proved and can double deploy time; the
   full+deploy pair ran the tests twice on a cache miss, and a wrapped gate queued minutes while holding the release
   lock. A halt drill that waited for a store page kept an app update at a partial rollout for a week and blocked the
   fix behind it.
   Check: `bun run kit gate deploy` after a green `gate:full` reports those steps as `hit`;
   `bun run kit gate deploy --plan --json` lists no deploy-only test step; `rg -n 'gate.?full' <release scripts>`
   is empty.

3. A release MUST NOT hold an agent session open while waiting on external processing (notarization, store
   processing, long builds). Pack release scripts are split in two: a submit half that returns at once and a
   poll half that blocks with a deadline and needs no agent session. In an autopilot run the poll half is the
   job's `verify.run`, executed by the runner after the deploy gate; outside a run a person starts it.
   Why: owner rule. External processing can take hours; a session waiting on it holds tokens and a slot.
   Check: the release prompt contains no polling loop; `bun test kit/core/autopilot/contract.test.ts` covers
   `verify.run` running with no session open.

4. A long-running service MUST deploy to two slots with a health-gated switch and automatic switch-back.
   Why: a health-gated two-slot switch gives deploys without downtime and an instant way back.
   Check: a deploy of a build with a failing health check leaves the old slot serving and exits non-zero.

5. Before running remote migrations, record a restore point (default stack: the database's bookmark). A PR
   MUST contain at most one migration. A release may ship several such PRs in merge order.
   Why: a code rollback cannot undo database changes; point-in-time restore needs
   the restore point. One migration keeps the restore point unambiguous (owner rule).
   Check: the deploy output holds the restore point before the migration step (web pack: `.kit/deploys/`);
   each PR diff includes at most one migration.

6. Deploy scripts MUST poll health with a timeout and MUST NOT use fixed sleeps. Independent steps MUST run in
   parallel. The build cache MUST stay warm (no clean builds).
   Why: fixed sleeps waste time or flake; serial independent steps and cold caches slow every release.
   Check: `rg -n 'sleep' packages/*/scripts` returns nothing; review: independent steps start together.

7. A deploy step that costs money or cannot be undone MUST stop and ask a human first. An agent MUST NOT
   confirm it on its own.
   Why: a rollback cannot undo database or binding changes, or money already spent.
   Check: review: the approval is in the change request or the session before the step runs.

8. A deploy MUST record a release id, and the runner MUST use it to mark the issues it fixes as released. On
   rollback an issue is filed and the autopilot `bugfix` job fixes it. Agents MUST NOT write issue state.
   Why: when release scripts and agent prompts both write issue state, they overwrite each other.
   Check: the runner's ledger holds the release run; issue transitions carry the runner's actor only.

9. Deploy commands MUST exit non-zero on failure and MUST NOT hide it behind a pipe.
   Why: a pipe masks the exit code, so a failed deploy reads as a success.
   Check: a failed deploy exits non-zero; the runner's ledger records the run as failed.

10. An unfinished feature ships behind a server-side flag that only admins see. When a release breaks
    production, hide the feature first (flag off or revert), then fix.
11. Protect live sessions with gradual rollout or handoff (idle instances first where applicable); do not
    defer a green release or ready cut-over to a low-traffic window.
12. Values that change often (limits, quotas, prices, toggles) live in runtime configuration, so changing one
    needs no release.
    Why (10-12): owner rules: a half-built feature reached all users; a mid-day restart dropped live sessions.
    Check: review; the kit ships no flag service (the host's runtime variables or a config row suffice).
13. Release green web, API, bot and service changes automatically through the one configured release path.
    Batch store apps and direct-download macOS on the product's release schedule, not on each green merge.
    Store review and notarization are asynchronous; they are not monitoring windows or reasons to hold a session.
14. Trigger bounded production smoke/E2E on successful promotion/publication or cut-over, not on the next cron.
    Prove the exact deployed SHA via health (for apps, verify the published build/artifact mapped to that SHA).
    Where applicable, send a tagged synthetic error/event/feedback through the real path, assert receipt, and
    resolve or clean up the test signal. Force the relevant resumed or changed job once and check its result;
    do not force a second release or duplicate an already-triggered proof. Report unavailable or failed proof.
    Use one monitoring budget of **at most 5 minutes**, including canary observation and post-switch proof.
    Share it across stages and checks; do not start a fresh window on promotion. Stop at the deadline and
    report failure/unverified evidence rather than extending the watch. Steady-state alerts continue normally.
15. A pre-deploy full backup of a service database is skipped when a verified backup (its copy passed the integrity
    check) finished less than 2 hours ago and continuous replication of the database is running; otherwise take one.
    Keep the restore point of rule 5 for migrations either way.
    Why: a full copy reads every file; on a busy disk it ran 16-34 minutes, stalled the service's own reads and once
    outran the deploy's timeout, while the replica already held every commit since the last verified backup.
    Check: the deploy log names the backup it relied on (time, verification) or the backup it took.
16. Every public web name sends HSTS with `max-age` of at least one year from the layer that terminates TLS for
    browsers: the CDN's zone setting when the CDN proxies the name (one setting covers every name of the zone, so a
    new product's names get it with the zone), else the reverse proxy (Caddy `header Strict-Transport-Security`).
    `includeSubDomains` only when every name in the zone that a browser may open answers valid HTTPS (a webmail or
    mail-tracking name without a certificate breaks); `preload` never by default (it cannot be undone quickly).
    Why: without HSTS the first plain-HTTP request can be downgraded; the weekly surface scan found 18 of 20 names
    without it.
    Check: `curl -sI https://<name>` shows `strict-transport-security: max-age=31536000`; the host-security surface
    scan has no `surface.hsts` item.
17. A stateful compose service (database, cache, queue) whose image pin changes (patch tag, digest, base OS) MUST be
    applied by the product's normal maintenance path, not left to a manual step: the nightly backup job, in the
    product's quiet hour and right after its verified backup, ends with `bun kit/core/rollout/stateful-cli.ts
    --service <svc> --apply --state <dir> -- <the product's compose command>` (recreate with `--no-deps`, healthy
    within 60 s or back on the image it ran, that pin then not retried). A release that recreates only its app
    services keeps reporting the drift (`stateful-cli.ts` without `--apply`, exit 3). A move that changes the C
    library (base OS) first proves the text collation unchanged (same sort in both images, `pg_amcheck` on a restore
    with the new image) and, when Postgres reports a new collation version, rebuilds the text indexes and refreshes
    the version (`kit-deploy`); a same-major database image only.
    A distro security fix that the upstream image lacks is not waited for: pin a derived image from
    `bun kit/core/rollout/patch-image-cli.ts` (upstream digest + only the fixed packages) and apply it the same way.
    Why: a release recreated only the app slots, so a pinned database image with security fixes stayed unapplied
    for days while the repo and the scan said it was patched.
    Check: `stateful-cli.ts --service <svc> -- <compose command>` prints that each service runs its pinned image;
    the backup job's log names the apply line.
18. The parts of one release (Workers, static sites, API and bot) roll out together through `kit/core/rollout`
    (`rolloutParallel`): one observe window per stage, clients promoted after the API (`promoteAfter`), all-or-nothing
    rollback; staging parts side by side too. No product-own canary code: rollout fixes reach the product with the
    kit update.
    Why: canaries one after another were most of the deploy time (768 -> 473 s and 522 -> 277 s on two products).
    Check: the deploy log shows one observe window per stage; `deploy --dry-run` lists the parts of the stage together.
19. A release never breaks clients already in users' hands (installed apps, extensions, bots, open web pages):
    API and data changes are additive, and an old path is removed only once no supported client calls it.
    Why: owner rule; store and desktop clients update late and cannot be rolled back.
    Check: the upgrade-over-production proof in skill `kit-release` ("Client apps") passes; review of removed paths;
    with recorded client requests in `compat/` (`compat/compat.json` + `compat/clients/<client>@<version>/*.json`,
    `kit/core/rollout/src/compat.ts`), `gate full` step `kit:compat-replay` replays every shipped client version
    against the candidate server and, as a second target, the previous one: the commit the live release names
    (`previous.live`/`previous.command`), shallow-fetched when the checkout lacks it, else the step fails.
    In the autopilot's OS sandbox (no network) the step runs only outside it: skipped as unaffected when the change
    leaves its inputs alone (`compat.json` `inputs`, else `compat/**` plus the folders the targets' `serve` commands
    `cd` into), held for the host when it touches them; the release gate runs it in full.
20. A store or desktop app part is due only on a change of the app's own code. A change of Kit sync paths alone
    (`.kit/pin`, `.kit/`, `kit/`) never makes it due: it waits for the next own change, which carries the Kit moves
    and brings its release notes; a forced release of that part still ships it. The release plan decides with
    `kit/core/rollout/app-change-cli.ts` (exit 10 = Kit-only: defer).
    Why: nightly Kit syncs move `.kit/pin`; a plan that counted it as an app change left the app pending without
    notes, and the next release of any part (a website-only bugfix) stopped at the notes preflight.
    Check: with only a pin move since the live app, the plan prints the app part as deferred and exits 0.
21. A rollout's Watch error check asks an unanswered query again for a bounded time (`errorsSince`: a 5xx/429, no
    connection or a timeout, 7 tries 5 s apart) before it counts as unchecked; a script that fails closed on an
    unchecked Watch decides only after that. A Watch that stays down is still unchecked.
    Why: Watch restarts for a few seconds when its host installs a new Kit revision; a canary that read the 503 as
    unhealthy rolled a healthy release back.
    Check: `host/rollout/watch-retry.test.ts`.
22. A release never goes live with an outdated secret. A hosted Worker's secrets go with the version
    (`kit/core/rollout`): every Worker that holds secrets commits `worker-secrets.<worker>.json` (names and the commands
    that print the values), and each release then compares the vault with what the live version holds and either sends
    the changed value with the new config or stops and names the secret, never the value. The release log warns about a
    Worker with secrets and no such file. "Put the missing
    names" is not a sync. A product whose core feature needs a paid provider key also has a credential check
    (`credentials` / `--credentials`): free at the provider, asked at the first stage, a refused key rolls back.
    Why: a release moved an AI feature to another cloud project while the Worker kept the old project's key; the sync
    added only missing names, health stayed green, and every request failed until someone replaced the key by hand.
    Check: `host/rollout/worker-secrets.test.ts`; the deploy log shows `secrets go with this version` and `provider
    credentials work`.
