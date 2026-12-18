# rollout

Gradual production rollout with health checks and automatic rollback, as a library and a CLI. The web pack's
`scripts/deploy.ts` uses it; an adopted product's own deploy script calls it instead of deploying to 100% at once.

## CLI (replaces the script's "deploy to 100%" call, one Worker per call)

```sh
bun kit/core/rollout/cli.ts --worker <name> --env production --health https://api.<domain>/healthz \
  --config wrangler.production.json --cwd packages/server [--release <sha>] [--stages 10,100] \
  [--observe 120] [--max-errors 3] [--project <watch project>] [--service <watch service[,service]>] \
  [--all-issues] [--no-bundle] [--wrangler-env <section>] [--var KEY:VALUE ...] [--wait 120] [--dry-run]
```

Uploads a version with no traffic, applies the config's routes, custom domains and crons (`wrangler triggers deploy`:
they belong to the Worker, not the version, so a rollback keeps them), moves traffic through the stages (default 10%
then 100%), polls the health URL pinned to the new version, observes up to `--observe` seconds per stage (health
plus watch error events when `WATCH_URL` and `WATCH_READ_TOKEN` are set and `--project` is given), then promotes or
sends all traffic back to the previous version. A Worker with no live version gets a plain first deploy.
`--env production` is required:
previews deploy at once. Exit 0 deployed, 1 usage or tool failure, 5 rolled back. Run the script's build, source
map upload and migrations before it, smoke tests and tags after it. `--no-bundle` (library: `noBundle` on the Worker)
uploads that build as is, so debug ids and uploaded source maps still match. `--wrangler-env <section>` is for a
config that keeps production under `env.<section>`: it is passed as wrangler `--env` to every upload and deploy.
`--var KEY:VALUE` (repeatable; library: Worker `vars`) reaches upload and first deploy; values are masked.
Health must expose the SHA passed as `--release` (default: full Git HEAD). After promotion the CLI rechecks it
without pinning traffic. Set up and rehearse that response contract before switching a legacy caller.

Pass `--service` with this Worker's Watch service name(s); the release is shared across components. Only issues
new to this release in a 7-day lookback count by default; `--all-issues` counts every event of the release.

## Library

```ts
import { checkHealth, errorsSince, rollout, waitForIdentity, workersDriver } from "@kit/rollout";
const result = await rollout({
  name: worker.name, release, driver: workersDriver({ dryRun }, worker, release),
  health: (version) => checkHealth(url, { version, worker: worker.name, release }),
  promoted: () => waitForIdentity(url, { expected: { release } }),
  errors: (since) => errorsSince(project, release, since, fetch, { service: "worker-api" }), // newIssuesOnly, lookbackMs
});
if (result.outcome !== "deployed") process.exit(5);
```

`rollout` is host-neutral: a `RolloutDriver` is `{ current, upload, split, deployAll? }`. `workersDriver` is the
Cloudflare Workers one (wrangler 4), `composeDriver` the Docker Compose one; another host gets its own driver. Options: `stages`, `observeMs`, `pollMs`,
`waitMs`, `maxErrors`, `dryRun`, and `sleep` / `now` / `log` for tests. A pinned canary probe answered by another
version (`checkHealth` sets `otherVersion`: the split has not reached that location yet) is asked again up to
`pinnedAttempts` times (default 8), `pinnedRetryMs` apart (default 1500); any other failure rolls back at once. One 5-minute monitoring deadline bounds
checks, not build/upload or rollback operations. Observation is capped across stages, leaving time for probes.
Pass an earlier `deadlineMs` to share the deadline across components and triggered checks (`kit-deploy`).
Several components of one release (API, website, app Workers) share one `monitorBudget()` passed as `budget` to
each `rollout`: each charges only its time from first traffic move to last proof, so uploads between components do
not count; a used-up budget uploads nothing. Do not start a wall-clock `deadlineMs` before the uploads.
`workersDriver` runs every wrangler call as a child process it awaits (`wranglerAsync`, `uploadVersionAsync`,
`trySplitAsync`, ...): units of `rolloutParallel` upload and split at the same time and the caller's other work
(source map uploads, health polls) goes on meanwhile; the synchronous `uploadVersion` / `trySplit` stay for scripts.
`workersDriver` (and `splitTraffic` / `trySplit`) asks `versions deploy` again after 3, 6, 12, 20, 30, 30 and 30 s
(about 2 min, `SPLIT_RETRY_DELAYS_MS`) when Cloudflare answers code 100146 (a just-uploaded version not visible to the
deploy endpoint yet); a refused split carries wrangler's error lines (colour codes removed) in the rollout detail.

