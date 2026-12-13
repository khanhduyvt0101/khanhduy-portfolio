// `kit context --job growth` section `research`: free sources by default, data providers only behind the spend guard.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDERS, type ProviderEnv } from "./src/commands/context.ts";
import { compact, RESEARCH_FEATURE, type ResearchDeps, researchBrief } from "./src/commands/context-research.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-context-research-"));
let decision: "allow" | "deny" | "degrade" = "allow";
const checks: Record<string, unknown>[] = [];
const usage: Record<string, unknown>[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (path === "/v1/guard/check") {
      checks.push({
        ...body,
        client: req.headers.get("x-spend-client"),
        signed: !!req.headers.get("x-spend-signature"),
      });
      return Response.json({ decision, status: decision === "allow" ? "ok" : "over", reason: "budget", rule: 1 });
    }
    if (path === "/v1/usage") {
      usage.push(...((body.events as Record<string, unknown>[]) ?? []));
      return Response.json({ ok: true, accepted: 1, rejected: [] });
    }
    return new Response("?", { status: 404 });
  },
});
afterAll(() => {
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});
const creds = { url: `http://127.0.0.1:${server.port}`, client: "acme-runner", secret: "x".repeat(32) };
const CASHBOOK_KEYS = [
  "CASHBOOK_URL",
  "CASHBOOK_CLIENT",
  "CASHBOOK_SECRET",
  "SPEND_URL",
  "SPEND_CLIENT",
  "SPEND_SECRET",
];
const WATCH_KEYS = ["WATCH_URL", "WATCH_READ_TOKEN", "WATCH_TOKEN", "WATCH_WRITE_TOKEN"];
beforeEach(() => {
  for (const k of [...CASHBOOK_KEYS, ...WATCH_KEYS]) delete process.env[k];
  checks.length = 0;
  usage.length = 0;
  decision = "allow";
});

let n = 0;
/** A product root with a stand-in provider command that records each run and what it was given. */
function product() {
  const root = join(tmp, `p${n++}`);
  const log = join(root, "ran.log");
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "keywords.sh"),
    `echo "$KIT_RESEARCH_KIND $KIT_RESEARCH_INPUT" >> ${log}\necho '[{"query":"acme for teams","volume":880}]'\n`,
  );
  const runs = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return { root, runs };
}
const research = {
  competitors: ["Rival https://rival.example/pricing"],
  queries: ["acme for teams", "acme offline"],
  communities: ["forum.example.org"],
  threads: 3,
};
const hook = { run: "sh keywords.sh", vendor: "search-data", usd: 0.05 };
const deps = (root: string, extra: Partial<ResearchDeps> = {}): ResearchDeps => ({
  root,
  product: "acme",
  config: { growth: { site: "https://acme.example", research } },
  offline: false,
  searchRows: async () => [{ kind: "query", key: "acme for teams", clicks: 12, impressions: 320, position: 8.4 }],
  now: Date.UTC(2026, 11, 14),
  ...extra,
});

