import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import outputSchema from "./schemas/cli-output.schema.json" with { type: "json" };
import { writeJson } from "./src/fsx.ts";
import { type Schema, validate } from "./src/validate.ts";

const main = join(import.meta.dir, "src", "main.ts");

function kit(...args: string[]) {
  const run = Bun.spawnSync(["bun", main, ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, out: run.stdout.toString() };
}

test("cli contract: --json prints one object { status, reason, data, next } and the exit code matches", () => {
  const schema = kit("schema", "--json");
  expect(schema.code).toBe(0);
  expect(validate(JSON.parse(schema.out), outputSchema as Schema)).toEqual([]);
  expect(JSON.parse(schema.out).status).toBe("ok");

  const unknown = kit("no-such-command", "--json");
  expect(unknown.code).toBe(1);
  expect(validate(JSON.parse(unknown.out), outputSchema as Schema)).toEqual([]);
  expect(JSON.parse(unknown.out).status).toBe("error");
});

test("--help and -h print usage from the catalogue and exit 0, for the CLI and for one command", () => {
  const all = kit("--help");
  expect(all.code).toBe(0);
  expect(all.out).toContain("usage: kit <command>");
  expect(all.out).toContain("adopt");
  const adopt = kit("adopt", "-h");
  expect(adopt.code).toBe(0);
  expect(adopt.out).toContain("usage: kit adopt");
  expect(adopt.out).toContain("--map <value>");
  const json = kit("doctor", "--help", "--json");
  expect(json.code).toBe(0);
  expect(validate(JSON.parse(json.out), outputSchema as Schema)).toEqual([]);
  expect(JSON.parse(json.out).data.command.name).toBe("doctor");
});

test("writeJson keeps the product's Biome layout: short arrays inline, indent and width from biome.json", () => {
  const repo = mkdtempSync(join(tmpdir(), "kit-json-"));
  try {
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, "base"));
    const managed = join(import.meta.dir, "..", "..", "templates", "product", ".kit", "managed.json");
    const text = readFileSync(managed, "utf8");
    // Spaces and width 120 come from an extended base config, as in a kit product.
    writeFileSync(
      join(repo, "base", "biome.base.json"),
      '{ "formatter": { "indentStyle": "space", "lineWidth": 120 } }',
    );
    writeFileSync(join(repo, "biome.jsonc"), '{\n  // product config\n  "extends": ["./base/biome.base.json"],\n}\n');
    writeJson(join(repo, ".kit", "managed.json"), JSON.parse(text));
    expect(readFileSync(join(repo, ".kit", "managed.json"), "utf8")).toBe(text);
    // Biome's defaults (tabs, width 80) when the config sets nothing.
    writeFileSync(join(repo, "biome.jsonc"), "{}");
    writeJson(join(repo, "x.json"), { blocks: ["AGENTS.md", ".rgignore"], long: ["a".repeat(40), "b".repeat(40)] });
    expect(readFileSync(join(repo, "x.json"), "utf8")).toBe(
      `{\n\t"blocks": ["AGENTS.md", ".rgignore"],\n\t"long": [\n\t\t"${"a".repeat(40)}",\n\t\t"${"b".repeat(40)}"\n\t]\n}\n`,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
