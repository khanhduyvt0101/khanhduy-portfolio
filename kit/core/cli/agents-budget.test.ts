import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AGENTS_MAX_BYTES, agentsBudget, agentsOverBudget, KIT_BLOCKS_MAX_BYTES } from "./src/agents-budget.ts";

const kitRoot = resolve(import.meta.dir, "..", "..");
const tmp = mkdtempSync(join(tmpdir(), "kit-agents-budget-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// Room the platform's company block (agents/AGENTS.block.md + markers) may take next to the rules block.
const COMPANY_ROOM = 320;

test("the kit rules block leaves every product its prose budget (a kit change cannot push products over 4096 B)", () => {
  for (const template of ["host/templates/product/AGENTS.md", "host/templates/platform/AGENTS.md"]) {
    const text = readFileSync(join(kitRoot, template), "utf8");
    const rules = /^[^\n]*kit:begin rules[\s\S]*?kit:end rules[^\n]*\n?/m.exec(text)?.[0] ?? "";
    expect(rules.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(rules) + COMPANY_ROOM).toBeLessThanOrEqual(KIT_BLOCKS_MAX_BYTES);
  }
});

test("agentsBudget splits kit blocks from product prose", () => {
  const kit = "<!-- kit:begin rules -->\nrule\n<!-- kit:end rules -->\n";
  const company = "<!-- kit:begin company -->\nco\n<!-- kit:end company -->\n";
  const text = `# P\n\nprose\n\n${kit}\n${company}`;
  const b = agentsBudget(text);
  expect(b.bytes).toBe(Buffer.byteLength(text));
  expect(b.kitBytes).toBe(Buffer.byteLength(kit) + Buffer.byteLength(company));
  expect(b.productBytes).toBe(Buffer.byteLength("# P\n\nprose\n\n\n"));
});

test("agentsOverBudget: product prose over the cap names the product budget; kit blocks over theirs blame the kit", () => {
  const dir = mkdtempSync(join(tmp, "p-"));
  expect(agentsOverBudget(dir)).toBeNull(); // no AGENTS.md: doctor reports it, not the gate
  const kit = `<!-- kit:begin rules -->\n${"r".repeat(1000)}\n<!-- kit:end rules -->\n`;
  writeFileSync(join(dir, "AGENTS.md"), `# P\n${"p".repeat(AGENTS_MAX_BYTES - 1100)}\n${kit}`);
  expect(agentsOverBudget(dir)).toBeNull();
  writeFileSync(join(dir, "AGENTS.md"), `# P\n${"p".repeat(AGENTS_MAX_BYTES)}\n${kit}`);
  expect(agentsOverBudget(dir)).toMatch(/product prose \d+ B, budget \d+ B/);
  writeFileSync(
    join(dir, "AGENTS.md"),
    `<!-- kit:begin rules -->\n${"r".repeat(KIT_BLOCKS_MAX_BYTES)}\n<!-- kit:end rules -->\n`,
  );
  expect(agentsOverBudget(dir)).toMatch(/kit blocks are \d+ B .*fix it in the kit/);
});

test("kit gate refuses an AGENTS.md over the cap before running any step", () => {
  const dir = mkdtempSync(join(tmp, "gate-"));
  mkdirSync(join(dir, ".kit"), { recursive: true });
  writeFileSync(
    join(dir, ".kit/manifest.json"),
    JSON.stringify({
      schema: 1,
      kind: "product",
      kit: { version: "0.1.0", upstream: kitRoot, tagPrefix: "acme-kit@", commit: "test" },
      product: { id: "acme", name: "Acme" },
      modules: {},
      platforms: {},
      changes: { applied: [], skipped: {} },
    }),
  );
  writeFileSync(join(dir, "AGENTS.md"), `# Acme\n${"x".repeat(AGENTS_MAX_BYTES)}\n`);
  const run = Bun.spawnSync(["bun", join(kitRoot, "host/cli/src/main.ts"), "gate", "fast", "--dir", dir, "--json"], {
    env: { ...process.env, KIT_GATE_OFFLOAD: "", KIT_GATE_OFFLOAD_CHECK: "" },
  });
  const out = run.stdout.toString() + run.stderr.toString();
  expect(run.exitCode).toBe(5);
  expect(out).toContain("AGENTS.md is");
  expect(out).toContain("product prose");
});
