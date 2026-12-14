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

function page(path: string, status: number, needle?: string | string[]) {
  const url = `${website}${path}`;
  const needles = needle === undefined ? [] : Array.isArray(needle) ? needle : [needle];
  return check(`${url} -> ${status}${needles.length ? ` with "${needles.join('", "')}"` : ""}`, async () => {
    const response = await get(url);
    if (response.status !== status) return `status ${response.status}`;
    const body = needles.length ? await response.text() : "";
    const missing = needles.filter((n) => !body.includes(n));
    return missing.length ? `content missing: ${missing.join(", ")}` : undefined;
  });
}

await check(`${website}${apiPaths.health} healthy`, async () => {
  const health = await waitForHealth(`${website}${apiPaths.health}`, { timeoutMs });
  return health.ok ? undefined : `${health.detail} after ${Math.round(health.waitedMs / 1000)} s`;
});
if (failures === 0) {
  // The den page: H1, the seven bays, the poster it preloads.
  await page("/", 200, [
    "One Mac mini.",
    "Seven apps.",
    ...["LofiHood", "CafeSignal", "CampusCue", "SpotterFuel", "WakeArc", "MoveHalo", "CommentVia"],
    "/den/film/poster-landscape.avif",
  ]);
  await page("/robots.txt", 200, target.kind === "production" ? "Sitemap:" : "Disallow: /");
  await page("/sitemap.xml", 200, "<urlset");
  await page("/llms.txt", 200, `# ${product.name}`);
  await page("/opengraph-image", 200);
  for (const cut of ["landscape", "portrait"]) {
    await page(`/den/film/poster-${cut}.avif`, 200);
    for (const kind of ["av1", "h264", "intra"]) await page(`/den/film/${cut}-${kind}.mp4`, 200);
  }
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
