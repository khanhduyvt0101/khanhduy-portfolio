/**
 * `bun run deploy:production [--dry-run]` = `bun scripts/deploy.ts production [--dry-run] [--all]
 *   [--observe <seconds>] [--max-errors <n>] [--canary <percent>] [--allow-dirty]`
 * The target is the first argument and has no default; previews go through `bun run preview <slot>`.
 *
 * Production release with a gradual rollout of the Workers whose inputs changed: API, website, signed-in app
 * (`packages/client`, static assets on `app.<domain>`, skipped when the package was deleted).
 *   Plan. Each Worker's `/healthz` names the release it serves; `git diff <that release>..HEAD` over the Worker's
 *      inputs (its package, the kit modules it imports, and the shared `packages/util`, lockfile, root
 *      package.json and worker-config) decides whether it is deployed (`changedUnits`, `kit/core/rollout`). An
 *      unknown or non-ancestor release deploys it; pending migrations always deploy the API; `--all` deploys all.
 *      A Worker that is not deployed keeps serving, and its `/healthz` keeps reporting its own (older) release:
 *      each Worker always reports the commit it was built from, so health stays truthful per Worker.
 *   0. Build every deployed Worker at the same time (the migration check runs meanwhile). Source maps of the deployed
 *      Workers only: debug ids injected, then uploaded in the background (several at a time, retried with backoff)
 *      while the Worker versions upload; a Worker's first traffic move waits for them (at most 60 s). A map that
 *      still fails is a warning (output, deploy log, watch release warning), never a failed release. WATCH_URL +
 *      WATCH_TOKEN are needed (a real release without them stops before building); skipped when the production
 *      WATCH_KEY is empty: telemetry is off, so no error would ever use a map.
 *   1. API deployed: D1 Time Travel bookmark (restore point), then pending migrations. Migrations must be backward
 *      compatible: the previous Worker version keeps serving most traffic during the rollout.
 *   2-4 run in `kit/core/rollout` for every deployed Worker AT THE SAME TIME (`rolloutParallel`):
 *   2. `wrangler versions upload` (no traffic), then the new version takes `--canary` percent (default 10).
 *   3. The new version is polled until it answers healthy (pinned with a version override, no fixed sleep), then
 *      watched (health + at most `--max-errors` watch error events for the release, default 3; skipped with a
 *      warning when watch is not configured), counting only that Worker's watch services and only issues no other
 *      release had in the last 7 days. Window: 120 s when the API is in the release (server code, migrations);
 *      45 s when it is not (website and/or the static app only). `--observe` overrides both.
 *   4. Promote to 100 percent (website and app only after the API, when it is in the release), or send all traffic
 *      back to the previous version. One Worker failing stops the others' canaries and sends every Worker this run promoted back to its previous version, then exits 5.
 * After the rollout: smoke test, sitemap and changed URLs to search engines (website deployed), tag `deploy-<stamp>`.
 *
 * `--dry-run` prints every step and wrangler command without touching Cloudflare, git tags or watch.
 * Exit codes: 0 deployed (or nothing changed), 1 precondition or tool failure, 5 rolled back or smoke failed.
 */

import { apiPaths } from "@khanhduy-portfolio/util/api";
import { hostsFor, type Target } from "@khanhduy-portfolio/util/hosts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changedUnits, type RolloutOptions, rolloutParallel } from "@kit/rollout";
import { deployTarget } from "@kit/watch/kit/config";
import { proxyHost } from "@kit/watch/kit/proxy";
import {
  applyMigrations,
  type Cf,
  d1Bookmark,
  pendingMigrations,
  type Worker,
  workersDriver,
} from "./lib/cloudflare.ts";
import { checkHealth, deployedRelease, waitForEdge } from "./lib/health.ts";
import { flag, gitRelease, option, run, runAsync, step } from "./lib/run.ts";
import {
  collectSourceMaps,
  reportReleaseWarning,
  sourceMapTarget,
  type UploadResult,
  uploadSourceMaps,
} from "./lib/sourcemaps.ts";
import { errorsSince } from "./lib/watch-errors.ts";
import { databaseName, writeWorkerConfig } from "./lib/worker-config.ts";