## Only changed units, in parallel

```ts
import { changedUnits, rolloutParallel } from "@kit/rollout";
const plan = changedUnits({
  units: [{ name: "api", paths: ["packages/server/lib"], deployed: apiRelease }, { name: "web", paths: ["packages/website"], deployed: webRelease }],
  shared: ["packages/util", "bun.lock"], ignore: ["packages/website/test"], all: flags.all,
}); // [{ name, changed, reason, files }]
const result = await rolloutParallel(unitsToDeploy, { promoteAfter: { web: ["api"] } });
if (!result.ok) process.exit(5);
```

`changedUnits` compares each unit's inputs (path prefixes) between the release it serves now (its health `release`)
and HEAD (`git diff`); `shared` inputs change every unit, `ignore` never counts. An unknown base, a sha git does not
know or one that is not an ancestor of HEAD deploys the unit: only a proven empty diff skips it. A skipped unit
keeps serving and its health keeps reporting the release it was built from.
`rolloutParallel` runs one `rollout()` per unit at the same time: own canary, health, error check and rollback. A
failing unit makes the others' next pinned health check fail (they roll back themselves) and sends every unit that
already reached 100% back to its previous version (`reverted` in the result). `promoteAfter` holds a unit's move to
100% until the named units are at 100% (a new client never talks to the old server beyond its canary share). Units
run concurrently, so a shared `budget` is refused: each has its own 5-minute monitoring window, all in the same
wall-clock span. The web pack's `deploy.ts` uses both and observes 45 s instead of 120 s when the API is not in the
release.

## Compose services

A single-replica service run by Docker Compose (`image: ${API_IMAGE}` pinned in a dotenv file) has no canary:

```sh
bun kit/core/rollout/cli.ts --compose deploy/compose.yaml --compose-service api --image registry/api:<sha> \
  --image-var API_IMAGE --pins deploy/images.env --env production --health http://127.0.0.1:8080/health \
  [--env-file deploy/.env] [--release <sha>] [--observe 120] [--wait 120] [--project <id>] [--service api] [--dry-run]
```

`composeDriver(opts, unit)` checks the image exists locally (`docker image inspect`), rewrites the pin line
atomically and runs `docker compose -f ... up -d --no-deps <service>` with the variable also in its environment.
`split` accepts only one version at 100%; a canary percentage is refused. Use stages `[100]` and
`observeSwitched({ health, errors })` as `promoted`: it waits for health, observes health and error events, and a
failure makes `rollout()` switch the pin back to the previous image. With no pin, `current()` reads the running
container's image; none running means a first deploy. Health must report the SHA only when `--release` is given.
Build or pull the image before the call. `run` injects the command runner (tests use a fake).

## Stateful services (database image pins)

A release recreates only its app services (`up --no-deps <app>`), so a new pin of the database image never takes
effect on its own (deploy.md rule 17). `stateful-cli.ts` closes that gap with the product's own compose command:

```sh
bun kit/core/rollout/stateful-cli.ts --service postgres                         # exit 3 + one line per drift
bun kit/core/rollout/stateful-cli.ts --service postgres --apply --state /var/lib/<product>-stateful \
  [--max-down 60] -- sh deploy/compose.sh production                            # the product's compose wrapper
```

