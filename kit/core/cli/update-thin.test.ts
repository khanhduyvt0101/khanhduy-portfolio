// Thin vendoring (`kit.vendor: "sdk"`): linked modules (lanes.ts LINKED_MODULES) are not copied; pristine copies go.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { thinTarget } from "./src/commands/update.ts";
import { hashFile } from "./src/fsx.ts";
import { loadKit } from "./src/kitsource.ts";
import type { Manifest } from "./src/manifest.ts";
import { buildPlan } from "./src/plan.ts";
import {
  goneRefs,
  importsOf,
  kitAliases,
  namesLinked,
  OLD_PREPARE,
  stubText,
  THIN_PREPARE,
  thinBlockers,
  thinPrepare,
} from "./src/thin.ts";
import { tokensFor } from "./src/tokens.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-thin-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("vendor sdk: linked modules plan removal of pristine copies, customized ones go to the agent, SDKs stay", () => {
  const kitDir = join(tmp, "kit");
  for (const d of ["core/cli", "core/watch"]) mkdirSync(join(kitDir, d), { recursive: true });
  writeFileSync(join(kitDir, "kit.json"), JSON.stringify({ schema: 1, name: "kit", version: "1.0.0" }));
  writeFileSync(join(kitDir, "core/cli/a.ts"), "a\n");
  writeFileSync(join(kitDir, "core/cli/b.ts"), "b\n");
  writeFileSync(join(kitDir, "core/watch/w.ts"), "w\n");
  const product = join(tmp, "product");
  mkdirSync(join(product, "kit/core/cli"), { recursive: true });
  mkdirSync(join(product, "kit/core/watch"), { recursive: true });
  writeFileSync(join(product, "kit/core/cli/a.ts"), "a\n");
  writeFileSync(join(product, "kit/core/cli/b.ts"), "mine\n");
  writeFileSync(join(product, "kit/core/watch/w.ts"), "w\n");
  const h = (s: string) => hashFile(join(kitDir, s)) ?? "";
  const manifest = (vendor?: "sdk") =>
    ({
      schema: 1,
      kind: "product",
      kit: {
        version: "1.0.0",
        upstream: kitDir,
        tagPrefix: "kit@",
        commit: "0".repeat(40),
        ...(vendor ? { vendor } : {}),
      },
      product: { id: "demo", name: "Demo" },
      modules: {
        cli: {
          version: "1.0.0",
          files: { "kit/core/cli/a.ts": h("core/cli/a.ts"), "kit/core/cli/b.ts": h("core/cli/b.ts") },
        },
        watch: { version: "1.0.0", files: { "kit/core/watch/w.ts": h("core/watch/w.ts") } },
      },
      platforms: {},
      changes: { applied: [], skipped: {} },
    }) as unknown as Manifest;
  const act = (m: Manifest) =>
    Object.fromEntries(buildPlan(product, m, loadKit(kitDir)).files.map((f) => [f.path, f.action]));
  expect(act(manifest())).toEqual({
    "kit/core/cli/a.ts": "none",
    "kit/core/cli/b.ts": "none",
    "kit/core/watch/w.ts": "none",
  });
  expect(act(manifest("sdk"))).toEqual({
    "kit/core/cli/a.ts": "remove",
    "kit/core/cli/b.ts": "agent",
    "kit/core/watch/w.ts": "none",
  });
});

test("vendor sdk: the AGENTS.md rules block points at the pinned revision's docs", () => {
  expect(tokensFor({ id: "demo", name: "Demo" }).__KIT_DOCS__).toBe("kit/core/docs");
  expect(tokensFor({ id: "demo", name: "Demo" }, "sdk").__KIT_DOCS__).toBe("$KIT_HOME/docs");
});

