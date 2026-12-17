import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatJson, writeJson } from "./src/fsx.ts";

const main = join(import.meta.dir, "src", "main.ts");
const template = join(import.meta.dir, "..", "..", "templates", "product", ".kit", "managed.json");

function kit(cwd: string, ...args: string[]) {
  const env = { ...process.env };
  delete env.KIT_UPDATE_REEXEC;
  const run = Bun.spawnSync(["bun", main, ...args, "--json"], { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, out: JSON.parse(run.stdout.toString()) };
}

/** A product whose kit state an older CLI wrote with `JSON.stringify(v, null, 2)` (every array expanded). */
function oldLayoutProduct(dir: string, version: string): Record<string, string> {
  mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(dir, ".kit"), { recursive: true });
  const manifest = {
    schema: 1,
    kit: { version, upstream: "https://example.invalid/kit.git", tagPrefix: "kit@", commit: "0".repeat(40) },
    product: { id: "demo", name: "Demo" },
    modules: {},
    platforms: {},
    changes: { applied: ["0.1.0-001", "0.1.0-002"], skipped: {} },
  };
  const files = {
    ".kit/manifest.json": `${JSON.stringify(manifest, null, 2)}\n`,
    ".kit/managed.json": `${JSON.stringify(JSON.parse(readFileSync(template, "utf8")), null, 2)}\n`,
  };
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  return files;
}

test("update on an up-to-date product rewrites kit JSON an older CLI wrote in the expanded layout", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-update-state-"));
  try {
    const old = oldLayoutProduct(dir, "0.0.1");
    // --plan writes nothing.
    expect(kit(dir, "update", "--plan", "--offline").out.data.upToDate).toBe(true);
    for (const [file, text] of Object.entries(old)) expect(readFileSync(join(dir, file), "utf8")).toBe(text);

    const applied = kit(dir, "update", "--apply-pristine", "--offline");
    expect(applied.code).toBe(0);
    expect(applied.out.data).toMatchObject({ upToDate: true, normalized: [".kit/manifest.json", ".kit/managed.json"] });
    for (const [file, text] of Object.entries(old)) {
      const now = readFileSync(join(dir, file), "utf8");
      expect(now).toBe(formatJson(JSON.parse(text)));
      expect(now).not.toBe(text);
    }
    // The template's managed list is already in Biome layout: the rewrite reproduces it byte for byte.
    expect(readFileSync(join(dir, ".kit/managed.json"), "utf8")).toBe(readFileSync(template, "utf8"));
    expect(kit(dir, "update", "--apply-pristine", "--offline").out.data.normalized).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("update --apply-pristine hands the run to the target kit's CLI when it differs from the running one", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-update-reexec-"));
  try {
    const product = join(dir, "product");
    oldLayoutProduct(product, "0.0.1");
    // The upstream kit's CLI records how it was called and answers like the real one.
    const upstream = join(dir, "upstream");
    mkdirSync(join(upstream, "core", "cli", "src"), { recursive: true });
    writeFileSync(join(upstream, "kit.json"), JSON.stringify({ name: "kit", version: "9.9.9" }));
    writeFileSync(
      join(upstream, "core", "cli", "src", "main.ts"),
      [
        'import { writeFileSync } from "node:fs";',
        'const dir = process.argv[process.argv.indexOf("--dir") + 1] ?? ".";',
        'writeFileSync(dir + "/reexec.json", JSON.stringify({ argv: process.argv.slice(2), guard: process.env.KIT_UPDATE_REEXEC, version: process.env.KIT_UPDATE_REEXEC_VERSION, cwd: process.cwd() }));',
        'console.log(JSON.stringify({ status: "ok", reason: "new cli", data: { newCli: true }, next: [] }));',
        "process.exit(0);",
        "",
      ].join("\n"),
    );

    // --plan stays with the running CLI (nothing is written, so the old code is harmless).
    expect(kit(product, "update", "--plan", "--kit", upstream).out.data.newCli).toBeUndefined();

    const applied = kit(product, "update", "--apply-pristine", "--kit", upstream);
    expect(applied.code).toBe(0);
    expect(applied.out.data).toEqual({ newCli: true });
    const record = JSON.parse(readFileSync(join(product, "reexec.json"), "utf8"));
    expect(record.guard).toBe("1");
    // the version the parent resolved (a patch tag may name more than the checkout's kit.json)
    expect(record.version).toBe("9.9.9");
    expect(record.argv).toEqual(expect.arrayContaining(["update", "--apply-pristine", "--json", "--kit", upstream]));
    // Same product, whatever symlinks the temp path goes through.
    expect(realpathSync(record.argv[record.argv.indexOf("--dir") + 1])).toBe(realpathSync(product));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeJson expands every package.json array the way Biome formats package.json", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kit-pkg-json-")));
  try {
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, "biome.json"), JSON.stringify({ formatter: { indentStyle: "space", lineWidth: 100 } }));
    const value = { name: "demo", packageManager: "bun@1.4.4", workspaces: ["packages/a", "kit/core/*"], files: [] };
    writeJson(join(dir, "package.json"), value);
    expect(readFileSync(join(dir, "package.json"), "utf8")).toContain(
      '"workspaces": [\n    "packages/a",\n    "kit/core/*"\n  ],',
    );
    expect(readFileSync(join(dir, "package.json"), "utf8")).toContain('"files": []');
    writeJson(join(dir, "other.json"), value);
    expect(readFileSync(join(dir, "other.json"), "utf8")).toContain('"workspaces": ["packages/a", "kit/core/*"]');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
