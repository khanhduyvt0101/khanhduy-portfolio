# rollout

Gradual production rollout with health checks and automatic rollback, as a library and a CLI. The web pack's
`scripts/deploy.ts` uses it; an adopted product's own deploy script calls it instead of deploying to 100% at once.

## CLI (replaces the script's "deploy to 100%" call, one Worker per call)

```sh
bun kit/core/rollout/cli.ts --worker <name> --env production --health https://api.<domain>/healthz \
  --config wrangler.production.json --cwd packages/server [--release <sha>] [--stages 10,100] \
  [--observe 120] [--max-errors 3] [--project <watch project>] [--service <watch service[,service]>] \
  [--all-issues] [--no-bundle] [--wrangler-env <section>] [--var KEY:VALUE ...] \
  [--secrets <spec.json>] [--credentials <url>] [--wait 120] [--dry-run]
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

## Worker secrets

A release that changes config (a cloud project, a model) needs the key that fits it. `--secrets <spec.json>` (library:
`secrets: { values, required, hold }` on the Worker) sends the vault values with the version itself (`versions upload
--secrets-file`): the canary runs config and key together, and a rollback brings both back. Never `wrangler secret put`
before a release: that moves the live version to the new key while it still has the old config.

**On by default:** commit the spec as `worker-secrets.<worker>.json` in the Worker's directory (`--cwd`) and every
release compares and sends, with no flag or script change. A Worker that holds secrets and has no spec is released with
a warning that names them. The spec holds no value:

```json
{ "AI_API_KEY": "<command that prints the value>",
  "FEEDBACK_KEY": { "command": "<command>", "optional": true },
  "PARTNER_KEY": { "hold": "the partner still uses the first key" } }
```

- Each version carries a print (keyed hash) per value in the plain var `KIT_SECRET_PRINTS`. The release compares them
  with the vault and logs `CHANGED since the live version: AI_API_KEY`, names only. A value put by hand is replaced by
  the vault's on the next release: change the vault, or `hold` the name.
- First release with a spec: values no version has a print for are compared through a Cloudflare dev session (what
  `wrangler dev --remote` opens: a probe answers with the prints; no version, no traffic). The same = the release goes
  on by itself. Needs `CLOUDFLARE_API_TOKEN` in the environment, and the latest uploaded version must be the live one.
- It stops before the upload, naming the secrets, when a required one is in neither place, when the Worker holds
  another value than the vault, or when it could not be compared: `hold` what differs on purpose, then release once
  with `KIT_SECRETS_ADOPT=<names|all>`.
- A secret the Worker holds and the spec does not list is named in the log (`ON THE WORKER BUT NOT COMPARED`).
- The blocking calls (`uploadVersion`, `deployAll`) refuse such a Worker: use `uploadVersionAsync`, `deployAllAsync`.
- A required name without a value on this machine stays as it is on the Worker (logged). Every vault value is sent each
  time, because an omitted one is inherited from the latest upload, maybe a rolled-back one.
- Library: `checkWorkerSecrets(cf, worker)` does the comparison alone: call it before builds and migrations, and deploy
  the Worker when `changed` or `added` is not empty although its code is the same. Needs wrangler 4.156 or newer.

## Credential check

`--credentials <url>` (library: `credentials: (version) => checkHealth(url, { version, worker, release })`) asks the new
version once, pinned, at the first stage: do your paid provider keys work? `ok: false` rolls back with the answer's
`checks` in the detail. Plain health cannot tell: it stays green on a refused key. The product answers that URL with
something free at the provider (`@kit/ai/credential-check`). A timeout or 5xx is asked again twice.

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

## Client app parts: own change or Kit sync only

```sh
bun kit/core/rollout/app-change-cli.ts --from <commit the live app was built from> [--to HEAD] \
  --match '^(packages/macos/|packages/engine/|bun\.lock$|\.kit/pin$)' [--except '^packages/macos/scripts/'] [--json]
