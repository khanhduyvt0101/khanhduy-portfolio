/**
 * `bun run deploy:production [--dry-run]` = `bun scripts/deploy.ts production [--dry-run] [--all]
 *   [--observe <seconds>] [--max-errors <n>] [--canary <percent>] [--allow-dirty]`
 * The target is the first argument and has no default; previews go through `bun run preview <slot>`.
 *
 * Production release of the website Worker with a gradual rollout. The kit's web pack script, cut down to the one
 * Worker the portfolio has (no API, database or signed-in app: `.kit/customizations.md`).
 *   Plan. `/healthz` names the release live now; `git diff <that release>..HEAD` over the Worker's inputs (its package,
 *      the kit modules it imports, `packages/util`, lockfile, root package.json) decides whether it is deployed
 *      (`changedUnits`, `kit/core/rollout`). An unknown or non-ancestor release deploys it; `--all` deploys anyway.
 *   0. Build. Source maps: uploaded to watch in the background when the production WATCH_KEY is set (WATCH_URL +
 *      WATCH_TOKEN needed then); skipped while telemetry is off. A failed map is a warning, never a failed release.
 *   1-3 in `kit/core/rollout`: `wrangler versions upload` (no traffic), the new version takes `--canary` percent
 *      (default 10), is polled until healthy (pinned with a version override), watched for `--observe` seconds
 *      (default 45; health + at most `--max-errors` watch errors of the release when watch is configured), then
 *      promoted to 100 percent or all traffic goes back to the previous version (exit 5).
 * After the rollout: smoke test, sitemap and changed URLs to search engines, tag `deploy-<stamp>`.
 *
 * `--dry-run` prints every step and wrangler command without touching Cloudflare, git tags or watch.
 * Exit codes: 0 deployed (or nothing changed), 1 precondition or tool failure, 5 rolled back or smoke failed.
 */

import { hostsFor, type Target } from "@khanhduy-portfolio/util/hosts";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changedUnits, type RolloutOptions, rolloutParallel } from "@kit/rollout";
import { deployTarget } from "@kit/watch/kit/config";
import { type Cf, type Worker, workersDriver } from "./lib/cloudflare.ts";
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
import { writeWorkerConfig } from "./lib/worker-config.ts";

if (!deployTarget(process.argv.slice(2), ["production"])) {
  console.error(
    "usage: bun scripts/deploy.ts production [--dry-run] [--all] (the target is required; previews: bun run preview <slot>)",
  );
  process.exit(1);
}
const cf: Cf = { dryRun: flag("dry-run") };
const maxErrors = Number(option("max-errors") ?? 3);
const canary = Math.min(50, Math.max(1, Number(option("canary") ?? 10)));
const STATIC_OBSERVE_S = 45;
const target: Target = { kind: "production" };
const hosts = hostsFor(target);
const websiteDir = join(import.meta.dir, "..");
const repoRoot = join(websiteDir, "../..");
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

// ---- plan: did the website's inputs change since the release it serves? Tests never change a build.
const healthUrl = `${hosts.website}/healthz`;
step(
  `Plan release ${release}: is the website's input changed since the release it serves${flag("all") ? " (--all)" : ""}`,
);
const plan = changedUnits({
  units: [
    {
      name: "website",
      paths: ["packages/website", "kit/core/watch", "kit/core/feedback", "kit/core/support-chat"],
      deployed: await deployedRelease(healthUrl),
    },
  ],
  shared: ["packages/util", "bun.lock", "package.json"],
  ignore: ["packages/website/test"],
  all: flag("all"),
  diff: (base, head) => {
    const ancestor = run(["git", "merge-base", "--is-ancestor", base, head], { cwd: repoRoot, allowFailure: true });
    if (!ancestor.ok) return null;
    const out = run(["git", "diff", "--name-only", `${base}..${head}`], { cwd: repoRoot, allowFailure: true });
    return out.ok ? out.stdout.split("\n").filter(Boolean) : null;
  },
});
const timings: Record<string, number> = {};
const mark = (phase: string) => {
  timings[phase] = Math.round((Date.now() - started) / 100) / 10;
};
mark("plan");
for (const unit of plan) console.log(`  ${unit.name}: ${unit.changed ? "DEPLOY" : "keep"} (${unit.reason})`);
if (!plan.some((u) => u.changed)) {
  console.log("\nNothing to deploy: no website input changed since the live release (--all deploys anyway).");
  process.exit(0);
}
const observeS = Number(option("observe") ?? STATIC_OBSERVE_S);

// ---- 0. build (production vars: the source wrangler.jsonc env.production)
step(`Build the website (release ${release})`);
if (cf.dryRun) console.log(`  [dry-run] bun run build in ${websiteDir} (CLOUDFLARE_ENV=production)`);
else {
  await runAsync(["bun", "run", "build"], {
    cwd: websiteDir,
    env: { APP_RELEASE: release, CLOUDFLARE_ENV: "production" },
  });
  // The build leaves a redirect that makes a later bare deploy command ship this bundle; every command below names
  // its config, so remove it.
  rmSync(join(websiteDir, ".wrangler/deploy/config.json"), { force: true });
}
const web: Worker = cf.dryRun
  ? { cwd: websiteDir, config: "build/server/wrangler.production.gen.json", name: "khanhduy-portfolio-web" }
  : writeWorkerConfig(websiteDir, "website", target, release);
