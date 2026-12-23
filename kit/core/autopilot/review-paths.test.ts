import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { driverLimits, parseUsage } from "./src/agent.ts";
import { askOf } from "./src/asks.ts";
import { addUsage, blankRun, finishRun } from "./src/completion.ts";
import { resolveJob, resolveSettings } from "./src/config.ts";
import { Ledger } from "./src/ledger.ts";
import { mergeDecision } from "./src/pipeline.ts";
import { pricingHold, reviewVerdict } from "./src/review-paths.ts";
import type { Exec } from "./src/types.ts";
import { protectedHits } from "./src/untrusted.ts";

const settings = (required?: boolean) =>
  resolveSettings({ autopilot: { product: "acme", review: { required } } }, ".", { KIT_HOST_ENV: "" });
const job = resolveJob("feature");
const url = "https://example.com/acme/widget/pulls/1";

test("review defaults, host override and daily budget", () => {
  const s = settings();
  expect(s.dailyBudgetUsd).toBe(5);
  expect(s.review.required).toBeFalse();
  const files = ["billing/a.ts", "src/Auth/login.ts", "db/migrations/a.sql", "host/gates/a.ts", ".env.local"];
  expect(protectedHits([...files, "src/widget.ts"], s.review.paths)).toEqual(files);
  const env = { KIT_REVIEW_REQUIRED: "true" };
  expect(resolveSettings({ autopilot: { product: "acme" } }, ".", env).review.required).toBeTrue();
  const override = resolveSettings(
    { autopilot: { product: "acme", dailyBudgetUsd: 0, review: { required: false, paths: [], pricing: [] } } },
    ".",
    env,
  );
  expect(override.review).toEqual({ required: false, paths: [], pricing: [] });
  expect(override.dailyBudgetUsd).toBe(0);
});

test("missing reviewer holds only when required and lists at most three paths", () => {
  const hits = ["a", "b", "c", "d"];
  expect(reviewVerdict(hits, true, null)).toMatchObject({
    allow: false,
    reason: "review.paths: no reviewer configured and review.required",
  });
  expect(reviewVerdict(hits, false, null)).toEqual({ allow: true, note: "risky diff unreviewed: a, b, c" });
});

function commands(file: string, exit = 0): Exec {
  return async (cmd) => {
    if (cmd[1] === "rev-parse") return { code: 0, stdout: "a".repeat(40) + "\n", stderr: "" };
    if (cmd[0] === "git") return { code: 0, stdout: cmd.includes("--name-only") ? file + "\0" : "patch", stderr: "" };
    return { code: exit, stdout: "", stderr: "" };
  };
}

test("operator review prefers the configured command, then the box, then the missing reviewer policy", async () => {
  const s = settings();
  const decide = (exit: number) =>
    mergeDecision(
      s,
      commands("auth/a.ts", exit),
      ".",
      job,
      "run",
      "operator",
      "operator",
      [],
      "HEAD",
      async (diff) => ({ code: diff === "patch" ? 3 : 1, note: "" }),
    );
  s.security.secondCheck = "review {diff_file}";
  expect(await decide(0)).toEqual({ allow: true });
  for (const exit of [3, 1])
    expect(await decide(exit)).toMatchObject({ allow: false, reason: "review.paths: second check held (auth/a.ts)" });
  s.security.secondCheck = null;
  expect(await decide(0)).toMatchObject({ allow: false });
  const absent = () =>
    mergeDecision(s, commands("auth/a.ts"), ".", job, "run", "operator", "operator", [], "HEAD", async () => ({
      code: null,
      note: "no host",
    }));
  expect(await absent()).toEqual({ allow: true, note: "risky diff unreviewed: auth/a.ts" });
  s.review.required = true;
  expect(await absent()).toMatchObject({ allow: false });
});