`--apply` pulls a missing pin, runs `up -d --no-deps --no-build --pull never <svc>` and waits for the container's
health (or running state without a healthcheck) within `--max-down` seconds. Not healthy in time: the pinned ref
points at the image the container ran for one forced recreate, then back at the new image, and that image ID is
written to `<state>/stateful-<svc>.failed`, so the next night skips it (exit 3) until the pin changes. Call it right
after the nightly backup (quiet hour, fresh backup). Set `stop_grace_period` on a database service so a clean shutdown
fits in it. Exit codes: 0 nothing to do or applied, 1 usage/tool failure, 3 drift left, 5 not healthy in time.

## Patched base images (distro fix before upstream rebuilds)

When the distro shipped a security fix but the upstream image (e.g. the official database image) has not been
rebuilt yet, build a derived image instead of waiting:

```sh
bun kit/core/rollout/patch-image-cli.ts --base postgres:18-trixie@sha256:<digest> --name <product>/postgres \
  --package passwd --package login.defs                          # prints the ref to pin, last line
```

It builds `FROM <base@digest>` plus one `apt-get install --only-upgrade <packages>` (Alpine: `apk upgrade <packages>`)
step, restores the base's user, checks each package's version changed (else exit 3, nothing tagged: no fix in the
mirror yet) and tags `<name>:<base tag>-<image id 12>`. Pin that ref with `pull_policy: never` and apply it with
`stateful-cli.ts`; scan the new ref before rolling. Drop the derived image (back to the upstream digest) once
upstream ships the fix. The image is local: a rebuild gets a new ID, so a new host means a new pin.

## Static assets under per-request splits