if (!cf.dryRun) await runAsync(["bun", "scripts/store-pages.ts", web.config], { cwd: websiteDir });
const webVars = cf.dryRun
  ? {}
  : ((JSON.parse(readFileSync(join(websiteDir, web.config), "utf8")) as { vars?: Record<string, unknown> }).vars ?? {});
const mapTarget = sourceMapTarget(cf.dryRun, Boolean(webVars.WATCH_KEY));
mark("built");

// ---- source maps (only while telemetry is on): upload in the background; traffic waits for them at most 60 s
const MAPS_WAIT_MS = 60_000;
let maps: Promise<UploadResult | null> = Promise.resolve(null);
let emptyMapDirs: string[] = [];
step("Source maps");
const mapDirs = [join(websiteDir, "build/client"), join(websiteDir, "build/server")];
if (cf.dryRun) console.log(`  [dry-run] upload the source maps of ${mapDirs.join(", ")} when WATCH_KEY is set`);
else if (mapTarget) {
  const collected = collectSourceMaps(mapDirs);
  emptyMapDirs = collected.empty;
  console.log(`  ${collected.files.length} source map(s): uploading in the background`);
  maps = uploadSourceMaps(collected.files, release, mapTarget);
} else console.log("  telemetry is off (no production WATCH_KEY): no upload");

const deployLog = join(repoRoot, ".kit/deploys", `${stamp}.json`);
const record: Record<string, unknown> = { release, workers: { website: release }, observeS };
const writeRecord = () => {
  if (cf.dryRun) return;
  mkdirSync(join(repoRoot, ".kit/deploys"), { recursive: true });
  writeFileSync(deployLog, `${JSON.stringify({ ...record, timings }, null, 2)}\n`);
};
writeRecord();

async function finishSourceMaps(): Promise<void> {
  const result = await maps;
  if (!result && !emptyMapDirs.length) return;
  record.sourceMaps = { ...(result ?? { uploaded: 0, failed: [], retries: 0, ms: 0 }), emptyDirs: emptyMapDirs };
  const problems = [...(result?.failed ?? []), ...emptyMapDirs.map((dir) => `${dir}: no source map in the build`)];
  if (problems.length) {
    const message = `Release ${release}: ${problems.length} source map problem(s); errors of these files keep minified frames`;
    console.warn(`WARNING ${message}:\n  ${problems.slice(0, 10).join("\n  ")}`);
    const reported = await reportReleaseWarning(webVars, release, message, {
      step: "sourcemaps",
      problems: problems.slice(0, 50),
    });
    record.sourceMapWarning = { message, reportedToWatch: reported };
  }
  writeRecord();
}

// ---- 1-3. gradual rollout (kit/core/rollout: canary, pinned health, watch errors, rollback)
const driver = workersDriver(cf, web, release, async () => {
  if (!(await waitForEdge(healthUrl))) throw new Error(`${healthUrl}: no DNS record or certificate after 10 minutes`);
});
const unit: RolloutOptions = {
  name: web.name,
  release,
  driver: {
    ...driver,
    upload: async () => {
      const id = await driver.upload();
      await Promise.race([maps, new Promise((resolve) => setTimeout(resolve, MAPS_WAIT_MS))]);
      return id;
    },
  },
  health: (version) => checkHealth(healthUrl, version ? { version, worker: web.name } : {}),
  errors: (since) => errorsSince(release, since, { service: ["website-worker", "web"] }),
  stages: [canary, 100],
  observeMs: observeS * 1000,
  maxErrors,
  dryRun: cf.dryRun,
};
step(`Roll out ${web.name} (canary ${canary}%, observe ${observeS} s)`);
const rolled = await rolloutParallel([unit], {});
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
    `\nDry run: nothing was deployed. Would smoke test ${hosts.website}, submit the sitemap, then tag deploy-${stamp}.`,
  );
  process.exit(0);
}
step("Smoke test");
const smoke = run(["bun", "scripts/smoke.ts", "production"], { cwd: websiteDir, allowFailure: true });
console.log(smoke.stdout.trim());
if (!smoke.ok) {
  await finishSourceMaps();
  fail("Smoke test failed after promotion: investigate now (rollback: wrangler rollback --name <worker>).", 5);
}
// Search engines: sitemap to Search Console and Bing, changed URLs to IndexNow (each skipped without its credential;
// a failure never fails the deploy). `kit/core/autopilot/scripts/search.ts`, tracking.md rule 12.
step("Submit sitemap and changed URLs to search engines");
const submit = run(["bun", "kit/core/autopilot/scripts/search.ts", "submit", "--site", hosts.website], {
  cwd: repoRoot,
  env: webVars.INDEXNOW_KEY ? { INDEXNOW_KEY: String(webVars.INDEXNOW_KEY) } : {},
  allowFailure: true,
});
console.log(submit.stdout.trim());
run(["git", "tag", "-f", `deploy-${stamp}`], { cwd: repoRoot, allowFailure: true });
run(["git", "push", "-f", "origin", `deploy-${stamp}`], { cwd: repoRoot, allowFailure: true });
await finishSourceMaps();
mark("done");
writeRecord();
console.log(`\nDeployed ${release} to production (website) in ${Math.round((Date.now() - started) / 1000)} s.`);
