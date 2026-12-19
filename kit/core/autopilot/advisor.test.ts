import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advisorCalls, advisorOf, advisorSummary } from "./src/advisor.ts";
import { resolveSettings } from "./src/config.ts";
import { Ledger } from "./src/ledger.ts";
import { buildPrompt } from "./src/prompt.ts";
import { digest } from "./src/report.ts";

// Standard product-decisions.md rule 8: the host's advisor is offered to feature, growth and opted-in jobs only, with
// the product's use of it this week; Monday's digest carries the weekly line; no advisor on the host = no trace.
const DAY = 86400_000;
const MONDAY = Date.parse("2026-12-14T08:00:00Z");

function host(lines: string) {
  const dir = mkdtempSync(join(tmpdir(), "kit-advisor-"));
  const log = join(dir, "advisor.jsonl");
  writeFileSync(join(dir, "host.env"), `KIT_GATE_OFFLOAD=x\n${lines.replaceAll("{log}", log)}\n`);
  return { dir, log, env: { KIT_HOST_ENV: join(dir, "host.env"), KIT_AUTOPILOT_STATE: join(dir, "state") } };
}

const row = (at: number, extra: Record<string, unknown>) =>
  JSON.stringify({ id: String(at), at: new Date(at).toISOString(), helper: "x", ...extra });

test("advisor: host setting, log rows of this product since a date, weekly summary", () => {
  const h = host("KIT_ADVISOR_CMD='acme-advisor --ask'\nKIT_ADVISOR_LOG={log}");
  expect(advisorOf(h.env)).toEqual({ command: "acme-advisor --ask", log: h.log });
  expect(advisorOf({ KIT_HOST_ENV: join(h.dir, "missing") })).toBeNull();
  writeFileSync(
    h.log,
    [
      row(MONDAY - 9 * DAY, { product: "acme", job: "feature", cost_usd: "5", verdict: "kept" }), // too old
      row(MONDAY - 2 * DAY, { product: "acme", job: "feature", cost_usd: "0.75", verdict: "kept" }),
      "not json",
      row(MONDAY - DAY, { product: "acme", job: "growth", cost_usd: 1.25, verdict: "discarded" }),
      row(MONDAY - DAY, { product: "other", job: "growth", cost_usd: 9, verdict: "kept" }),
      row(MONDAY - 3600_000, { product: "acme", job: "launch", cost_usd: "", verdict: null }),
      row(MONDAY - 3600_000, { job: "launch", cost_usd: 1 }), // a person's call: no product
    ].join("\n"),
  );
  const calls = advisorCalls(h.log, "acme", MONDAY - 7 * DAY);
  expect(calls.map((c) => [c.job, c.cost, c.verdict])).toEqual([
    ["feature", 0.75, "kept"],
    ["growth", 1.25, "discarded"],
    ["launch", 0, null],
  ]);
  expect(advisorSummary(calls)).toBe("3 calls, 1 of 2 rated kept (50%), 1 unrated, $2.00");
  expect(advisorSummary(calls.slice(2))).toBe("1 call, none rated, $0.00");
  expect(advisorSummary([])).toBeNull();
  expect(advisorCalls(join(h.dir, "missing.jsonl"), "acme", 0)).toEqual([]);
});

test("advisor prompt line: feature, growth and blog by default, opted-in jobs, never others or without a host advisor", () => {
  const h = host("KIT_ADVISOR_CMD=acme-advisor\nKIT_ADVISOR_LOG={log}");
  writeFileSync(h.log, `${row(Date.now() - DAY, { product: "acme", job: "growth", cost_usd: 2, verdict: "kept" })}\n`);
  const raw = {
    autopilot: {
      product: "acme",
      jobs: [
        { id: "feature", kind: "feature" },
        { id: "growth", kind: "growth" },
        { id: "blog", kind: "blog" },
        { id: "bugfix", kind: "bugfix" },
        { id: "launch", kind: "custom", advisor: true },
        { id: "ops", kind: "custom" },
        { id: "feature-quiet", kind: "feature", advisor: false },
      ],
    },
  };
  const parts = { runId: "R1", briefing: "", deadline: Date.now() + 3600_000 };
  const s = resolveSettings(raw as never, h.dir, h.env);
  const prompt = (id: string) => {
    const job = s.jobs.find((j) => j.id === id);
    if (!job) throw new Error(`no job ${id}`);
    return buildPrompt(s, job, parts);
  };
  for (const id of ["feature", "growth", "blog", "launch"]) {
    expect(prompt(id)).toContain('- second-opinion advisor: `acme-advisor "<facts + one question>"`');
    expect(prompt(id)).toContain("`product-decisions.md` rule 8");
    expect(prompt(id)).toContain("rate the call with the command it prints");
    expect(prompt(id)).toContain("this product, last 7 days: 1 call, 1 of 1 rated kept (100%), $2.00");
  }
  expect(prompt("growth")).toContain(`this job's last call: ${new Date(Date.now() - DAY).toISOString().slice(0, 10)}`);
  expect(prompt("feature")).toContain("this job's last call: none in 7 days");
  // the when-clause rides in the run facts, so product prompt overrides get it too
  expect(prompt("feature")).toContain("ask once per decision for ranking two or more open requests");
  expect(prompt("launch")).toContain("ask once per decision for your draft proposals, positioning");
  // a new or rewritten page gets one critique before it ships (blog.md rule 13)
  expect(prompt("blog")).toContain("ask once per decision for a critique of a new or rewritten page before it ships");
  for (const id of ["bugfix", "ops", "feature-quiet"]) expect(prompt(id)).not.toContain("second-opinion advisor:");
  const none = resolveSettings(raw as never, h.dir, { ...h.env, KIT_HOST_ENV: join(h.dir, "missing") });
  const feature = none.jobs.find((j) => j.id === "feature");
  if (!feature) throw new Error("no feature job");
  expect(buildPrompt(none, feature, parts)).not.toContain("second-opinion advisor:");
});

test("digest: Monday carries the advisor's weekly use, other days and unused weeks do not", async () => {
  const h = host("KIT_ADVISOR_CMD=acme-advisor\nKIT_ADVISOR_LOG={log}");
  writeFileSync(
    h.log,
    [
      row(MONDAY - 3 * DAY, { product: "acme", job: "feature", cost_usd: 1.5, verdict: "kept" }),
      row(MONDAY - DAY, { product: "acme", job: "growth", cost_usd: 0.5, verdict: "discarded" }),
    ].join("\n"),
  );
  const raw = { autopilot: { product: "acme", jobs: [{ id: "feature", kind: "feature" }] } };
  const s = resolveSettings(raw as never, h.dir, h.env);
  const ledger = Ledger.open(s.stateDir);
  const tuesday = await digest(ledger, s, { now: MONDAY + DAY, env: {} });
  expect(tuesday.sent).toBe(false); // a quiet Tuesday: the advisor line waits for Monday
  const monday = await digest(ledger, s, { now: MONDAY, env: {} });
  expect(monday.sent).toBe(true);
  expect(monday.text).toStartWith("[acme] daily · ok:");
  expect(monday.text).toContain("\nadvisor, last 7 days: 2 calls, 1 of 2 rated kept (50%), $2.00\n");
  const unused = await digest(ledger, s, { now: MONDAY + 14 * DAY, env: {} });
  expect(unused.sent).toBe(false); // no call in that week: nothing to say
});