```

For a store or desktop app part of a release plan (library: `appChange(files, match, except)`). Exit 0 `app`: an input
of the app's own code changed, release it with its notes (also `unknown`: the base is not a known ancestor). Exit 10
`kit-only`: only Kit sync paths (`.kit/`, `kit/`) among the inputs changed (a nightly Kit sync): defer the app to its
next own change, which carries the Kit moves; a forced release of the part still ships it. Exit 11 `none`. Standard
`deploy.md` rule 20.

## Watch error check during a restart

`errorsSince` asks an unanswered query again (5xx, 429, no connection, timeout; `WATCH_RETRY`: 7 tries 5 s apart,
6th argument `{ tries, pauseMs }`) before it returns `checked: false`: Watch restarts for a few seconds when its host
installs a new Kit revision. A refused token, a 4xx or an unreadable answer is final at once. A Watch that stays down
is still unchecked and the caller decides as before (`deploy.md` rule 21).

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

A product that releases by itself (packages, a publish step) keeps its command and lets the Kit write the result:
`release-targets-cli.ts wrap -- <command>` gives it `KIT_TARGETS` (one `<id>\t<previous>\t<current>\t<rollback>` line per
target; empty current = not proven) and `KIT_NOTE`, then writes `$KIT_RESULT` and the exit (0 live/noop, 4 unchanged,
1 held). After its deploys, `release-record-cli.ts` records the release: Watch suspect commits (`set-commits --blame`),
`Fixes <PREFIX>-<n>` of the shipped range released + resolved in Watch, and the Hub `release` run (`kit-record`);
best effort, one JSON line out, never fails the release. Its Watch token is the product's own release token (a write
token of that one Watch project) read from the host's secret store with the host setting `KIT_WATCH_RELEASE_TOKEN_CMD`
(`/etc/kit/host.env`, `{project}` = Watch project; e.g. `<store> get {project} prod WATCH_RELEASE_TOKEN`), never from
the runner env (a read token there answers 403). `--commits-env` is only a fallback. Doctor:
`release-record-cli.ts --check --fleet fleet.json` proves for every product that Watch accepts its token for
set-commits without recording anything (exit 1 + the failing projects otherwise).

## Product release (one artifact, N targets, staging then production)

A product that ships several targets of different kinds from one commit (a server and a bot on blue/green slots, two
static sites on Cloudflare Pages, own commands) declares them in one `release.json` and keeps no release scripts:

```json
{ "product": "acme", "state": "/var/lib/acme-release", "always": "^(bun\\.lock|package\\.json)$",
  "artifact": { "kind": "dir", "build": "bun install --frozen-lockfile && bun scripts/build.ts", "out": "dist/acme-{commit}",
                "check": "bun scripts/release-meta.ts check {artifact}/RELEASE all --sha {commit}" },
  "envs": [ { "id": "staging", "noindex": true, "verify": [{ "url": "https://staging-api.acme.example/health", "field": "release" }] },
            { "id": "prod", "ready": true, "vars": { "watchEnv": "/root/.config/watch/acme.env" } } ],
  "targets": [
    { "id": "api", "type": "slots", "stage": 1, "changed": "^packages/(server|core|db)/", "slots": "ops/slots.json",
      "component": "api", "dir": "/srv/acme/{env}/releases/{commit}", "before": "<migrations of {dir} in {env}>" },
    { "id": "website", "type": "pages", "stage": 2, "changed": "^packages/website/", "site": "{artifact}/web/website-{env}",
      "project": { "staging": "acme-website-staging", "prod": "acme-website" } } ],
  "backup": "<fresh production backup>", "cloudflareEnv": "/root/.config/cloudflare/env",
  "host": { "units": "ops/systemd", "files": [{ "from": "ops/bin/acme-run", "to": "/srv/acme/bin/acme-run", "mode": "755" }],
            "enable": ["acme-backup@prod.timer"], "retired": [] } }