if (!deployTarget(process.argv.slice(2), ["production"])) {
  console.error(
    "usage: bun scripts/deploy.ts production [--dry-run] [--all] (the target is required; previews: bun run preview <slot>)",
  );
  process.exit(1);
}
const cf: Cf = { dryRun: flag("dry-run") };
const maxErrors = Number(option("max-errors") ?? 3);
const canary = Math.min(50, Math.max(1, Number(option("canary") ?? 10)));
/** Observation of a release with server code (the API) and of one with only the website and the static app. */
const SERVER_OBSERVE_S = 120;
const STATIC_OBSERVE_S = 45;
const target: Target = { kind: "production" };
const hosts = hostsFor(target);
const serverDir = join(import.meta.dir, "..");
const websiteDir = join(serverDir, "../website");
const clientDir = join(serverDir, "../client");
const hasApp = existsSync(join(clientDir, "wrangler.jsonc"));
const repoRoot = join(serverDir, "../..");
const started = Date.now();

if (!cf.dryRun && !flag("allow-dirty")) {
  const branch = run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoRoot }).stdout.trim();
  if (branch !== "main") fail(`Deploy only from main (on ${branch}).`);
  if (run(["git", "status", "--porcelain"], { cwd: repoRoot }).stdout.trim()) fail("Working tree is not clean.");
}
const release = gitRelease();
const stamp = new Date()
  .toISOString()
  .replace(/[-:]/g, "")
  .replace(/\.\d+Z$/, "Z");

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

// ---- plan: which Workers changed since the release each one serves. Inputs = what its build reads: its package,
// the kit modules it imports, and the shared inputs. Tests never change a build.
type Kind = "api" | "website" | "app";
const healthUrls: Record<Kind, string> = {
  api: `${hosts.api}${apiPaths.health}`,
  website: `${hosts.website}/healthz`,
  app: `${hosts.app}/healthz.json`,
};
const inputs: Record<Kind, string[]> = {
  // Server code only: scripts/ are the deploy tooling (worker-config.ts, which writes every config, is shared).
  api: [
    "packages/server/lib",
    "packages/server/drizzle",
    "packages/server/wrangler.jsonc",
    "packages/server/package.json",
    "packages/server/tsconfig.json",
    "kit/core/watch",
    "kit/core/feedback",
    "kit/core/cashbook",
  ],
  website: ["packages/website", "kit/core/watch", "kit/core/feedback", "kit/core/support-chat"],
  // The app imports only the server router's TYPE (erased from the bundle), so server changes do not rebuild it.
  app: ["packages/client", "kit/core/watch", "kit/core/feedback"],
};
const kinds: Kind[] = hasApp ? ["api", "website", "app"] : ["api", "website"];
step(
  `Plan release ${release}: Workers whose inputs changed since the release they serve${flag("all") ? " (--all)" : ""}`,
);
const deployed = Object.fromEntries(
  await Promise.all(kinds.map(async (kind) => [kind, await deployedRelease(healthUrls[kind])] as const)),
) as Partial<Record<Kind, string>>;
const plan = changedUnits({
  units: kinds.map((kind) => ({ name: kind, paths: inputs[kind], deployed: deployed[kind] })),
  shared: ["packages/util", "bun.lock", "package.json", "packages/server/scripts/lib/worker-config.ts"],
  ignore: ["packages/server/test", "packages/website/test", "packages/client/test"],
  all: flag("all"),
  diff: (base, head) => {
    const ancestor = run(["git", "merge-base", "--is-ancestor", base, head], { cwd: repoRoot, allowFailure: true });
    if (!ancestor.ok) return null;
    const out = run(["git", "diff", "--name-only", `${base}..${head}`], { cwd: repoRoot, allowFailure: true });
    return out.ok ? out.stdout.split("\n").filter(Boolean) : null;
  },
});
const deploys = new Set(plan.filter((u) => u.changed).map((u) => u.name as Kind));
/** Seconds since the start at each phase: printed at the end and kept in the deploy log. */
const timings: Record<string, number> = {};
const mark = (phase: string) => {
  timings[phase] = Math.round((Date.now() - started) / 100) / 10;
};
mark("plan");

const api = writeWorkerConfig(serverDir, "api", target, release);
const database = databaseName(serverDir, target);
const prodVars = (JSON.parse(readFileSync(join(serverDir, api.config), "utf8")) as { vars?: Record<string, unknown> })
  .vars;
// Where source maps go; a real release without the upload credentials stops here, before anything is built.
const mapTarget = deploys.size ? sourceMapTarget(cf.dryRun, Boolean(prodVars?.WATCH_KEY)) : null;

