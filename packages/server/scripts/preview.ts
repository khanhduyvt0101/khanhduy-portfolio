/**
 * `bun run preview <slot> [--dry-run]`: deploys a preview slot: API `khanhduy-portfolio-api-<slot>`
 * (https://<slot>-api.khanhduy.com), website `khanhduy-portfolio-web-<slot>` (https://<slot>.khanhduy.com) and app
 * `khanhduy-portfolio-app-<slot>` (https://<slot>-app.khanhduy.com, when `packages/client` exists) on the preview D1
 * and sandbox payments, then smoke tests it. Previews take all traffic at once: gradual rollout is for production.
 */

import { hostsFor, isSlot, type Target } from "@khanhduy-portfolio/util/hosts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { applyMigrations, type Cf, deployAll, ensureAuthSecret } from "./lib/cloudflare.ts";
import { waitForDns } from "./lib/health.ts";
import { flag, gitRelease, run, step } from "./lib/run.ts";
import { databaseName, writeWorkerConfig } from "./lib/worker-config.ts";

const slot = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "";
if (!isSlot(slot)) {
  console.error("usage: bun run preview <slot> [--dry-run]   (slot: lowercase letters, digits, dashes)");
  process.exit(1);
}
const cf: Cf = { dryRun: flag("dry-run") };
const target: Target = { kind: "preview", slot };
const release = gitRelease();
const serverDir = join(import.meta.dir, "..");
const websiteDir = join(serverDir, "../website");
const clientDir = join(serverDir, "../client");
const hasApp = existsSync(join(clientDir, "wrangler.jsonc"));

step(`Build the website (release ${release})`);
run(["bun", "run", "build"], { cwd: websiteDir, env: { APP_RELEASE: release, CLOUDFLARE_ENV: "preview" } });

const api = writeWorkerConfig(serverDir, "api", target, release);
const web = writeWorkerConfig(websiteDir, "website", target, release);
const app = hasApp ? writeWorkerConfig(clientDir, "app", target, release) : null;
if (app) {
  step(`Build the app (release ${release})`);
  run(["bun", "run", "build"], { cwd: clientDir, env: { APP_RELEASE: release } });
}
const database = databaseName(serverDir, target);

step(`Apply migrations to ${database}`);
applyMigrations(cf, api, database);
step(`Session secret of ${api.name}: ${ensureAuthSecret(cf, api)}`);
step(`Deploy ${api.name}`);
deployAll(cf, api, release);
step(`Deploy ${web.name}`);
deployAll(cf, web, release);
if (app) {
  step(`Deploy ${app.name}`);
  deployAll(cf, app, release);
}

const hosts = hostsFor(target);
if (cf.dryRun) {
  console.log(`\nDry run: nothing was deployed. Would smoke test ${hosts.website} and ${hosts.api}.`);
} else {
  step("Smoke test");
  // A new slot's custom domains need DNS (checked without the local resolver) and a certificate (up to 10 min).
  for (const host of [hosts.api, hosts.website])
    if (!(await waitForDns(host))) console.error(`${host}: no DNS record yet`);
  const smoke = run(["bun", "scripts/smoke.ts", slot, "--timeout", "600"], { cwd: serverDir, allowFailure: true });
  console.log(smoke.stdout.trim());
  if (!smoke.ok) process.exit(5);
  console.log(`\nPreview ${slot}: website ${hosts.website}  api ${hosts.api}${app ? `  app ${hosts.app}` : ""}`);
}