```

```sh
bun kit/core/rollout/product-release-cli.ts run release.json               # kit.config deploy.run (T2)
bun kit/core/rollout/product-release-cli.ts backup|rollback release.json   # release.backup / release.rollback
bun kit/core/rollout/product-release-cli.ts rollback --check release.json  # release.rollbackCheck
bun kit/core/rollout/product-release-cli.ts plan release.json              # gate deploy:plan (offline)
bun kit/core/rollout/product-release-cli.ts status release.json            # live id + last commit per env/target
bun kit/core/rollout/product-release-cli.ts install [--check] release.json # host wiring from `host`
```

- **Selection per target**: each target diffs from the commit IT last went live with in the last environment
  (`<state>/<env>.json`), not from the product-wide marker (`KIT_LAST_DEPLOYED` is the fallback for a target with no
  record); an unknown or non-ancestor base selects it. `always` selects every target; `select` (command) adds ids.
- **One artifact**: `dir` = the build command in a warm clean tree of the commit (`<state>/build/tree`, node_modules
  kept), `out` moved to `<state>/artifacts/<sha>` (newest `keep`, default 3), then `check`. `image` = `docker build`
  of `git archive <commit>` (`dockerfile`, native `platform` only, `args`, revision label), `smoke`, retained as
  `<retain>:<image hex>` for rollbacks. `version` prints the version string (default the sha). Pages targets with a
  per-environment `build` (writes `{out}`) also build here, before any switch.
- **Environments in order**: freeze check (last environment only; `freeze: {tz, from: "6 18:00", to: "1 08:00",
  override}`, the target waits for the next release, only a person lifts it), `before` hooks (each distinct filled
  command once per environment), the targets (same `stage` = side by side), `after` hooks (warnings), `verify`
  (status: any 2xx, or `status: [302]` = these codes with redirects not followed; `method`, e.g. `DELETE`; JSON
  `field` = `equals` (default `{commit}`), `headers` substrings; 8 tries 2 s apart). A failure in an
  earlier environment = exit 4, production untouched. `$KIT_READY` is touched right before the environment with
  `ready: true` (Tier A).
- **Kinds**: `slots` = the slots switch below (systemd: the artifact is installed once at `dir`, old release dirs
  pruned except the live links; compose: `--image <artifact image> --release {version}`; `wrap` prefixes the switch,
  e.g. a secrets runner; env var `watchEnv` feeds its error check). `pages` = copy of the site (`noindex`
  environments must carry robots `Disallow: /`), its `before` hook with `{publish}` (source map upload, key files),
  source maps removed (refused if any would go out), `wrangler pages deploy`; live id = the project's canonical
  deployment (Cloudflare API), restore = that API's rollback. Pages Functions (`/go`, `/touch`, `/k`) are not in the
  upload: set `functions` to the folder holding `functions/` (wrangler runs there). Guard: a new deployment without
  Functions while the target declares them or the live one had them is rolled back at once and the target fails (a
  site-only release then exits 5); add production `verify` entries for the routes (`/go/qa-test` `status: [302]`,
  `DELETE /touch` `status: [204]`). A pages `build` runs on the build queue instead of the release host with
  `buildq: {cap, mem, cpus, secret}`: `build-run --sync . --git={commit}` (label `<product>-<target>-site`), `{out}` =
  the job's `$BUILDQ_OUT/site`, fetched back with `build-run get` (it must hold `index.html`). The job starts from the
  commit's tree without `node_modules`: the build installs its deps itself. It gets no environment from the release
  host: values the site bakes in (public client keys) come only through `secret` (per environment), a release-host
  command writing `{file}` as `KEY=<base64>` lines that the job exports first; deploy tokens never go there.
  The artifact itself builds on the build queue with `artifact.buildq: {cap, mem, cpus}` (label `<product>-artifact`,
  the commit's tree via `--git={commit}`, no release-host environment or credentials): `dir` runs `build` there and
  fetches `out` back into the artifact store; `image` builds in a `docker` job (own engine; `platform` as declared) from
  a `git archive` of the commit and comes back as a `docker save` stream that is loaded here, the loaded id checked
  against the job's `--iidfile`; `smoke`/`retain`/`check` then run here as before. Queue unavailable (75/76/255) = the
  build runs on the release host, logged; a failed remote build fails the artifact (4 unchanged).
  `command` = `live`/`deploy`/`restore`/`check` as in
  `release-targets-cli.ts`.
- **Result**: `$KIT_RESULT` with the last environment's ids. Exit 0 live/noop, 4 unchanged (artifact, earlier
  environment, freeze-only), 5 restored (every switched target back and self-restoring: slots), 1 held.
- **Tier A**: `rollback` puts each target of the last environment back on the id its last release replaced (state),
  `rollback --check` proves what is live now can be restored (release dir + dry-run switch, retained image, Pages
  deployment), `backup` runs the product's backup command.
- Placeholders: `{commit} {sha7} {sha12} {version} {env} {artifact} {image} {dir} {out} {publish} {site} {product}
  {state}`, every key of `vars` and of the environment's `vars`. Test: `bun test kit/core/rollout/product-release.test.ts`.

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