test("vendor sdk: refuses direct runs of runner/CLI/gates files, migrates the stock prepare only", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-thin-"));
  spawnSync("git", ["init", "-q", dir]);
  try {
    const pkg = (scripts: Record<string, string>) =>
      writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "x", scripts }, null, 2)}\n`);
    pkg({ kit: "bun kit/core/cli/src/main.ts", prepare: OLD_PREPARE, dev: "vite" });
    expect(thinBlockers(dir)).toEqual([]);
    // compact JSON too: parsed, not string-replaced
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", scripts: { prepare: OLD_PREPARE } }));
    expect(thinPrepare(dir, true)).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts.prepare).toBe(THIN_PREPARE);
    pkg({
      prepare: "bun kit/core/cli/scripts/hooks-install.ts && husky",
      seo: 'bun "./kit/core/autopilot/scripts/x.ts"',
      viaRun: "bun run kit/core/cli/src/main.ts",
      other: OLD_PREPARE,
      kit: "bun kit/core/cli/src/main.ts",
    });
    expect(thinPrepare(dir, true)).toBe(false);
    mkdirSync(join(dir, "scripts"));
    writeFileSync(
      join(dir, "scripts/r.sh"),
      "set -e\n# bun kit/core/cli/x.ts\nbun kit/core/autopilot/src/run.ts\nbun kit/core/gates/src/run.ts\nbun kit/core/watch/js/cli.ts\ncase $1 in\n  *) bun kit/core/cli/src/main.ts ;;\nesac\n",
    );
    writeFileSync(join(dir, "scripts/ok.sh"), "bun kit/core/config/bin/kit.ts kit/core/cli/src/main.ts gate fast\n");
    // kit.config.ts: the runner maps its commands; not a blocker
    writeFileSync(
      join(dir, "kit.config.ts"),
      'export default { command: "bun kit/core/autopilot/agent-hosts/x/driver.ts" };\n',
    );
    expect(thinBlockers(dir)).toEqual([
      "package.json scripts.prepare",
      "package.json scripts.seo",
      "package.json scripts.viaRun",
      "package.json scripts.other",
      // kit.config.ts names a driver that is no entry stub of this (empty) entry set
      "kit.config.ts (names kit/core/autopilot/agent-hosts/x/driver.ts)",
      "scripts/r.sh:3",
      "scripts/r.sh:7",
    ]);
    // a managed script the product skips is the product's own: checked
    mkdirSync(join(dir, ".kit"));
    writeFileSync(join(dir, ".kit/managed.json"), JSON.stringify({ skip: ["package.json:scripts.kit"] }));
    expect(thinBlockers(dir)).toContain("package.json scripts.kit");
    // a product source importing a runner/CLI file (a stub exports nothing): reported with its line
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/a.ts"), 'import { hookNames } from\n  "../kit/core/cli/scripts/hooks-install.ts";\n');
    // a vendored Kit module that stays but imports the runner (a service): it cannot go thin
    mkdirSync(join(dir, "kit/services/hub/server/src"), { recursive: true });
    writeFileSync(
      join(dir, "kit/services/hub/server/src/d.ts"),
      'import { deliver } from "../../../../core/autopilot/src/report.ts";\n',
    );
    spawnSync("git", ["-C", dir, "add", "kit"]);
    writeFileSync(
      join(dir, "src/b.ts"),
      '// import x from "../kit/core/cli/a.ts"\nimport { y } from "../kit/core/watch/js/x.ts";\n',
    );
    spawnSync("git", ["-C", dir, "add", "src"]);
    const b = thinBlockers(dir);
    expect(b).toContain("src/a.ts (names kit/core/cli/scripts/hooks-install.ts)");
    expect(b).toContain("kit/services/hub/server/src/d.ts (import ../../../../core/autopilot/src/report.ts)");
    // b.ts imports kit/core/cli/a.ts only in a comment: a commented-out import still refuses (the safe side)
    expect(thinBlockers(dir).filter((b) => b.startsWith("src/b.ts"))).toEqual([
      "src/b.ts (import ../kit/core/cli/a.ts)",
    ]);
    // a tsconfig alias into kit/core (JSONC, any order): refused
    writeFileSync(
      join(dir, "tsconfig.json"),
      '{ // x\n "compilerOptions": { "paths": { "@x/*": ["./src/*"], "@kit/*": ["./kit/core/*"], } } }',
    );
    spawnSync("git", ["-C", dir, "add", "tsconfig.json"]);
    expect(kitAliases(dir)).toEqual(["tsconfig.json"]);
    // a baseUrl into kit/ with a split path, and a package imports map
    writeFileSync(
      join(dir, "tsconfig.json"),
      '{"compilerOptions": {"baseUrl": "./kit", "paths": {"@kit/*": ["core/*"]}}}',
    );
    writeFileSync(join(dir, "package.json"), '{"imports": {"#k/*": "./kit/core/*"}}');
    spawnSync("git", ["-C", dir, "add", "tsconfig.json", "package.json"]);
    expect(kitAliases(dir).sort()).toEqual(["package.json", "tsconfig.json"]);
    // an alias to the parent of kit/core (`@k/core/cli/src/fsx` resolves through it)
    writeFileSync(join(dir, "tsconfig.json"), '{"compilerOptions": {"paths": {"@k/*": ["./kit/*"]}}}');
    expect(kitAliases(dir)).toContain("tsconfig.json");
    // an alias declared in a local base the root config extends
    writeFileSync(join(dir, "tsconfig.json"), '{"extends": "./base.json"}');
    writeFileSync(join(dir, "base.json"), '{"compilerOptions": {"paths": {"@tools/*": ["./kit/core/cli/src/*"]}}}');
    spawnSync("git", ["-C", dir, "add", "base.json"]);
    expect(kitAliases(dir)).toContain("base.json");
    rmSync(join(dir, "base.json"));
    spawnSync("git", ["-C", dir, "add", "-A"]);
    // a nested package's script copying a removed file; a launcher file name passed to another tool
    mkdirSync(join(dir, "apps/web"), { recursive: true });
    writeFileSync(
      join(dir, "apps/web/package.json"),
      JSON.stringify({ scripts: { build: "cp ../../kit/core/cli/schemas/manifest.schema.json ." } }, null, 1),
    );
    writeFileSync(
      join(dir, "scripts/pack.sh"),
      "tar -cf b.tar kit/core/config/bin/kit.ts kit/core/cli/schemas/manifest.schema.json\nbun kit/core/config/bin/kit.ts kit/core/cli/src/release/x.ts plan\n",
    );
    spawnSync("git", ["-C", dir, "add", "-A"]);
    const nested = thinBlockers(dir);
    expect(nested).toContain("apps/web/package.json scripts.build");
    expect(nested).toContain("scripts/pack.sh:1");
    expect(nested).not.toContain("scripts/pack.sh:2");
    // the Kit's own manifest is never scanned; a package export into a linked module is refused
    mkdirSync(join(dir, ".kit"), { recursive: true });
    writeFileSync(
      join(dir, ".kit/manifest.json"),
      JSON.stringify({ files: { "kit/core/cli/src/fsx.ts": "abc" }, platforms: { web: { paths: ["kit/"] } } }, null, 1),
    );
    writeFileSync(
      join(dir, "apps/web/package.json"),
      JSON.stringify({ name: "demo", exports: { "./files": "./kit/core/cli/src/fsx.ts" } }),
    );
    spawnSync("git", ["-C", dir, "add", "-A"]);
    const exp = thinBlockers(dir);
    expect(exp.filter((b) => b.startsWith(".kit/"))).toEqual([]);
    expect(exp).toContain("apps/web/package.json (package exports names kit/core/cli/src/fsx.ts)");
    writeFileSync(
      join(dir, "apps/web/package.json"),
      JSON.stringify({ name: "demo", exports: { "./tools/*": "./kit/core/*" } }),
    );
    expect(thinBlockers(dir)).toContain("apps/web/package.json (package exports names kit/core/*)");
    // round 19: code after a block comment, a computed shell path, an inline import of an entry, docs and skills
    writeFileSync(
      join(dir, "src/c.ts"),
      '/* bundle */ const schema = await Bun.file("kit/core/cli/schemas/manifest.schema.json").json();\n',
    );
    writeFileSync(
      join(dir, "scripts/s.sh"),
      'S=schemas/m.json && cp "kit/core/cli/$S" out/\ncp kit/core/docs/ARCHITECTURE.md out/\ncp -r .agents/skills/kit-stack out/\ncp -r .agents/skills/own out/\n',
    );
    writeFileSync(
      join(dir, "apps/web/package.json"),
      JSON.stringify({
        scripts: { x: "bun -e \"import { hookNames } from './kit/core/cli/scripts/hooks-install.ts'\"" },
      }),
    );
    spawnSync("git", ["-C", dir, "add", "-A"]);
    const r19 = thinBlockers(dir, new Set(["kit/core/cli/scripts/hooks-install.ts"]), new Set(["kit-stack"]));
    expect(r19).toContain("src/c.ts (names kit/core/cli/schemas/manifest.schema.json)");
    expect(r19).toEqual(
      expect.arrayContaining(["scripts/s.sh:1", "scripts/s.sh:2", "scripts/s.sh:3", "apps/web/package.json scripts.x"]),
    );
    expect(r19).not.toContain("scripts/s.sh:4");
    // real products: an entry as a Claude permission or under $KIT_REPO_DIR, a git pathspec excluding a removed dir
    const ok = new Set(["kit/core/cli/src/main.ts", "kit/core/autopilot/scripts/effect.ts"]);
    expect(goneRefs("s.json", '"Bash(bun kit/core/cli/src/main.ts:*)",', ok)).toEqual([]);
    expect(goneRefs("k.ts", 'run: "bun \\"$KIT_REPO_DIR/kit/core/autopilot/scripts/effect.ts\\" ledger"', ok)).toEqual(
      [],
    );
    expect(
      goneRefs("r.sh", "git diff -- ':(glob)kit/**' ':(exclude)kit/core/autopilot' ':(exclude)kit/core/cli'", ok),
    ).toEqual([]);
    // round 20: an entry as an option value, join() pieces, a dynamic skill name
    const hooks = new Set(["kit/core/cli/scripts/hooks-install.ts"]);
    expect(
      goneRefs("b", "bun build --target bun kit/core/cli/scripts/hooks-install.ts --outfile d.js", hooks).length,
    ).toBe(1);
    expect(
      goneRefs(
        "b",
        "bun kit/core/cli/scripts/hooks-install.ts && bun run kit/core/cli/scripts/hooks-install.ts",
        hooks,
      ),
    ).toEqual([]);
    expect(goneRefs("j.ts", 'join("kit/core", "cli", "schemas/x.json")', hooks).length).toBe(1);
    expect(goneRefs("j.ts", 'join("kit", "core", "cli")', hooks).length).toBe(1);
    expect(goneRefs("s.sh", 'cat ".agents/skills/$s/SKILL.md"', hooks, new Set(["kit-stack"])).length).toBe(1);
    // round 21: an option assignment is no command boundary; cd into kit/core; real products' launcher wrappers and
    // ignore globs pass
    expect(
      goneRefs("b", "bun build --target=bun kit/core/cli/scripts/hooks-install.ts --outfile d.js", hooks).length,
    ).toBe(1);
    expect(goneRefs("c.sh", "cd kit/core && cp cli/schemas/manifest.schema.json ../../", hooks).length).toBe(1);
    expect(goneRefs("c.sh", "cd kit/core", hooks).length).toBe(1);
    for (const line of [
      '"kit-search p bun kit/core/config/bin/kit.ts kit/core/autopilot/scripts/search.ts collect --site https://p.com",',
      "    exec bun kit/core/config/bin/kit.ts kit/core/autopilot/src/main.ts run feature >> l.log 2>&1",
      "exec heavy build bun kit/core/config/bin/kit.ts kit/core/cli/src/main.ts gate extended --jobs 1",
      "      run: bun kit/core/config/bin/kit.ts kit/core/cli/scripts/hook-release-freeze.ts",
      '\t\t\t"!kit/core",',
    ])
      expect(goneRefs("x", line, hooks)).toEqual([]);
    // package config values, a symlink into a removed file, a triple-slash reference
    writeFileSync(
      join(dir, "apps/web/package.json"),
      JSON.stringify({ config: { schema: "kit/core/cli/schemas/manifest.schema.json" } }),
    );
    symlinkSync("../kit/core/cli/schemas/manifest.schema.json", join(dir, "src/manifest.schema"));
    writeFileSync(join(dir, "src/r.ts"), '/// <reference path="../kit/core/cli/src/manifest.ts" />\nexport {};\n');
    spawnSync("git", ["-C", dir, "add", "-A"]);
    const r20 = thinBlockers(dir, hooks, new Set(["kit-stack"]));
    expect(r20).toEqual(
      expect.arrayContaining([
        "apps/web/package.json (package config)",
        "src/manifest.schema (symlink to kit/core/cli/schemas/manifest.schema.json)",
        "src/r.ts (reference ../kit/core/cli/src/manifest.ts)",
      ]),
    );
    // the stock tsconfig (extends the Kit base, its own paths): fine
    writeFileSync(
      join(dir, "tsconfig.json"),
      '{"extends": "./kit/core/config/tsconfig.base.json", "compilerOptions": {"baseUrl": ".", "paths": {"~/*": ["./src/*"]}}}',
    );
    writeFileSync(join(dir, "package.json"), '{"name": "x"}');
    expect(kitAliases(dir)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("vendor sdk: the target must be its own git checkout at a full commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-thin-target-"));
  try {
    expect(() => thinTarget({ root: dir, commit: "a".repeat(40) })).toThrow(/own git checkout/);
    const kitRoot = join(import.meta.dir, "../..");
    expect(() => thinTarget({ root: kitRoot, commit: "" })).toThrow(/full commit/);
    expect(() => thinTarget({ root: join(kitRoot, "host"), commit: "a".repeat(40) })).toThrow(/own git checkout/);
    // a checkout with local changes: the host would install a different tree
    spawnSync("git", ["init", "-q", dir]);
    spawnSync("git", [
      "-C",
      dir,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    ]);
    writeFileSync(join(dir, "x"), "1");
    expect(() => thinTarget({ root: dir, commit: "a".repeat(40) })).toThrow(/clean Kit checkout/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("vendor sdk: imports are found in code, never in comments (multiline re-export included)", () => {
  const src =
    'export\n  * from "./kit/core/autopilot/src/growth.ts";\n/* import x from "./kit/core/cli/a.ts" */\n// from "./kit/core/cli/b.ts"\nconst s = "// not a comment";\nimport y from "./kit/core/watch/js/x.ts";\n';
  expect(importsOf("index.ts", src)).toEqual(["index.ts (import ./kit/core/autopilot/src/growth.ts)"]);
  // a regex literal before a require is code, not a comment
  expect(importsOf("a.ts", 'const p = /foo\\//; const x = require("./kit/core/cli/src/fsx.ts");')).toEqual([
    "a.ts (import ./kit/core/cli/src/fsx.ts)",
  ]);
  expect(stubText("kit/core/cli/src/main.ts")).toContain('from "../../config/bin/kit.ts"');
  // type-only imports and re-exports count; a tsconfig alias into kit/core resolves
  expect(importsOf("k.ts", 'import type { Manifest } from "./kit/core/cli/src/manifest.ts";')).toEqual([
    "k.ts (import ./kit/core/cli/src/manifest.ts)",
  ]);
  expect(importsOf("k.ts", 'export type { X } from "./kit/core/autopilot/src/types.ts";').length).toBe(1);
  // product sources: any naming of a non-entry runner/CLI path (code, string, comment, regex next to it)
  expect(
    namesLinked(
      "t.ts",
      'const p = /api\\//; export type M = import("./kit/core/cli/src/manifest.ts").Manifest;',
      new Set(),
    ),
  ).toEqual(["t.ts (import ./kit/core/cli/src/manifest.ts)"]);
  expect(
    namesLinked("c.ts", 'run("bun kit/core/cli/src/main.ts gate")', new Set(["kit/core/cli/src/main.ts"])),
  ).toEqual([]);
});
