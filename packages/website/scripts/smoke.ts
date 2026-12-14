/**
 * `bun run smoke production|<slot> [--website <url>] [--timeout <seconds>]`
 *
 * Read-only checks of a website deployment. Starts by polling `/healthz` until it answers healthy (no fixed sleep: a
 * fresh deploy is checked as soon as it is reachable), then verifies the URLs visitors and crawlers depend on. Exit
 * code 0 = all passed, 5 = a check failed. The portfolio has no API (`.kit/customizations.md`).
 */
import { apiPaths } from "@khanhduy-portfolio/util/api";
import { hostsFor, isSlot, type Target } from "@khanhduy-portfolio/util/hosts";
import { product } from "@khanhduy-portfolio/util/product";
import { waitForHealth } from "./lib/health.ts";
import { dohFetch } from "./lib/resolve.ts";
import { option, positionals } from "./lib/run.ts";

const targetName = positionals(["website", "timeout"])[0] ?? "";
if (targetName !== "production" && !isSlot(targetName)) {
  console.error(`Target "${targetName}": name production or a preview slot (there is no default).`);
  process.exit(1);
}
const target: Target = targetName === "production" ? { kind: "production" } : { kind: "preview", slot: targetName };
const website = option("website") ?? hostsFor(target).website;
const timeoutMs = Number(option("timeout") ?? 120) * 1000;
let failures = 0;

async function check(label: string, fn: () => Promise<string | undefined>): Promise<void> {
  let problem: string | undefined;
  try {
    problem = await fn();
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  if (problem) failures++;
  console.log(`${problem ? "FAIL" : "ok  "} ${label}${problem ? `: ${problem}` : ""}`);
}

const get = (url: string) =>
  dohFetch(url, { redirect: "manual", headers: { "user-agent": "kit-smoke" }, signal: AbortSignal.timeout(20_000) });

function page(path: string, status: number, needle?: string) {
  const url = `${website}${path}`;
  return check(`${url} -> ${status}${needle ? ` with "${needle}"` : ""}`, async () => {
    // A fresh deploy can serve the previous version's assets for a few seconds while the edge catches up: retry.
    let problem: string | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await Bun.sleep(4000);
      const response = await get(url);
      if (response.status !== status) problem = `status ${response.status}`;
      else problem = needle && !(await response.text()).includes(needle) ? "content missing" : undefined;
      if (!problem) return undefined;
    }
    return problem;
  });
}

await check(`${website}${apiPaths.health} healthy`, async () => {
  const health = await waitForHealth(`${website}${apiPaths.health}`, { timeoutMs });
  return health.ok ? undefined : `${health.detail} after ${Math.round(health.waitedMs / 1000)} s`;
});
if (failures === 0) {
  await page("/", 200, "I design, build and ship my own small, calm apps.");
  await page("/", 200, "LofiHood");
  await page("/", 200, "<title>Khanh Duy - Indie hacker</title>");
  await page("/apple-touch-icon.png", 200);
  await page("/robots.txt", 200, target.kind === "production" ? "Sitemap:" : "Disallow: /");
  await page("/sitemap.xml", 200, "<urlset");
  await page("/llms.txt", 200, `# ${product.name}`);
  await page("/opengraph-image", 200);
  await page("/mini/poster-night-l.avif", 200);
  await page("/mini/tex/sky-night.webp", 200);
  await page("/mini/tex/rain-mask.webp", 200);
  await page("/mini/shots/lofihood.webp", 200);
  await page("/this-page-does-not-exist", 404, "Return home");
  if (target.kind === "production")
    await check(`https://${product.domain}/ -> 308 ${website}/`, async () => {
      const response = await get(`https://${product.domain}/?ref=smoke`);
      const location = response.headers.get("location");
      return response.status === 308 && location === `${website}/?ref=smoke`
        ? undefined
        : `status ${response.status} ${location}`;
    });
}

console.log(failures ? `\n${failures} smoke check(s) failed` : "\nSmoke passed");
process.exit(failures ? 5 : 0);