// ---- 0. build what is deployed, every Worker at the same time (child processes; the website and app builds start
// before the migration check, which only decides about the API)
const builds: Promise<unknown>[] = [];
let web: Worker | null = null;
if (deploys.has("website")) {
  step(`Build the website (release ${release})`);
  builds.push(
    runAsync(["bun", "run", "build"], {
      cwd: websiteDir,
      env: { APP_RELEASE: release, CLOUDFLARE_ENV: "production" },
    }).then(() => {
      // The build leaves a redirect that makes a later bare deploy command in the website package ship this
      // production bundle. Every command below names its config, so remove it: without it a bare command has
      // nothing to deploy.
      rmSync(join(websiteDir, ".wrangler/deploy/config.json"), { force: true });
      web = writeWorkerConfig(websiteDir, "website", target, release);
    }),
  );
}
// The app's watch key and host are public build-time vars of the production build (same values as the API's).
// A dry run leaves the build to the gate's `client:build` step (building here too would race it on `dist/`).
const app = hasApp && deploys.has("app") ? writeWorkerConfig(clientDir, "app", target, release) : null;
if (app) {
  step(`Build the app (release ${release})`);
  const watch = {
    VITE_WATCH_KEY: String(prodVars?.WATCH_KEY ?? ""),
    // WATCH_PROXY "1": the app posts to the API's first-party ingest path (tracking.md rule 13)
    VITE_WATCH_HOST:
      prodVars?.WATCH_PROXY === "1" && prodVars?.WATCH_HOST
        ? proxyHost(hostsFor({ kind: "production" }).api)
        : String(prodVars?.WATCH_HOST ?? ""),
  };
  if (cf.dryRun) console.log(`  [dry-run] bun run build in ${clientDir} (APP_RELEASE=${release})`);
  else builds.push(runAsync(["bun", "run", "build"], { cwd: clientDir, env: { APP_RELEASE: release, ...watch } }));
}
const buildApi = () => {
  step(`Build the API (release ${release})`);
  if (!cf.dryRun) builds.push(runAsync(["bun", "run", "build"], { cwd: serverDir }));
};
if (deploys.has("api")) buildApi();

// Pending migrations belong to the API: they always deploy it (the restore point is taken before them).
const pending = pendingMigrations(cf, api, database);
// (A dry run cannot read the remote table: it lists every local file as pending, so it does not force the API.)
if (pending.length && !deploys.has("api") && !cf.dryRun) {
  deploys.add("api");
  const unit = plan.find((u) => u.name === "api");
  if (unit) Object.assign(unit, { changed: true, reason: `${pending.length} pending migration(s)` });
  buildApi();
}
for (const unit of plan)
  console.log(`  ${unit.name}: ${deploys.has(unit.name as Kind) ? "DEPLOY" : "keep"} (${unit.reason})`);
if (!deploys.size) {
  console.log(`\nNothing to deploy: no Worker input changed since the live releases (--all deploys anyway).`);
  process.exit(0);
}
const userObserve = option("observe");
const observeS = userObserve ? Number(userObserve) : deploys.has("api") ? SERVER_OBSERVE_S : STATIC_OBSERVE_S;
const observeMs = observeS * 1000;
step(
  `Observe ${observeS} s per canary: ${
    userObserve
      ? "--observe"
      : deploys.has("api")
        ? "the API (server code) is in this release"
        : `no server code in this release (${[...deploys].join(" + ")} only); API releases observe ${SERVER_OBSERVE_S} s`
  }`,
);
await Promise.all(builds);
mark("built");

// ---- source maps: debug ids go into the bundles now (before the Worker upload); the maps of the Workers deployed
// (only those: a kept Worker's maps are already in watch) upload in the background, several at a time with retries,
// while the Workers upload. No traffic moves before they landed (watch symbolicates an error when it arrives), at
// most MAPS_WAIT_MS. A map that still fails never fails the release: warning, deploy log, watch release warning.
const MAPS_WAIT_MS = 60_000;
const mapDirs = [
  ...(deploys.has("website") ? [join(websiteDir, "build/client"), join(websiteDir, "build/server")] : []),
  ...(deploys.has("api") ? [join(serverDir, "build/worker")] : []),
  ...(app ? [join(clientDir, "dist")] : []),
];
let maps: Promise<UploadResult | null> = Promise.resolve(null);
let emptyMapDirs: string[] = [];
step("Source maps");
if (cf.dryRun)
  console.log(`  [dry-run] inject debug ids, upload the source maps of ${mapDirs.join(", ")} for release ${release}`);