test("research section: the owner's lists, target queries with their search position, unset providers skipped", async () => {
  const { root, runs } = product();
  const out = await researchBrief(deps(root));
  expect(out.competitors).toEqual(["Rival https://rival.example/pricing"]);
  expect(out.communities).toEqual(["forum.example.org"]);
  expect(out.threads).toBe(3);
  expect(out.queries).toEqual([
    '"acme for teams": pos 8.4 · 320 impr · 12 clicks',
    '"acme offline": not in the Search Console rows',
  ]);
  expect(out.skipped).toEqual([
    expect.stringMatching(/^keywords: no provider configured \(free sources only/),
    expect.stringMatching(/^communities: no provider configured/),
    expect.stringMatching(/^competitors: no provider configured/),
  ]);
  expect(runs()).toEqual([]);
  expect(checks).toEqual([]);
  // nothing configured at all: the section still says what to do instead
  const bare = await researchBrief({ ...deps(root), config: {}, searchRows: undefined });
  expect(String(bare.competitors)).toContain("none set");
  expect(String(bare.queries)).toContain("none set");
  expect(bare.threads).toBe(5);
});

test("research provider: a configured paid provider never runs without the spend guard's credentials", async () => {
  const { root, runs } = product();
  const config = { growth: { research: { ...research, providers: { keywords: hook } } } };
  const out = await researchBrief({ ...deps(root), config });
  expect(String(out.keyword_data)).toMatch(/^skipped: .*spend guard.*CASHBOOK_URL.*rule 9/);
  expect(runs()).toEqual([]);
  // through the registered provider: runner env without CASHBOOK_* and without watch, growth job only
  const provider = PROVIDERS.find((p) => p.id === "research");
  expect(provider?.jobs).toEqual(["growth"]);
  const env = { root, job: "growth", kind: "growth", manifest: { product: { id: "acme" } }, config, offline: false };
  const viaCli = (await provider?.run(env as unknown as ProviderEnv)) as Record<string, unknown>;
  expect(String(viaCli.keyword_data)).toContain("spend guard");
  expect(String((viaCli.queries as string[])[0])).toContain("services.watch is not configured");
  expect(runs()).toEqual([]);
});

test("research provider: guard allow runs it once a day and books its cost; deny or degrade skip it", async () => {
  const { root, runs } = product();
  const config = { growth: { site: "https://acme.example", research: { ...research, providers: { keywords: hook } } } };
  decision = "deny";
  const denied = await researchBrief({ ...deps(root), config, creds });
  expect(String(denied.keyword_data)).toMatch(/^skipped: .*spend guard said deny \(budget\)/);
  expect(runs()).toEqual([]);
  decision = "degrade";
  expect(String((await researchBrief({ ...deps(root), config, creds })).keyword_data)).toContain("said degrade");
  expect(runs()).toEqual([]);
  expect(usage.map((u) => [u.outcome, u.usd])).toEqual([
    ["denied", 0],
    ["denied", 0],
  ]);

  decision = "allow";
  usage.length = 0;
  const out = await researchBrief({ ...deps(root), config, creds });
  expect(out.keyword_data).toEqual({ source: "search-data", data: [{ query: "acme for teams", volume: 880 }] });
  expect(checks.at(-1)).toMatchObject({
    project: "acme",
    env: "prod",
    vendor: "search-data",
    feature: RESEARCH_FEATURE,
    usd: 0.05,
    client: "acme-runner",
    signed: true,
  });
  expect(usage).toEqual([
    expect.objectContaining({
      project: "acme",
      vendor: "search-data",
      feature: RESEARCH_FEATURE,
      usd: 0.05,
      outcome: "ok",
    }),
  ]);
  const [line] = runs();
  expect(line?.startsWith("keywords ")).toBe(true);
  expect(JSON.parse(line?.slice("keywords ".length) ?? "{}")).toMatchObject({
    product: "acme",
    queries: research.queries,
    communities: research.communities,
    threads: 3,
  });
  // the agent re-reads a cut briefing the same day: today's answer, no second paid call
  const checked = checks.length;
  const again = await researchBrief({ ...deps(root), config, creds });
  expect(String((again.keyword_data as { source: string }).source)).toContain("not paid again");
  expect(runs().length).toBe(1);
  expect(checks.length).toBe(checked);
});

test("research provider: a failing command books the estimate; a big answer is cut to one line per item", async () => {
  const { root, runs } = product();
  const failing = { ...hook, run: "sh -c 'exit 3'" };
  const config = { growth: { research: { providers: { communities: failing } } } };
  const out = await researchBrief({ ...deps(root), config, creds });
  expect(String(out.community_data)).toMatch(/^failed: communities provider .*exited with 3/);
  expect(usage.at(-1)).toMatchObject({ outcome: "failed", usd: 0.05 });
  expect(runs()).toEqual([]);
  const big = Array.from({ length: 400 }, (_, i) => ({ url: `https://forum.example.org/t/${i}`, title: "question" }));
  const cut = compact(big) as string[];
  expect(cut.join("").length).toBeLessThan(2_600);
  expect(cut.at(-1)).toMatch(/^\.\.\. \d+ more/);
  expect(compact({ a: 1 })).toEqual({ a: 1 });
});