test("pricing requires the owner across profiles even without review paths", async () => {
  const s = settings();
  s.review.paths = [];
  for (const file of [
    "plans.ts",
    "src/price.ts",
    "catalog.json",
    "infra/stripe/a.ts",
    "src/pricing/index.ts",
    "app/plans/pro.ts",
    "server/catalog/items.json",
  ])
    expect(pricingHold([file], s.review.pricing, url)?.allow).toBeFalse();
  for (const profile of ["operator", "contained", "reader"] as const) {
    const result = await mergeDecision(
      s,
      commands("src/pricing.ts"),
      ".",
      job,
      "run",
      "operator",
      profile,
      [],
      "HEAD",
      undefined,
      url,
    );
    expect(result).toMatchObject({
      allow: false,
      action: `needs: owner(money) price or plan change in src/pricing.ts: review and merge ${url}`,
    });
    expect(askOf({ outcome: "pr_open", action: result.action ?? "" })).toBe("owner");
  }
});

test("a test file never holds for the owner: tests ship no price", () => {
  const s = settings();
  for (const file of [
    "packages/server/test/catalog-pages.test.ts",
    "src/pricing.test.ts",
    "app/plans/pro.spec.tsx",
    "billing/price_test.go",
    "tests/test_prices.py",
  ])
    expect(pricingHold([file], s.review.pricing, url)).toBeNull();
  // the same change with a shipped pricing file still waits, and names only that file
  expect(pricingHold(["src/pricing.test.ts", "src/pricing.ts"], s.review.pricing, url)).toMatchObject({
    allow: false,
    action: `needs: owner(money) price or plan change in src/pricing.ts: review and merge ${url}`,
  });
  // a folder named test is no test file (a file-based router serves it)
  expect(pricingHold(["pages/test/pricing.ts"], s.review.pricing, url)?.allow).toBeFalse();
});

test("driver declarations and numeric cost aliases distinguish reported zero from missing cost", () => {
  expect(driverLimits("agent")).toEqual({ time: true, turns: false, usd: false });
  expect(driverLimits("agent {max_turns} {max_budget_usd}")).toEqual({ time: true, turns: true, usd: true });
  expect(parseUsage('{"turns":2}')).toMatchObject({ cost_known: false, cost_usd: 0 });
  expect(parseUsage('{"cost_usd":"0"}')?.cost_known).toBeFalse();
  expect(parseUsage('{"usage":{"estimated_cost_usd":0}}')).toMatchObject({ cost_known: true, cost_usd: 0 });
  expect(parseUsage('{"total_cost_usd":2}')).toMatchObject({ cost_known: true, cost_usd: 2 });
});

test("event and report distinguish absent, unknown and explicitly zero session costs", () => {
  const s = settings();
  s.agent.command = "agent {max_turns}";
  s.environment = "production";
  s.watch.url = "https://example.com";
  s.watch.eventsOff = "";
  s.stateDir = mkdtempSync(join(tmpdir(), "run-cost-"));
  const ledger = new Ledger(":memory:");
  try {
    for (const id of ["none", "unknown", "zero"]) {
      const r = blankRun(s, job, id, Date.now());
      r.status = "ok";
      r.outcome = "no_change";
      if (id === "zero") addUsage(r, parseUsage('{"cost_usd":0}'));
      if (id !== "none") addUsage(r, parseUsage('{"turns":1}'));
      finishRun(ledger, s, r);
      const event = ledger.pending().find((row) => row.id === id + ":autopilot.run");
      const props = JSON.parse(event?.payload ?? "{}").items[0].props;
      expect(props.limits).toBe("time,turns");
      expect(props).toMatchObject(id === "zero" ? { cost_usd: 0 } : { cost_usd: 0, cost: "unknown" });
      if (id === "zero") expect(props.cost).toBeUndefined();
      expect(ledger.getRun(id)?.cost_usd).toBe(0);
      expect(readFileSync(join(s.stateDir, "runs", s.product, id + ".md"), "utf8")).toContain(
        id === "zero" ? "$0.00" : "$? (cost unknown)",
      );
    }
  } finally {
    ledger.db.close();
    rmSync(s.stateDir, { recursive: true, force: true });
  }
});
