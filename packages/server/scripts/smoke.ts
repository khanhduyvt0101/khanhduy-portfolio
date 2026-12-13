/**
 * `bun run smoke production|<slot> [--api <url>] [--website <url>] [--timeout <seconds>] [--skip-website]`
 *
 * Read-only checks of a deployment. Starts by polling the API health endpoint until it answers healthy (no fixed
 * sleep: a fresh deploy is checked as soon as it is reachable), then verifies the routes users depend on. Never
 * sends email and never writes user data. Exit code 0 = all passed, 5 = a check failed.
 */
import { apiPaths, sessionSchema } from "@khanhduy-portfolio/util/api";
import { hostsFor, isSlot, type Target } from "@khanhduy-portfolio/util/hosts";
import { product } from "@khanhduy-portfolio/util/product";
import { waitForHealth } from "./lib/health.ts";
import { dohFetch } from "./lib/resolve.ts";
import { flag, option, positionals } from "./lib/run.ts";

const targetName = positionals(["api", "website", "timeout"])[0] ?? "";
if (targetName !== "production" && !isSlot(targetName)) {
  console.error(`Target "${targetName}": name production or a preview slot (there is no default).`);
  process.exit(1);
}
const target: Target = targetName === "production" ? { kind: "production" } : { kind: "preview", slot: targetName };
const hosts = hostsFor(target);
const api = option("api") ?? hosts.api;
const website = option("website") ?? hosts.website;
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

function page(url: string, needle?: string) {
  return check(`${url} -> 200${needle ? ` with "${needle}"` : ""}`, async () => {
    const response = await get(url);
    if (response.status !== 200) return `status ${response.status}`;
    return needle && !(await response.text()).includes(needle) ? "content missing" : undefined;
  });
}

await check(`${api}${apiPaths.health} healthy`, async () => {
  const health = await waitForHealth(`${api}${apiPaths.health}`, { timeoutMs });
  return health.ok ? undefined : `${health.detail} after ${Math.round(health.waitedMs / 1000)} s`;
});
if (failures === 0) {
  await check("API session signed out -> null", async () => {
    const response = await get(`${api}${apiPaths.session}`);
    const parsed = sessionSchema.safeParse(await response.json().catch(() => null));
    return response.status === 200 && parsed.success && parsed.data.user === null
      ? undefined
      : `status ${response.status}`;
  });
  await check("API auth mounted", async () => {
    const response = await get(`${api}${apiPaths.auth}/ok`);
    return response.status === 200 ? undefined : `status ${response.status}`;
  });
  await check("API checkout refuses anonymous callers", async () => {
    const response = await dohFetch(`${api}${apiPaths.checkout}`, {
      method: "POST",
      body: "{}",
      signal: AbortSignal.timeout(20_000),
    });
    return response.status === 401 ? undefined : `status ${response.status}`;
  });
  if (!flag("skip-website")) {
    await check(`${website}/healthz healthy`, async () => {
      const health = await waitForHealth(`${website}/healthz`, { timeoutMs });
      return health.ok ? undefined : health.detail;
    });
    await page(`${website}/`, product.name);
    await page(`${website}/pricing`, "Pro");
    await page(`${website}/privacy`);
    await page(`${website}/terms`);
    await page(`${website}/sign-in`);
    await page(`${website}/robots.txt`, "Sitemap:");
    await page(`${website}/sitemap.xml`, "<urlset");
  }
}

console.log(failures ? `\n${failures} smoke check(s) failed` : "\nSmoke passed");
process.exit(failures ? 5 : 0);
