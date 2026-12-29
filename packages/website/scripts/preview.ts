/**
 * `bun run preview <slot> [--dry-run] [--workers-dev <account-subdomain>]`: builds and deploys the website Worker
 * `khanhduy-portfolio-web-<slot>`, then smoke tests it. Default host: `https://<slot>.khanhduy.com` (a custom domain:
 * the first deploy of a slot creates its DNS record). `--workers-dev <subdomain>`: no custom domain, the slot answers on
 * `https://khanhduy-portfolio-web-<slot>.<subdomain>.workers.dev` (no DNS change). Previews take all traffic at once:
 * gradual rollout is for production. The portfolio has no API, database or app (`.kit/customizations.md`).
 */

import { isSlot, type Target } from "@khanhduy-portfolio/util/hosts";
import { join } from "node:path";
import { type Cf, deployAll } from "./lib/cloudflare.ts";
import { waitForDns } from "./lib/health.ts";
import { flag, gitRelease, option, run, step } from "./lib/run.ts";
import { writeWorkerConfig } from "./lib/worker-config.ts";

const args = process.argv.slice(2);
const slot = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--workers-dev") ?? "";
if (!isSlot(slot)) {
  console.error(
    "usage: bun run preview <slot> [--dry-run] [--workers-dev <account-subdomain>]   (slot: lowercase letters, digits, dashes)",
  );
  process.exit(1);
}
const cf: Cf = { dryRun: flag("dry-run") };
const workersDev = option("workers-dev");
const target: Target = { kind: "preview", slot };
const release = gitRelease();
const websiteDir = join(import.meta.dir, "..");

step(`Build the website (release ${release})`);
run(["bun", "run", "build"], { cwd: websiteDir, env: { APP_RELEASE: release, CLOUDFLARE_ENV: "preview" } });

const web = writeWorkerConfig(websiteDir, "website", target, release, workersDev);
run(["bun", "scripts/store-pages.ts", web.config], { cwd: websiteDir });
step(`Deploy ${web.name}`);
deployAll(cf, web, release);

if (cf.dryRun) {
  console.log(`\nDry run: nothing was deployed. Would smoke test ${web.url}.`);
} else {
  step("Smoke test");
  // A new slot's custom domain needs DNS (checked without the local resolver) and a certificate (up to 10 min).
  if (!workersDev && !(await waitForDns(web.url))) console.error(`${web.url}: no DNS record yet`);
  const smoke = run(["bun", "scripts/smoke.ts", slot, "--website", web.url, "--timeout", "600"], {
    cwd: websiteDir,
    allowFailure: true,
  });
  console.log(smoke.stdout.trim());
  if (!smoke.ok) process.exit(5);
  console.log(`\nPreview ${slot}: website ${web.url}`);
}