else if (mapTarget) {
  const collected = collectSourceMaps(mapDirs);
  emptyMapDirs = collected.empty;
  console.log(`  ${collected.files.length} source map(s): uploading in the background`);
  maps = uploadSourceMaps(collected.files, release, mapTarget);
}
let mapsDone = false;
void maps.then(() => {
  mapsDone = true;
  mark("maps");
});
/** Before a Worker's first traffic move: waits for the maps, at most MAPS_WAIT_MS after the first caller. */
let mapsGate: Promise<void> | undefined;
const mapsBeforeTraffic = (name: string) => {
  mapsGate ??= (async () => {
    if (mapsDone) return;
    const waited = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = await Promise.race([
      maps.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), MAPS_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (late)
      console.log(
        `  source maps still uploading after ${MAPS_WAIT_MS / 1000} s: traffic moves anyway (an error before they land keeps minified frames)`,
      );
    else console.log(`  ${name}: waited ${((Date.now() - waited) / 1000).toFixed(1)} s for the source maps`);
  })();
  return mapsGate;
};

// ---- 1. database (API releases): restore point first, then migrations
let bookmark: string | undefined;
if (deploys.has("api")) {
  bookmark = d1Bookmark(cf, api, database);
  step(
    `D1 ${database} bookmark ${bookmark} (restore: wrangler d1 time-travel restore ${database} --bookmark ${bookmark})`,
  );
}
const deployLog = join(repoRoot, ".kit/deploys", `${stamp}.json`);
// Which Worker serves which release after this run (kept ones keep theirs): the record health cannot give alone.
const record: Record<string, unknown> = {
  release,
  database,
  bookmark: bookmark ?? null,
  pending,
  workers: Object.fromEntries(
    plan.map((u) => [u.name, deploys.has(u.name as Kind) ? release : (u.deployed ?? "unknown")]),
  ),
  observeS,
};
const writeRecord = () => {
  if (cf.dryRun) return;
  mkdirSync(join(repoRoot, ".kit/deploys"), { recursive: true });
  writeFileSync(deployLog, `${JSON.stringify({ ...record, timings }, null, 2)}\n`);
};
writeRecord();
if (!deploys.has("api")) step("No API in this release: no restore point, no migration");
else if (pending.length) {
  step(`Apply ${pending.length} migration(s): ${pending.join(", ")}`);
  applyMigrations(cf, api, database);
} else step("No pending migration");

/** Waits for the background map upload, records it, and turns a failure into a warning (never an exit code). */
async function finishSourceMaps(): Promise<void> {
  const result = await maps;
  if (!result && !emptyMapDirs.length) return;
  record.sourceMaps = { ...(result ?? { uploaded: 0, failed: [], retries: 0, ms: 0 }), emptyDirs: emptyMapDirs };
  if (result)
    console.log(
      `  source maps: ${result.uploaded} uploaded in ${(result.ms / 1000).toFixed(1)} s${result.retries ? ` (${result.retries} retries)` : ""}`,
    );
  const problems = [...(result?.failed ?? []), ...emptyMapDirs.map((dir) => `${dir}: no source map in the build`)];
  if (problems.length) {
    const message = `Release ${release}: ${problems.length} source map problem(s); errors of these files keep minified frames`;
    console.warn(`WARNING ${message}:\n  ${problems.slice(0, 10).join("\n  ")}`);
    const reported = await reportReleaseWarning(prodVars, release, message, {
      step: "sourcemaps",
      problems: problems.slice(0, 50),
    });
    record.sourceMapWarning = { message, reportedToWatch: reported };
  }
  writeRecord();
}
mark("prepared");

// ---- 2-4. gradual rollout of every deployed Worker in parallel (kit/core/rollout: canary, pinned health, watch
// errors, rollback; one failure rolls back the whole release). `services`: the watch service names this Worker's
// code sends (lib/telemetry.ts, website lib/telemetry.ts and workers/app.ts): errors of another Worker share the
// release id and must not roll this one back.
function unit(worker: Worker, healthUrl: string, services: string[]): RolloutOptions {
  // A new custom domain needs its DNS record and its certificate first: wait for both without asking the local
  // resolver (runs after the routes are applied, before any traffic moves; at once when both exist).
  const driver = workersDriver(cf, worker, release, async () => {
    if (!(await waitForEdge(healthUrl))) throw new Error(`${healthUrl}: no DNS record or certificate after 10 minutes`);
  });
  return {
    name: worker.name,
    release,
    // The version uploads while the source maps do; its first traffic move waits for them (`mapsBeforeTraffic`).
    driver: {
      ...driver,
      upload: async () => {
        const id = await driver.upload();
        await mapsBeforeTraffic(worker.name);
        return id;
      },
    },
    health: (version) => checkHealth(healthUrl, version ? { version, worker: worker.name } : {}),
    errors: (since) => errorsSince(release, since, { service: services }),
    stages: [canary, 100],
    observeMs,
    maxErrors,
    dryRun: cf.dryRun,
  };
}
const units: RolloutOptions[] = [];
if (deploys.has("api")) units.push(unit(api, healthUrls.api, ["worker-api"]));
if (web) units.push(unit(web, healthUrls.website, ["website-worker", "web"]));
// The app: static files only, so health is the build's `healthz.json` (release of this build) pinned to the version.
if (app) units.push(unit(app, healthUrls.app, ["app"]));
// Canaries run side by side, but the website and the app move to 100% only after the API did: a new client never
// talks to the old server for more than its canary share (the old order's guarantee).
const promoteAfter = deploys.has("api")
  ? Object.fromEntries(units.filter((u) => u.name !== api.name).map((u) => [u.name, [api.name]]))
  : {};
step(
  `Roll out ${units.map((u) => u.name).join(", ")} in parallel (canary ${canary}%, observe ${observeS} s${
    Object.keys(promoteAfter).length ? "; website/app promote after the API" : ""
  })`,
);
const rolled = await rolloutParallel(units, { promoteAfter });
mark("rolledOut");
for (const r of rolled.results) {
  console.log(`  ${r.name}: ${r.result.outcome}${r.reverted ? `, reverted ${r.reverted}` : ""} (${r.result.detail})`);
  if (r.result.rollbackFailed || r.reverted === "failed")
    console.error(
      `ROLLBACK FAILED for ${r.name}: run \`wrangler rollback ${r.result.previous} --name ${r.name}\` now.`,
    );
}
if (!rolled.ok) {
  await finishSourceMaps();
  fail(`Release ${release} rolled back: ${rolled.failure}`, 5);
}

if (cf.dryRun) {
  console.log(
    `\nDry run: nothing was deployed. Would smoke test ${hosts.website} and ${hosts.api}, submit the sitemap, then tag deploy-${stamp}.`,
  );
  process.exit(0);
}
step("Smoke test");
const smoke = run(["bun", "scripts/smoke.ts", "production"], { cwd: serverDir, allowFailure: true });
console.log(smoke.stdout.trim());
if (!smoke.ok) {
  await finishSourceMaps();
  fail("Smoke test failed after promotion: investigate now (rollback: wrangler rollback --name <worker>).", 5);
}
// Search engines: sitemap to Search Console and Bing, changed URLs to IndexNow (each skipped without its
// credential; a failure never fails the deploy). `kit/core/autopilot/scripts/search.ts`, tracking.md rule 12.
if (web) {
  step("Submit sitemap and changed URLs to search engines");
  const webVars = (
    JSON.parse(readFileSync(join(websiteDir, (web as Worker).config), "utf8")) as { vars?: Record<string, unknown> }
  ).vars;
  const submit = run(["bun", "kit/core/autopilot/scripts/search.ts", "submit", "--site", hosts.website], {
    cwd: repoRoot,
    env: webVars?.INDEXNOW_KEY ? { INDEXNOW_KEY: String(webVars.INDEXNOW_KEY) } : {},
    allowFailure: true,
  });
  console.log(submit.stdout.trim());
}
run(["git", "tag", "-f", `deploy-${stamp}`], { cwd: repoRoot, allowFailure: true });
run(["git", "push", "-f", "origin", `deploy-${stamp}`], { cwd: repoRoot, allowFailure: true });
await finishSourceMaps();
mark("done");
writeRecord();
const kept = plan.filter((u) => !deploys.has(u.name as Kind)).map((u) => `${u.name}@${u.deployed}`);
console.log(
  `\nDeployed ${release} to production (${[...deploys].join(", ")}; kept: ${kept.join(", ") || "none"}) in ${Math.round(
    (Date.now() - started) / 1000,
  )} s (preparation ${timings.prepared} s, builds done at ${timings.built} s, source maps done at ${timings.maps ?? "-"} s, rollout done at ${timings.rolledOut} s).`,
);