Use `mergeImmutableAssets` in both directions on disposable artifacts, retaining earlier hashed chunks, CSS and fonts.
Use `compatiblePrevious` to upload incumbent code/HTML with that union and prove bridge readiness before canary.
Keep the exact preceding artifact; verify both asset sets and reject hash-path collisions. Mutable HTML and route
payloads are not part of the union. Rollback keeps the union so open pages still load.
Right after a split, a location that has not applied it ignores a version pin and the old version answers: in
`compatiblePrevious.verify` and the canary, probe pinned assets only after the pinned health check names that version,
and retry briefly (else the candidate's new files 404 and the release rolls back for nothing).

## By unit (runtimes that cannot split traffic)

`cohortRollout` moves units (a Discord server, or `*` = the whole bot) from the running build to a new one started
next to it: a `canary` cohort (default 3 units, the driver lists them in move order), then `stages` (percent of all
units, default 50, 100), `batch` units per `move`. Each cohort checks health/errors and `check(moved, since)`
before widening; failure rolls back. `fallback(ids)` restores failed moves before retrying within the deadline.
An unverified fallback, `maxFallbacks` reached, or an exhausted retry rolls back. If the old build dies and the
new one is healthy, `rescue(units)` takes over. See the Discord pack's `scripts/lib/servers.ts` for its driver.

For phased download feeds, `observePublication({ publish, check, restore, observeMs })` verifies within the
same monitoring limit. Its driver saves a known-good target before publishing and verifies restoration; withdrawal is
not a downgrade. See the `kit-app-release` macOS reference.

## Health contract
Liveness can be a bare 2xx; `ok: false` fails. When an expected `release` is supplied, absent or mismatched SHA
fails even on a 2xx; a version ID alone is not release proof. Recommended body:

```json
{ "ok": true, "version": "<host version id>", "release": "<git sha>", "checks": { "db": true } }
```

Add host version metadata for pinned probes too (`kit adopt` warns `health-no-version`). `kit adopt` and
`kit doctor` warn `deploy-not-gradual` for production deploy scripts that bypass gradual rollout.

Test: `bun test kit/core/rollout/contract.test.ts` (mixed static assets, exact SHA, traffic and cohort rollback).

## Release result of a Worker product's own deploy command

A product that releases its Workers with its own script (`kit release` level T2) gets the `$KIT_RESULT` evidence
without code of its own: wrap the deploy command.

```sh
bun kit/core/rollout/release-workers-cli.ts --worker <api-worker>@packages/server --worker <site-worker>@packages/website \
  -- bun scripts/deploy.ts production --yes
```

It reads what each Worker serves before and after the command and exits by the release contract: 0 `live` (or `noop`
when nothing moved), 5 `restored` when every Worker is back on its previous version, 4 `unchanged` when the command
failed before any switch, 1 otherwise (one Worker promoted and another not = partial: `kit release` holds the product).

## Release of a product with own command targets

A product whose targets are its own commands (an API container, a static build, a bot) declares them in one JSON file
and keeps no release glue (result file, exit table, previous ids, rollback script):

```json
{ "state": "/var/lib/acme/release-prev.json",
  "always": "^(bun\\.lock|package\\.json)$",
  "targets": [
    { "id": "api", "changed": "^packages/server/", "live": "<prints the live id>", "build": "<build {commit}>",
      "deploy": "<switch to {sha7}>", "restore": "<put {previous} back>", "check": "<{current} restorable?>",
      "selfRestores": true } ] }
```

```sh
bun kit/core/rollout/release-targets-cli.ts run release-targets.json               # release command
bun kit/core/rollout/release-targets-cli.ts rollback release-targets.json          # release.rollback (tier A)
bun kit/core/rollout/release-targets-cli.ts rollback --check release-targets.json  # release.rollbackCheck
```

Targets come from `KIT_LAST_DEPLOYED..KIT_COMMIT` (path regexes, plus the ids an optional `select` command prints for
`{from}..{commit}`, e.g. a lockfile closure; a failing `select` selects every target); previous live ids are recorded before anything moves; every build
runs before the first switch (in parallel), then `$KIT_READY`, then the deploys in order. Exit: 0 `live`/`noop`, 4
`unchanged` (nothing switched), 5 `restored` only when every switched target is back AND declares `selfRestores`,
1 otherwise (held). Test: `bun test kit/core/rollout/release-targets.test.ts`.

## Slots (blue/green on one host)

Keep the switch in `deploy/slots.json`. Build or unpack the release first and keep the previous artifact for rollback.

```json
{
  "project": "example",
  "envs": { "prod": { "root": "/srv/example/prod", "observe": 60, "watch": true, "vars": {} } },
  "components": {
    "api": {
      "driver": "systemd", "strategy": "traffic", "unit": "example-api@{env}-{color}", "link": "current-api",
      "health": { "url": "http://example/health", "unix": "{root}/{color}.sock", "release": true },
      "watchService": "api", "maxErrors": 3
    }
  }
}
```

```sh
bun kit/core/rollout/slots-cli.ts --config deploy/slots.json prod api --release <sha> --dir <release-dir> \
  [--observe <seconds>] [--summary <file>] [--dry-run]
bun kit/core/rollout/slots-cli.ts --config deploy/slots.json prod [component] --status
```

Use the release SHA as the directory name. Both `--observe` and environment `observe` accept at most 240 seconds.
For Compose set `driver` to `compose` and pass the full image ID starting with `sha256:` to `--image`.
Replace `unit` and `link` with `compose` (command array), `service`, `container` (both with `{color}`) and
`imageVar`. Set `health` to `{"container":true}` to check Docker health and the image ID. Commands take
argument arrays. Use `{env}`, `{color}`, `{dir}`, `{release}`, `{bun}`, `{root}` and keys from the environment's `vars`.

- `traffic` starts the idle color and checks health. Set `edge` with `url` and optional `host` for a blue-first proxy.
- `lease` checks `ready`, stops the old owner, then checks `active`. Optional `owners` prints a count every 500 ms.
- `drain` runs `drain` after observation. A detached job waits for `drainDone` to succeed before removing the old
  slot. At `waits.drainHours` (default 8) it removes that exact slot anyway (its clients reconnect to the new one). Both colors running refuses another switch (exit 4, nothing touched).
- `restart` uses one slot. Omit `{color}`. Failed checks restore the previous link or image and restart it.

Dry runs print the steps without changing anything. A summary records both artifacts, outcome, peak owners
and timings. Exit 0 means live or unchanged, 5 restored, 4 refused (no idle slot), 1 failed, 2 bad arguments or config, 3
missing tool.
