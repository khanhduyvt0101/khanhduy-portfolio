import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding } from "./src/commands/doctor.ts";
import { newCounts, score } from "./src/commands/doctor-score.ts";
import { checkEngineering, checkSecurity } from "./src/commands/doctor-standards.ts";
import type { Manifest } from "./src/manifest.ts";

const manifest = (platforms: Record<string, Record<string, string>>) =>
  ({
    product: { id: "acme" },
    platforms: Object.fromEntries(Object.entries(platforms).map(([k, paths]) => [k, { version: "0", paths }])),
  }) as unknown as Manifest;

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "kit-doctor-std-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test("security: tier floor, data map, cooldown, trusted list, compose hardening", () => {
  const files = {
    "package.json": "{}",
    "docs/data.md": "| Store | Class |\n|---|---|\n| tokens | sensitive |\n",
    "packages/api/compose.yaml": "services:\n  api:\n    image: widget:latest\n    privileged: true\n",
  };
  const root = repo(files);
  try {
    const found: Finding[] = [];
    checkSecurity(
      root,
      manifest({ web: { server: "packages/api" } }),
      { security: { tier: 1 } },
      Object.keys(files),
      found,
    );
    expect(found.map((f) => f.id).sort()).toEqual([
      "bunfig-cooldown-missing",
      "compose-unhardened",
      "security-tier-too-low",
      "trusted-deps-implicit",
    ]);
    expect(found.find((f) => f.id === "compose-unhardened")?.message).toContain("image without @sha256 digest");
    writeFileSync(join(root, "bunfig.toml"), "[install]\nminimumReleaseAge = 259200\n");
    writeFileSync(join(root, "package.json"), '{"trustedDependencies": []}');
    const again: Finding[] = [];
    checkSecurity(
      root,
      manifest({ web: { server: "packages/api" } }),
      { security: { tier: 2 } },
      ["package.json"],
      again,
    );
    expect(again).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("engineering: essential flows, smoke, compat, catalog drift, local Biome rules", () => {
  const files = {
    "package.json": '{"devDependencies": {"typescript": "7.0.2"}}',
    "packages/api/package.json": '{"devDependencies": {"typescript": "^6.0.0"}}',
    "packages/api/AGENTS.md": "Essential flows: sign in and add a note\n",
    "packages/app/AGENTS.md": "no flows here\n",
    "biome.json": '{ "extends": ["./kit/core/config/biome.base.json"], "linter": { "enabled": false } }',
  };
  const root = repo(files);
  try {
    const found: Finding[] = [];
    const m = manifest({ web: { server: "packages/api" }, ios: { app: "packages/app" } });
    checkEngineering(root, m, Object.keys(files), ["web:server:test"], found);
    expect(found.map((f) => f.id).sort()).toEqual([
      "biome-local-rules",
      "catalog-drift",
      "compat-missing",
      "essential-flows-missing",
      "smoke-missing",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("engineering: recorded cases in compat/clients/<client>@<version>/ count as compat cases", () => {
  const files = { "compat/clients/app-ios@1.2.0/config.json": "{}", "compat/compat.json": "{}" };
  const root = repo(files);
  try {
    const found: Finding[] = [];
    checkEngineering(root, manifest({ ios: { app: "packages/app" } }), Object.keys(files), [], found);
    expect(found.map((f) => f.id)).not.toContain("compat-missing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("engineering: the kit's own root and nested Biome configs pass; the closed docs/ list", () => {
  const kit = join(import.meta.dir, "..", "..");
  const read = (p: string) => readFileSync(join(kit, p), "utf8");
  const files = {
    "biome.json": read("host/templates/product/biome.json"),
    "packages/server/biome.json": read("packs/web/template/server/biome.json"),
    "docs/lessons.md": "x",
    "docs/incidents/2026-01-01-outage.md": "x",
    "docs/seo/keywords.json": "{}",
    "docs/runbook-deploy.md": "x",
    "docs/old/notes.md": "x",
  };
  const root = repo(files);
  try {
    const found: Finding[] = [];
    checkEngineering(root, manifest({ web: { server: "packages/server" } }), Object.keys(files), null, found);
    expect(found.filter((f) => f.id === "biome-local-rules")).toEqual([]);
    const docs = found.find((f) => f.id === "docs-extra");
    expect(docs?.message).toContain("2 file(s)");
    expect(docs?.message).toContain("docs/runbook-deploy.md, docs/old/notes.md");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("score: x/8 pillars, new vs legacy against the baseline", () => {
  const f = (id: string): Finding => ({ id, severity: "warn", message: "" });
  const findings = [
    f("file-too-long"),
    f("file-too-long"),
    f("data-map-missing"),
    { ...f("kit"), severity: "info" as const },
  ];
  const line = score("acme", "abc", findings, { "file-too-long": 1 });
  expect(line.summary).toBe("6/8 pillars pass");
  expect(line.pillars.quality).toEqual({ pass: false, new: { "file-too-long": 1 }, legacy: { "file-too-long": 1 } });
  expect(newCounts(findings, null)).toEqual({ "file-too-long": 2, "data-map-missing": 1 });
});
