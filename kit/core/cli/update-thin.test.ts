// Thin vendoring (`kit.vendor: "sdk"`): linked modules (lanes.ts LINKED_MODULES) are not copied; pristine copies go.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandStubText as contractStub } from "../../core/config/bin/command-stub.ts";
import { pinnedContract } from "../gates/src/run.ts";
import { thinTarget } from "./src/commands/update.ts";
import { hashFile } from "./src/fsx.ts";
import { restoreEntries } from "./src/install.ts";

/** A real Kit file, not a command stub (thin.ts withCommandStubs). */
const realFile = (f: { abs: string }) => !f.abs.includes("kit-cmd-stub-");

import { loadKit, moduleFiles } from "./src/kitsource.ts";
import type { Manifest } from "./src/manifest.ts";
import { loadManifest, mergePending, pendingOf, saveManifest } from "./src/manifest.ts";
import { buildPlan } from "./src/plan.ts";
import {
  CONTRACT_TEST,
  commandStubText,
  goneRefs,
  importsOf,
  kitAliases,
  namesLinked,
  OLD_PREPARE,
  packageImportsIntoKit,
  packageUses,
  RUN_CLI,
  stripJsonComments,
  stubText,
  THIN_PREPARE,
  thinBlockers,
  thinPrepare,
  trimmedFiles,
  trimmedPath,
  trimmedRefs,
  vendoredFiles,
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
    // follow-up: hyphenated product ids before a launcher, the stock web deploy argv, JSONC doc comments
    expect(
      goneRefs(
        "x",
        "kit-search acme-web bun kit/core/config/bin/kit.ts kit/core/autopilot/scripts/search.ts collect",
        hooks,
      ),
    ).toEqual([]);
    expect(goneRefs("x", "kit-search acme-web bun kit/core/cli/scripts/hooks-install.ts", hooks)).toEqual([]);
    expect(goneRefs("x", "foo -x bun kit/core/cli/scripts/hooks-install.ts", hooks).length).toBe(1);
    expect(
      goneRefs(
        "d.ts",
        '[\n  "bun",\n  "kit/core/config/bin/kit.ts",\n  "kit/core/autopilot/scripts/site-health.ts",\n  "--site",\n]',
        hooks,
      ),
    ).toEqual([]);
    expect(goneRefs("d.ts", '["cat", "kit/core/autopilot/scripts/site-health.ts"]', hooks).length).toBe(1);
    expect(stripJsonComments('/**\n * see `kit/core/docs/x.md`\n */\n{"a": "kit/core/docs/y.md // no"}')).toBe(
      '\n\n\n{"a": "kit/core/docs/y.md // no"}',
    );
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

test("vendor sdk: a package name with kit/ is no alias; large data files are skipped", () => {
  expect(packageImportsIntoKit('{"dependencies": {"@dnd-kit/core": "6.3.1"}, "imports": {"#x": "./src/x.ts"}}')).toBe(
    false,
  );
  expect(packageImportsIntoKit('{"dependencies": {"@dnd-kit/core": "6.3.1"}}')).toBe(false);
  expect(packageImportsIntoKit('{"imports": {"#k/*": "./kit/core/*"}}')).toBe(true);
  const dir = mkdtempSync(join(tmpdir(), "kit-thin-big-"));
  spawnSync("git", ["init", "-q", dir]);
  writeFileSync(join(dir, "terms.json"), JSON.stringify({ terms: "x".repeat(9_000_000) }));
  writeFileSync(
    join(dir, "package.json"),
    '{"name": "x", "dependencies": {"@dnd-kit/core": "6.3.1"}, "imports": {"#a": "./a.ts"}}',
  );
  spawnSync("git", ["-C", dir, "add", "-A"]);
  expect(thinBlockers(dir)).toEqual([]);
  // a large script is still refused
  writeFileSync(join(dir, "gen.py"), `# x\n${"a = 1\n".repeat(1_500_000)}`);
  spawnSync("git", ["-C", dir, "add", "-A"]);
  expect(thinBlockers(dir)).toEqual(["gen.py (too big to scan)"]);
  rmSync(dir, { recursive: true, force: true });
});

test("vendor sdk: retained modules leave out Kit tests, fixtures and docs, contract tests too (the gate runs the pinned copy)", () => {
  expect(trimmedPath("kit/core/watch/js/proxy.test.ts")).toBe(true);
  expect(trimmedPath("kit/core/watch/js/contract.test.ts")).toBe(true);
  expect(trimmedPath("kit/core/watch/js/browser-privacy.fixture.ts")).toBe(true);
  expect(trimmedPath("kit/core/watch/README.md")).toBe(true);
  expect(trimmedPath("kit/core/watch/js/THIRD_PARTY_NOTICES.md")).toBe(false);
  expect(trimmedPath("kit/core/watch/swift/LICENSE.md")).toBe(false);
  expect(trimmedPath("kit/core/watch/js/src/node.ts")).toBe(false);
  // native test source sets stay (pack wire checks and mobile steps run them)
  expect(trimmedPath("kit/core/watch/kotlin/src/test/kotlin/KitWatchContractTest.kt")).toBe(false);
  const kit = loadKit(join(import.meta.dir, "../.."));
  for (const id of ["watch/js", "cashbook", "rollout", "support-chat"].filter((m) => kit.modules.includes(m))) {
    const kept = new Set(trimmedFiles(kit, id).map((f) => f.rel));
    for (const rel of kept) if (trimmedPath(rel)) expect(rel).not.toMatch(/\.md$/); // a kept trimmed file is imported code
    const contract = [...kept].find((r) => r.endsWith("contract.test.ts"));
    if (contract) expect(kept.has(contract)).toBe(true);
  }
});

test("vendor sdk: every kit/core path a pack names survives the thin copy; product comments never block", () => {
  const kit = loadKit(join(import.meta.dir, "../.."));
  const named = new Set<string>();
  for (const p of readdirSync(join(import.meta.dir, "../../packs"))) {
    const f = join(import.meta.dir, "../../packs", p, "pack.json");
    if (existsSync(f))
      for (const m of readFileSync(f, "utf8").matchAll(/kit\/core\/[A-Za-z0-9_./@-]+/g)) named.add(m[0]);
  }
  const thin = new Set(kit.modules.flatMap((id) => trimmedFiles(kit, id).map((f) => f.rel)));
  const full = new Set(kit.modules.flatMap((id) => moduleFiles(kit, id).map((f) => f.rel)));
  for (const p of named) if (full.has(p) && !CONTRACT_TEST.test(p)) expect(thin.has(p)).toBe(true);
  const dir = mkdtempSync(join(tmpdir(), "kit-thin-trim-"));
  spawnSync("git", ["init", "-q", dir]);
  writeFileSync(join(dir, "a.ts"), "// see kit/core/watch/README.md\nexport const x = 1;\n");
  writeFileSync(join(dir, "b.ts"), 'export const r = Bun.file("kit/core/watch/README.md");\n');
  writeFileSync(join(dir, "package.json"), '{"scripts": {"t": "bun test ./kit/core/watch/js/proxy.test.ts"}}');
  writeFileSync(join(dir, "c.ts"), 'import "./kit/core/watch/js/browser-privacy.fixture";\n');
  symlinkSync("kit/core/watch/js/proxy.test.ts", join(dir, "p.ts"));
  spawnSync("git", ["-C", dir, "add", "-A"]);
  expect(
    trimmedRefs(dir, [
      "kit/core/watch/README.md",
      "kit/core/watch/js/proxy.test.ts",
      "kit/core/watch/js/browser-privacy.fixture.ts",
    ]).sort(),
  ).toEqual([
    "b.ts (names kit/core/watch/README.md)",
    "c.ts (names kit/core/watch/js/browser-privacy.fixture.ts)",
    "p.ts (symlink to kit/core/watch/js/proxy.test.ts)",
    "package.json (names kit/core/watch/js/proxy.test.ts)",
  ]);
  rmSync(dir, { recursive: true, force: true });
});

test("vendor sdk: a git submodule in the product is skipped, not read as a file", () => {
  const sub = mkdtempSync(join(tmpdir(), "kit-thin-sub-"));
  spawnSync("git", ["init", "-q", sub]);
  writeFileSync(join(sub, "x.txt"), "x");
  spawnSync("git", ["-C", sub, "add", "-A"]);
  spawnSync("git", ["-C", sub, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]);
  const dir = mkdtempSync(join(tmpdir(), "kit-thin-main-"));
  spawnSync("git", ["init", "-q", dir]);
  spawnSync("git", ["-C", dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor/sub"]);
  expect(existsSync(join(dir, "vendor/sub/x.txt"))).toBe(true);
  expect(() => thinBlockers(dir)).not.toThrow();
  expect(trimmedRefs(dir, ["kit/core/watch/README.md"])).toEqual([]);
  rmSync(dir, { recursive: true, force: true });
  rmSync(sub, { recursive: true, force: true });
});

test("vendor sdk: a declaration file (.d.mts) is read as types, not refused as unscannable", () => {
  const decl = "export const SOON: string;\nexport function f(env: string | undefined): boolean;\n";
  expect(importsOf("scripts/x.d.mts", decl)).toEqual([]);
  expect(namesLinked("scripts/x.d.mts", decl, new Set())).toEqual([]);
  const bad = 'export type T = import("../kit/core/autopilot/src/types.ts").Settings;\n';
  expect(importsOf("scripts/y.d.ts", bad).length).toBeGreaterThan(0);
  expect(namesLinked("scripts/y.d.ts", bad, new Set()).length).toBeGreaterThan(0);
});

test("vendor sdk: package entry points no one imports are left out; the ones in use and their imports stay", () => {
  const kit = loadKit(join(import.meta.dir, "../.."));
  if (!kit.modules.includes("watch/js")) return;
  const dir = mkdtempSync(join(tmpdir(), "kit-thin-uses-"));
  spawnSync("git", ["init", "-q", dir]);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/a.ts"), 'import { init } from "@kit/watch/browser";\nexport const x = init;\n');
  // a type-only use and a build-config string count too
  writeFileSync(join(dir, "src/b.ts"), 'export type S = import("@kit/watch/sourcemaps").Options;\n');
  writeFileSync(join(dir, "vite.config.ts"), 'export default { plugins: ["@kit/watch/vite"] };\n');
  const uses = packageUses(kit, dir, ["watch/js"]) as Set<string>;
  expect(uses.has("@kit/watch/browser")).toBe(true);
  expect(uses.has("@kit/watch/sourcemaps")).toBe(true);
  expect(uses.has("@kit/watch/vite")).toBe(true);
  const all = new Set(trimmedFiles(kit, "watch/js").map((f) => f.rel));
  const thin = new Set(trimmedFiles(kit, "watch/js", uses).map((f) => f.rel));
  const w = "kit/core/watch/js";
  // in use: the entry, its declarations and every file it imports
  for (const rel of [
    `${w}/src/browser/index.ts`,
    `${w}/types/browser/index.d.ts`,
    `${w}/src/sourcemaps.ts`,
    `${w}/src/vite.ts`,
  ])
    expect(thin.has(rel)).toBe(true);
  if (all.has(`${w}/src/core/client.ts`)) expect(thin.has(`${w}/src/core/client.ts`)).toBe(true);
  // the pack gate's contract test runs from the pin: not copied
  expect(thin.has(`${w}/contract.test.ts`)).toBe(false);
  // unused: tanstack-start (nothing kept imports it)
  expect(all.has(`${w}/src/tanstack-start.ts`)).toBe(true);
  expect(thin.has(`${w}/src/tanstack-start.ts`)).toBe(false);
  expect(thin.has(`${w}/types/tanstack-start.d.ts`)).toBe(false);
  // nothing kept imports a file that is gone
  for (const rel of thin) expect(all.has(rel)).toBe(true);
  // a product that starts importing it gets it back
  writeFileSync(join(dir, "src/c.ts"), 'export * from "@kit/watch/tanstack-start";\n');
  const uses2 = packageUses(kit, dir, ["watch/js"]) as Set<string>;
  expect(trimmedFiles(kit, "watch/js", uses2).some((f) => f.rel === `${w}/src/tanstack-start.ts`)).toBe(true);
  // no product to read: every entry point stays
  expect(trimmedFiles(kit, "watch/js", undefined).length).toBe(all.size);
  expect(packageUses(kit, join(tmpdir(), "kit-thin-no-such-dir"), ["watch/js"])).toBeUndefined();
  rmSync(dir, { recursive: true, force: true });
});

test("vendor sdk: entry points kept by type-only imports and package.json aliases; a pack add restores left-out ones", () => {
  const kitDir = mkdtempSync(join(tmpdir(), "kit-thin-pkg-"));
  mkdirSync(join(kitDir, "core/pkg/src"), { recursive: true });
  writeFileSync(join(kitDir, "kit.json"), JSON.stringify({ schema: 1, name: "kit", version: "1.0.0" }));
  writeFileSync(
    join(kitDir, "core/pkg/package.json"),
    JSON.stringify({ name: "@kit/pkg", exports: { "./a": "./src/a.ts", "./b": "./src/b.ts", "./c": "./src/c.ts" } }),
  );
  // a needs shared only for its types; b and c import it at runtime
  writeFileSync(
    join(kitDir, "core/pkg/src/a.ts"),
    'import type { S } from "./shared.ts";\nexport const a = (s: S) => s;\n',
  );
  writeFileSync(join(kitDir, "core/pkg/src/b.ts"), 'import { s } from "./shared.ts";\nexport const b = s;\n');
  writeFileSync(join(kitDir, "core/pkg/src/c.ts"), 'import { s } from "./shared.ts";\nexport const c = s;\n');
  writeFileSync(join(kitDir, "core/pkg/src/shared.ts"), "export type S = string;\nexport const s = 1;\n");
  const kit = loadKit(kitDir);
  const dir = mkdtempSync(join(tmpdir(), "kit-thin-pkg-product-"));
  spawnSync("git", ["init", "-q", dir]);
  writeFileSync(join(dir, "a.ts"), 'export { a } from "@kit/pkg/a";\n');
  // the root package.json aliases b through its imports map
  writeFileSync(join(dir, "package.json"), JSON.stringify({ imports: { "#t": "@kit/pkg/b" } }));
  const uses = packageUses(kit, dir, ["pkg"]) as Set<string>;
  const thin = trimmedFiles(kit, "pkg", uses)
    .map((f) => f.rel)
    .sort();
  expect(thin).toEqual([
    "kit/core/pkg/package.json",
    "kit/core/pkg/src/a.ts",
    "kit/core/pkg/src/b.ts",
    "kit/core/pkg/src/shared.ts",
  ]);
  // a pack needing pkg on a product whose copy left c out: c comes back, present files are not touched
  mkdirSync(join(dir, "kit/core/pkg/src"), { recursive: true });
  for (const rel of thin) writeFileSync(join(dir, rel), readFileSync(join(kitDir, rel.slice(4))));
  writeFileSync(join(dir, "kit/core/pkg/src/a.ts"), "mine\n");
  const files: Record<string, string> = Object.fromEntries(thin.map((r) => [r, "h"]));
  const manifest = {
    schema: 1,
    kind: "product",
    kit: { version: "1.0.0", vendor: "sdk" },
    product: { id: "p", name: "P" },
    platforms: {},
    modules: { pkg: { version: "1.0.0", files } },
  } as unknown as Manifest;
  restoreEntries(kit, "pkg", dir, manifest, false);
  expect(existsSync(join(dir, "kit/core/pkg/src/c.ts"))).toBe(true);
  expect(files["kit/core/pkg/src/c.ts"]).toBeTruthy();
  expect(readFileSync(join(dir, "kit/core/pkg/src/a.ts"), "utf8")).toBe("mine\n");
  // the usage snapshot is not cached: a new import is seen by the next call with the same arguments
  writeFileSync(join(dir, "c.ts"), 'export { c } from "@kit/pkg/c";\n');
  expect(packageUses(kit, dir, ["pkg"])?.has("@kit/pkg/c")).toBe(true);
  rmSync(dir, { recursive: true, force: true });
  rmSync(kitDir, { recursive: true, force: true });
});

test("vendor sdk: contract tests come from the pin; native modules the build never names are not copied", () => {
  const kit = loadKit(join(import.meta.dir, "../.."));
  const thin = new Set(kit.modules.flatMap((id) => trimmedFiles(kit, id).map((f) => f.rel)));
  // a contract test reaching installed dependencies (an SDK) stays; one the pin runs as it is goes
  for (const rel of thin) if (CONTRACT_TEST.test(rel)) expect(rel).not.toBe("kit/core/watch/js/contract.test.ts");
  expect(thin.has("kit/core/cashbook/contract.test.ts")).toBe(false);
  if (kit.modules.includes("mcp")) expect(thin.has("kit/core/mcp/contract.test.ts")).toBe(true);
  // the gate step of a thin repo without the file runs the pinned copy through the launcher
  const dir = mkdtempSync(join(tmpdir(), "kit-thin-contract-"));
  spawnSync("git", ["init", "-q", dir]);
  mkdirSync(join(dir, ".kit"), { recursive: true });
  writeFileSync(join(dir, ".kit/manifest.json"), JSON.stringify({ kit: { vendor: "sdk", commit: "x" } }));
  expect(pinnedContract(dir, "bun test ./kit/core/watch/js/contract.test.ts")).toBe(
    "bun kit/core/config/bin/kit.ts kit/core/config/bin/contract.ts kit/core/watch/js/contract.test.ts",
  );
  expect(pinnedContract(dir, "bun test ./kit/core/watch/js/contract.test.ts && rm -rf x")).toBe(
    "bun test ./kit/core/watch/js/contract.test.ts && rm -rf x",
  );
  mkdirSync(join(dir, "kit/core/cashbook"), { recursive: true });
  writeFileSync(join(dir, "kit/core/cashbook/contract.test.ts"), "");
  expect(pinnedContract(dir, "bun test kit/core/cashbook/contract.test.ts")).toBe(
    "bun test kit/core/cashbook/contract.test.ts",
  );
  // a kit.config gate step that is exactly the command runs from the pin; a product script running it still names it
  writeFileSync(
    join(dir, "kit.config.ts"),
    'export default { gates: { full: [{ run: "bun test ./kit/core/watch/js/contract.test.ts" }] } };\n',
  );
  expect(trimmedRefs(dir, ["kit/core/watch/js/contract.test.ts"])).toEqual([]);
  writeFileSync(join(dir, "a.sh"), "bun test kit/core/watch/js/contract.test.ts\n");
  expect(trimmedRefs(dir, ["kit/core/watch/js/contract.test.ts"]).length).toBe(1);
  rmSync(join(dir, "a.sh"));
  writeFileSync(join(dir, "b.ts"), 'import "./kit/core/watch/js/contract.test.ts";\n');
  expect(trimmedRefs(dir, ["kit/core/watch/js/contract.test.ts"]).length).toBeGreaterThan(0);
  rmSync(join(dir, "b.ts"));
  // native path modules: none named -> none copied; named by a build file -> copied
  if (kit.modules.includes("feedback-native/ios")) {
    const none = packageUses(kit, dir, ["feedback-native/ios"]) as Set<string>;
    expect(trimmedFiles(kit, "feedback-native/ios", none)).toEqual([]);
    mkdirSync(join(dir, "apps/ios"), { recursive: true });
    writeFileSync(
      join(dir, "apps/ios/project.yml"),
      "packages:\n  FeedbackKit:\n    path: ../../kit/core/feedback-native/ios\n",
    );
    const some = packageUses(kit, dir, ["feedback-native/ios"]) as Set<string>;
    expect(trimmedFiles(kit, "feedback-native/ios", some).length).toBeGreaterThan(0);
  }
  rmSync(dir, { recursive: true, force: true });
});

test("contract.ts runs a module's contract test of this tree", () => {
  const root = join(import.meta.dir, "../..");
  const ok = spawnSync("bun", ["core/config/bin/contract.ts", "kit/core/config/contract.test.ts"], { cwd: root });
  expect(ok.status).toBe(0);
  const bad = spawnSync("bun", ["core/config/bin/contract.ts", "kit/core/../x/contract.test.ts"], { cwd: root });
  expect(bad.status).toBe(2);
  // run for a product: a customized file the test loads fails before any test runs; the pristine copy passes
  const product = mkdtempSync(join(tmpdir(), "kit-thin-contract-product-"));
  mkdirSync(join(product, ".kit"), { recursive: true });
  writeFileSync(join(product, ".kit/manifest.json"), JSON.stringify({ kit: { vendor: "sdk" } }));
  const src = join(root, "core/config/src/environment.ts");
  mkdirSync(join(product, "kit/core/config/src"), { recursive: true });
  writeFileSync(join(product, "kit/core/config/src/environment.ts"), readFileSync(src));
  const contract = join(root, "core/config/bin/contract.ts");
  expect(spawnSync("bun", [contract, "kit/core/config/contract.test.ts"], { cwd: product }).status).toBe(0);
  writeFileSync(join(product, "kit/core/config/src/environment.ts"), `${readFileSync(src, "utf8")}\n// mine\n`);
  const changed = spawnSync("bun", [contract, "kit/core/config/contract.test.ts"], { cwd: product, encoding: "utf8" });
  expect(changed.status).toBe(1);
  expect(changed.stderr).toContain("kit/core/config/src/environment.ts");
  // a module file the test does not import (read as text, or config) counts too
  writeFileSync(join(product, "kit/core/config/src/environment.ts"), readFileSync(src));
  writeFileSync(join(product, "kit/core/config/tsconfig.base.json"), "{}\n");
  const text = spawnSync("bun", [contract, "kit/core/config/contract.test.ts"], { cwd: product, encoding: "utf8" });
  expect(text.status).toBe(1);
  expect(text.stderr).toContain("kit/core/config/tsconfig.base.json");
  // a source only the product has in the module is product code: refused too
  writeFileSync(
    join(product, "kit/core/config/tsconfig.base.json"),
    readFileSync(join(root, "core/config/tsconfig.base.json")),
  );
  writeFileSync(join(product, "kit/core/config/src/extra.ts"), "export const x = 1;\n");
  const extra = spawnSync("bun", [contract, "kit/core/config/contract.test.ts"], { cwd: product, encoding: "utf8" });
  expect(extra.status).toBe(1);
  expect(extra.stderr).toContain("kit/core/config/src/extra.ts");
  rmSync(product, { recursive: true, force: true });
}, 60_000);

test("vendor sdk: a service module with its own gate steps keeps its tests, fixtures and docs", () => {
  const kit = loadKit(join(import.meta.dir, "../.."));
  const id = Object.keys(kit.installable).find((m) => m === "hub-server");
  if (!id) return;
  const all = moduleFiles(kit, id).map((f) => f.rel);
  const thin = trimmedFiles(kit, id, new Set()).map((f) => f.rel);
  expect(all.some((r) => /\.test\.ts$/.test(r))).toBe(true);
  expect(thin).toEqual(all);
});

test("vendor sdk: a Kit file the product names by path stays, with what it imports", () => {
  const kit = loadKit(join(import.meta.dir, "../.."));
  if (!kit.modules.includes("support-chat")) return;
  const dir = mkdtempSync(join(tmpdir(), "kit-thin-named-"));
  spawnSync("git", ["init", "-q", dir]);
  writeFileSync(join(dir, "copy.sh"), "cmp src/lib/server.ts kit/core/support-chat/src/server.ts\n");
  const uses = packageUses(kit, dir, ["support-chat"]) as Set<string>;
  const thin = new Set(trimmedFiles(kit, "support-chat", uses).map((f) => f.rel));
  expect(thin.has("kit/core/support-chat/src/server.ts")).toBe(true);
  for (const f of trimmedFiles(kit, "support-chat").map((x) => x.rel))
    if (/src\/token\.ts$/.test(f)) expect(thin.has(f)).toBe(true);
  rmSync(dir, { recursive: true, force: true });
});

test("launcher: without kit-release a build VM's KIT_RELEASES_DIR pin runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-launcher-vm-"));
  const sha = "a".repeat(40);
  mkdirSync(join(dir, "repo/kit/core/config/bin"), { recursive: true });
  mkdirSync(join(dir, "repo/.kit"), { recursive: true });
  writeFileSync(
    join(dir, "repo/kit/core/config/bin/kit.ts"),
    readFileSync(join(import.meta.dir, "../../core/config/bin/kit.ts")),
  );
  writeFileSync(join(dir, "repo/.kit/manifest.json"), JSON.stringify({ kit: { vendor: "sdk", commit: sha } }));
  const rel = join(dir, "releases", sha);
  mkdirSync(join(rel, "core/x"), { recursive: true });
  writeFileSync(join(rel, "KIT_RELEASE.json"), JSON.stringify({ sha }));
  writeFileSync(join(rel, ".manifest"), "");
  writeFileSync(join(rel, "core/x/y.ts"), 'console.log("pinned", process.env.KIT_PIN === "' + sha + '");\n');
  const r = spawnSync(process.execPath, ["kit/core/config/bin/kit.ts", "kit/core/x/y.ts"], {
    cwd: join(dir, "repo"),
    encoding: "utf8",
    env: { PATH: "/nonexistent", KIT_RELEASES_DIR: join(dir, "releases"), HOME: dir },
  });
  expect(r.stdout.trim()).toBe("pinned true");
  rmSync(dir, { recursive: true, force: true });
});

test("vendor sdk: channel adapters run through `kit channel` come from the pin; imported library files stay", () => {
  const kit = loadKit(join(import.meta.dir, "../.."));
  if (!kit.installable.channels) return;
  const kept = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "kit-channels-"));
    spawnSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, "package.json"), "{}");
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    spawnSync("git", ["add", "-A"], { cwd: dir });
    const out = vendoredFiles(kit, "channels", "sdk", packageUses(kit, dir, ["channels"]))
      .filter(realFile)
      .map((f) => f.rel);
    rmSync(dir, { recursive: true, force: true });
    return out;
  };
  // only `kit channel`: nothing of the adapters is copied
  expect(
    kept({ "ops/r.sh": "bun kit/core/cli/src/main.ts channel play publish --dir .\n" }).filter((f) => RUN_CLI.test(f)),
  ).toEqual([]);
  // a library import of one adapter's file keeps that file and what it imports, not the adapters
  const lib = kept({ "ops/k.ts": 'import { publicKeyOf } from "../kit/packs/channels/sparkle/feed.ts";\n' });
  expect(lib).toContain("kit/packs/channels/sparkle/feed.ts");
  expect(lib.filter((f) => RUN_CLI.test(f))).toEqual([]);
  // a direct run of an adapter keeps that adapter's directory only
  const direct = kept({ "ops/d.sh": "bun kit/packs/channels/sparkle/adapter.ts publish\n" });
  expect(direct).toContain("kit/packs/channels/sparkle/adapter.ts");
  expect(direct).not.toContain("kit/packs/channels/play/adapter.ts");
  // an adapter directory named without a file keeps the directory
  const named = kept({
    "s.ts": 'const pack = join(root, "kit/packs/channels/sparkle");\nawait import(join(pack, "feed.ts"));\n',
  });
  expect(named).toContain("kit/packs/channels/sparkle/feed.ts");
  // computed paths into kit/packs are refused (they may reach a dropped adapter)
  const entries = new Set(["kit/core/cli/src/main.ts"]);
  expect(
    goneRefs("c.ts", 'run(join(root, "kit/packs", "channels", id, "adapter.ts"));', entries).length,
  ).toBeGreaterThan(0);
  expect(goneRefs("c.sh", "cd kit/packs && bun channels/play/adapter.ts publish", entries).length).toBeGreaterThan(0);
  expect(goneRefs("a.sh", "bun kit/core/cli/src/main.ts channel play publish --dir .", entries)).toEqual([]);
});

test("kit channel runs packs/channels/<adapter>/adapter.ts beside the CLI with the caller's argv and exit code", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-channel-"));
  mkdirSync(join(dir, "host/cli/src"), { recursive: true });
  mkdirSync(join(dir, "packs/channels/echo"), { recursive: true });
  writeFileSync(
    join(dir, "packs/channels/echo/adapter.ts"),
    "console.log(process.argv.slice(2).join(' '), process.cwd()); process.exit(4);\n",
  );
  writeFileSync(
    join(dir, "host/cli/src/run.ts"),
    `import { runChannel } from ${JSON.stringify(join(import.meta.dir, "src/channel.ts"))};\nrunChannel(process.argv.slice(2), import.meta.dir);\n`,
  );
  const r = spawnSync("bun", [join(dir, "host/cli/src/run.ts"), "echo", "publish", "--to", "x"], {
    cwd: tmpdir(),
    encoding: "utf8",
  });
  expect(r.status).toBe(4);
  expect(r.stdout.trim()).toBe(`publish --to x ${realpathSync(tmpdir())}`);
  expect(spawnSync("bun", [join(dir, "host/cli/src/run.ts"), "../x"], { encoding: "utf8" }).status).toBe(2);
  rmSync(dir, { recursive: true, force: true });
});

test("an old .kit/update-pending.json is folded into the manifest's changes.pending and deleted on the next write", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-pending-"));
  mkdirSync(join(dir, ".kit"), { recursive: true });
  const legacy = {
    from: "0.1.0",
    to: "0.2.0",
    changes: [{ id: "0.2.0-001", action: "agent" }],
    files: [],
    managed: [],
  };
  writeFileSync(join(dir, ".kit/update-pending.json"), JSON.stringify(legacy));
  const m = {
    schema: 1,
    kit: { version: "0.2.0", upstream: "x", tagPrefix: "kit@", commit: "c" },
    product: { id: "p", name: "P" },
    modules: {},
    platforms: {},
    changes: { applied: [], skipped: {} },
  } as unknown as Manifest;
  expect(pendingOf(dir, m)?.changes[0]?.id).toBe("0.2.0-001");
  saveManifest(dir, m);
  expect(existsSync(join(dir, ".kit/update-pending.json"))).toBe(false);
  const saved = JSON.parse(readFileSync(join(dir, ".kit/manifest.json"), "utf8"));
  expect(saved.changes.pending.changes[0].id).toBe("0.2.0-001");
  // closing the last item (pending set to undefined) writes no pending and resurrects nothing
  saved.changes.pending = undefined;
  saveManifest(dir, saved);
  expect(JSON.parse(readFileSync(join(dir, ".kit/manifest.json"), "utf8")).changes.pending).toBeUndefined();
  rmSync(dir, { recursive: true, force: true });
});

test("pending: a second save keeps folded work, an apply merges unfinished work, a bad legacy file is kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-pending2-"));
  mkdirSync(join(dir, ".kit"), { recursive: true });
  const legacy = { from: "0.1.0", to: "0.2.0", changes: [{ id: "0.2.0-h", action: "human" }], files: [], managed: [] };
  writeFileSync(join(dir, ".kit/update-pending.json"), JSON.stringify(legacy));
  const m = {
    schema: 1,
    kit: { version: "0.2.0", upstream: "x", tagPrefix: "kit@", commit: "c" },
    product: { id: "p", name: "P" },
    modules: {},
    platforms: {},
    changes: { applied: [], skipped: {} },
  } as unknown as Manifest;
  saveManifest(dir, m);
  saveManifest(dir, m); // the same in-memory object again: the folded list stays
  const reread = JSON.parse(readFileSync(join(dir, ".kit/manifest.json"), "utf8"));
  expect(reread.changes.pending.changes.map((c: { id: string }) => c.id)).toEqual(["0.2.0-h"]);
  // an apply with an empty plan (same-commit vendor switch) keeps the unfinished human item
  const next = { from: "0.2.0", to: "0.2.0", changes: [], files: [], managed: [] };
  expect(mergePending(reread.changes.pending, next, new Set()).changes.map((c) => c.id)).toEqual(["0.2.0-h"]);
  expect(mergePending(reread.changes.pending, next, new Set(["0.2.0-h"])).changes).toEqual([]);
  // closing the last item with a legacy file still present: neither store resurrects it
  writeFileSync(join(dir, ".kit/update-pending.json"), JSON.stringify(legacy));
  reread.changes.pending = undefined;
  expect(pendingOf(dir, reread)).toBeNull();
  saveManifest(dir, reread);
  expect(existsSync(join(dir, ".kit/update-pending.json"))).toBe(false); // closed in this run: stale file goes
  expect(JSON.parse(readFileSync(join(dir, ".kit/manifest.json"), "utf8")).changes.pending).toBeUndefined();
  // a bad legacy file is never deleted or folded
  const bad = mkdtempSync(join(tmpdir(), "kit-pending3-"));
  mkdirSync(join(bad, ".kit"), { recursive: true });
  writeFileSync(join(bad, ".kit/update-pending.json"), "{not json");
  const m2 = structuredClone(m);
  delete (m2.changes as { pending?: unknown }).pending;
  saveManifest(bad, m2);
  expect(readFileSync(join(bad, ".kit/update-pending.json"), "utf8")).toBe("{not json");
  expect(JSON.parse(readFileSync(join(bad, ".kit/manifest.json"), "utf8")).changes.pending).toBeUndefined();
  expect(typeof loadManifest).toBe("function");
  rmSync(dir, { recursive: true, force: true });
  rmSync(bad, { recursive: true, force: true });
});

test("vendor sdk: rollout commands run through the launcher come from the pin; directly named ones stay", () => {
  const kit = loadKit(join(import.meta.dir, "../.."));
  if (!kit.modules.includes("rollout")) return;
  const cli = "kit/core/rollout/slots-cli.ts";
  const dir = mkdtempSync(join(tmpdir(), "kit-rollout-cli-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const write = (rel: string, text: string) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  write("package.json", "{}");
  // through the launcher (text and argv form), plus a library import of the rollout src
  write("ops/a.sh", `bun kit/core/config/bin/kit.ts ${cli} --config ops/slots.json production api\n`);
  write(
    "ops/b.ts",
    `spawnSync("bun", ["kit/core/config/bin/kit.ts", "kit/core/rollout/product-release-cli.ts", "run"]);\n`,
  );
  write("ops/e.sh", "kit-release exec --repo . --kit-path kit/core/rollout/release-record-cli.ts -- --project p\n");
  write("ops/c.ts", 'import { rollout } from "../kit/core/rollout/src/index.ts";\nconsole.log(rollout);\n');
  spawnSync("git", ["add", "-A"], { cwd: dir });
  let uses = packageUses(kit, dir, ["rollout"]);
  let files = vendoredFiles(kit, "rollout", "sdk", uses)
    .filter(realFile)
    .map((f) => f.rel);
  expect(files).toContain("kit/core/rollout/src/index.ts");
  expect(files.filter((f) => RUN_CLI.test(f))).toEqual([]);
  expect(trimmedRefs(dir, [cli, "kit/core/rollout/product-release-cli.ts"])).toEqual([]);
  // a direct run keeps that command (and only it)
  write("ops/d.sh", `bun kit/core/rollout/release-record-cli.ts --project p\n`);
  spawnSync("git", ["add", "-A"], { cwd: dir });
  uses = packageUses(kit, dir, ["rollout"]);
  files = vendoredFiles(kit, "rollout", "sdk", uses)
    .filter(realFile)
    .map((f) => f.rel);
  // ... and its sibling commands (a command spawns siblings by path)
  expect(files).toContain("kit/core/rollout/release-record-cli.ts");
  expect(files).toContain("kit/core/rollout/slots-cli.ts");
  rmSync(dir, { recursive: true, force: true });
});

test("pending: managed parts come from the new plan only; malformed nested legacy data stays on disk", () => {
  const prior = {
    from: "a",
    to: "b",
    changes: [],
    files: [{ path: "x.ts", changes: [] }],
    managed: [{ file: "AGENTS.md", kind: "block", id: "kit" }],
  };
  const next = { from: "b", to: "b", changes: [{ id: "h" }], files: [], managed: [] };
  const merged = mergePending(prior, next, new Set());
  expect(merged.managed).toEqual([]);
  expect(merged.files.map((f) => f.path)).toEqual(["x.ts"]);
  const dir = mkdtempSync(join(tmpdir(), "kit-pending4-"));
  mkdirSync(join(dir, ".kit"), { recursive: true });
  const bad = JSON.stringify({ from: "a", to: "b", changes: [], files: [], managed: [null] });
  writeFileSync(join(dir, ".kit/update-pending.json"), bad);
  const m = {
    schema: 1,
    kit: { version: "0.2.0", upstream: "x", tagPrefix: "kit@", commit: "c" },
    product: { id: "p", name: "P" },
    modules: {},
    platforms: {},
    changes: { applied: [], skipped: {} },
  } as unknown as Manifest;
  saveManifest(dir, m);
  expect(readFileSync(join(dir, ".kit/update-pending.json"), "utf8")).toBe(bad);
  expect(JSON.parse(readFileSync(join(dir, ".kit/manifest.json"), "utf8")).changes.pending).toBeUndefined();
  rmSync(dir, { recursive: true, force: true });
});

test("launcher operands: only a real bun launcher run or kit-release --kit-path; a copy list or file array still uses", () => {
  const kit = loadKit(join(import.meta.dir, "../.."));
  if (!kit.modules.includes("rollout")) return;
  const run = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), "kit-launch-"));
    spawnSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, "package.json"), "{}");
    mkdirSync(join(dir, "ops"));
    writeFileSync(join(dir, "ops/x.sh"), text);
    spawnSync("git", ["add", "-A"], { cwd: dir });
    const kept = vendoredFiles(kit, "rollout", "sdk", packageUses(kit, dir, ["rollout"]))
      .filter(realFile)
      .map((f) => f.rel);
    rmSync(dir, { recursive: true, force: true });
    return kept.includes("kit/core/rollout/product-release-cli.ts");
  };
  expect(run("bun kit/core/config/bin/kit.ts kit/core/rollout/product-release-cli.ts run release.json\n")).toBe(false);
  expect(run('"$BUN" "$ROOT/kit/core/config/bin/kit.ts" kit/core/rollout/product-release-cli.ts run\n')).toBe(false);
  expect(run('spawnSync("bun", ["kit/core/config/bin/kit.ts", "kit/core/rollout/product-release-cli.ts"]);\n')).toBe(
    false,
  );
  expect(run("kit-release exec --repo . --kit-path kit/core/rollout/product-release-cli.ts -- run\n")).toBe(false);
  expect(run("kit-release exec --repo . \\\n  --kit-path kit/core/rollout/product-release-cli.ts -- run\n")).toBe(
    false,
  );
  expect(
    run('spawn(["kit-release", "exec", "--repo", root, "--kit-path", "kit/core/rollout/product-release-cli.ts"]);\n'),
  ).toBe(false);
  // not a launcher run: the copy keeps the file
  expect(
    run('Bun.spawn(["bun", join(ROOT, "kit/core/config/bin/kit.ts"), "kit/core/rollout/cli.ts", "--worker"]);\n'),
  ).toBe(false);
  expect(run("cp kit/core/config/bin/kit.ts kit/core/rollout/product-release-cli.ts dist/\n")).toBe(true);
  expect(run('const files = ["kit/core/config/bin/kit.ts", "kit/core/rollout/product-release-cli.ts"];\n')).toBe(true);
  // a path built from the module directory or a command's bare name: the commands stay
  expect(run('const f = join(process.cwd(), "kit/core/rollout", "release-targets-cli.ts");\n')).toBe(true);
  expect(run('bun "$ROOT/kit/core/rollout/$cmd" wrap\n')).toBe(true);
  expect(run('const name = "product-release-cli.ts";\n')).toBe(true);
  // a workspace dependency on @kit/rollout runs its bin by name: the commands stay
  expect(run('{"dependencies": {"@kit/rollout": "workspace:*"}}\n')).toBe(true);
});

test("pending: a file held open by an earlier update stays when a later change on the same path closes", () => {
  const prior = { from: "a", to: "b", changes: [], files: [{ path: "x.ts", changes: [] }], managed: [] };
  const next = { from: "b", to: "c", changes: [{ id: "B" }], files: [{ path: "x.ts", changes: ["B"] }], managed: [] };
  const merged = mergePending(prior, next, new Set());
  expect(merged.files).toEqual([{ path: "x.ts", changes: ["B"], held: true }]);
});

test("thin: mentions the scan does not understand keep the commands; .js specifiers keep the .ts file", () => {
  const kit = loadKit(join(import.meta.dir, "../.."));
  if (!kit.installable.channels || !kit.modules.includes("rollout")) return;
  const sel = (id: string, text: string) => {
    const dir = mkdtempSync(join(tmpdir(), "kit-understood-"));
    spawnSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(dir, "x.ts"), text);
    spawnSync("git", ["add", "-A"], { cwd: dir });
    const out = vendoredFiles(kit, id, "sdk", packageUses(kit, dir, [id]))
      .filter(realFile)
      .map((f) => f.rel);
    rmSync(dir, { recursive: true, force: true });
    return out;
  };
  const ch = (t: string) => sel("channels", t);
  const ro = (t: string) => sel("rollout", t).filter((f) => RUN_CLI.test(f)).length;
  expect(ch('run(join(process.cwd(), "kit/packs/channels/manual", "adapter.ts"));')).toContain(
    "kit/packs/channels/manual/adapter.ts",
  );
  expect(ch('import { items } from "./kit/packs/channels/sparkle/feed.js";')).toContain(
    "kit/packs/channels/sparkle/feed.ts",
  );
  expect(
    ch(
      'const kit = resolve(import.meta.dir, "../kit");\nawait import(join(kit, "packs", "channels", "sparkle", "feed.ts"));',
    ),
  ).toContain("kit/packs/channels/sparkle/feed.ts");
  expect(ch('P="$PWD/kit/packs"\nbun "$P/channels/sparkle/feed.ts"')).toContain("kit/packs/channels/sparkle/feed.ts");
  expect(
    ch(
      'const kit = "kit";\nconst { items } = await import(resolve(kit, "packs", "channels", "sparkle", "adapter.ts"));',
    ),
  ).toContain("kit/packs/channels/sparkle/adapter.ts");
  expect(
    ch('const adapter = "packs/channels/sparkle/adapter.ts";\nconst { items } = await import(`../kit/${adapter}`);'),
  ).toContain("kit/packs/channels/sparkle/adapter.ts");
  // an adapter imported through a template-literal Kit root stays real (a stub throws on import)
  expect(
    ch(
      'const kit = `${process.cwd()}/kit`;\nconst { items } = await import(join(kit, "packs", "channels", "sparkle", "adapter.ts"));',
    ),
  ).toContain("kit/packs/channels/sparkle/adapter.ts");
  expect(ch("bun kit/core/cli/src/main.ts channel play publish --dir .").filter((f) => RUN_CLI.test(f))).toEqual([]);
  expect(ro("cd kit/core/rollout && bun release-targets-cli.ts wrap -- true")).toBeGreaterThan(0);
  expect(ro('ROLLOUT=kit/core/rollout\nbun "$ROLLOUT"/release-targets-cli.ts wrap -- true')).toBeGreaterThan(0);
  expect(ro('CORE=kit/core\nbun "$CORE/rollout/release-targets-cli.ts" wrap -- true')).toBeGreaterThan(0);
  expect(ch('KIT=./kit\nbun "$KIT/packs/channels/$A/adapter.ts" status')).toContain(
    "kit/packs/channels/manual/adapter.ts",
  );
  expect(
    ch('const kit = join(process.cwd(), "kit");\njoin(kit, "packs", "channels", "manual", "adapter.ts");'),
  ).toContain("kit/packs/channels/manual/adapter.ts");
  expect(ro("bun kit/core/config/bin/kit.ts kit/core/rollout/release-targets-cli.ts wrap -- true")).toBe(0);
  expect(ro('const inputs = ["kit/core/rollout/**"]; import { x } from "./kit/core/rollout/src/index.ts";')).toBe(0);
});

test("pending: a file listed again keeps the earlier still-open change ids", () => {
  const prior = { from: "a", to: "b", changes: [{ id: "A" }], files: [{ path: "x.ts", changes: ["A"] }], managed: [] };
  const next = { from: "b", to: "c", changes: [{ id: "B" }], files: [{ path: "x.ts", changes: ["B"] }], managed: [] };
  expect(mergePending(prior, next, new Set()).files).toEqual([{ path: "x.ts", changes: ["B", "A"] }]);
  expect(mergePending(prior, next, new Set(["A"])).files).toEqual([{ path: "x.ts", changes: ["B"] }]);
});

test("thin: a customized adapter that imports a sibling the pristine one does not keeps the channels copy", () => {
  const kit = loadKit(join(import.meta.dir, "../.."));
  if (!kit.installable.channels) return;
  const dir = mkdtempSync(join(tmpdir(), "kit-custom-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "package.json"), "{}");
  const rel = "kit/packs/channels/manual/adapter.ts";
  const pristine = moduleFiles(kit, "channels").find((f) => f.rel === rel);
  if (!pristine) return;
  mkdirSync(join(dir, "kit/packs/channels/manual"), { recursive: true });
  // formatter-only change: no new import, the copy still trims
  writeFileSync(join(dir, rel), `${readFileSync(pristine.abs, "utf8")}\n`);
  mkdirSync(join(dir, ".kit"));
  writeFileSync(join(dir, ".kit/manifest.json"), JSON.stringify({ modules: { channels: { files: { [rel]: "x" } } } }));
  spawnSync("git", ["add", "-A"], { cwd: dir });
  expect(
    vendoredFiles(kit, "channels", "sdk", packageUses(kit, dir, ["channels"]))
      .filter(realFile)
      .filter((f) => RUN_CLI.test(f.rel)).length,
  ).toBe(0);
  writeFileSync(join(dir, rel), `import { EXIT } from "../common.ts";\n${readFileSync(pristine.abs, "utf8")}`);
  expect(
    vendoredFiles(kit, "channels", "sdk", packageUses(kit, dir, ["channels"]))
      .filter(realFile)
      .filter((f) => RUN_CLI.test(f.rel)).length,
  ).toBeGreaterThan(0);
  rmSync(dir, { recursive: true, force: true });
});

test("thin: a command the copy leaves out is a stub that runs the pinned revision (rollout) or `kit channel` (adapters)", () => {
  const kit = loadKit(join(import.meta.dir, "../.."));
  if (!kit.installable.channels || !kit.modules.includes("rollout")) return;
  const dir = mkdtempSync(join(tmpdir(), "kit-cmd-stubs-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "package.json"), "{}");
  spawnSync("git", ["add", "-A"], { cwd: dir });
  const uses = packageUses(kit, dir, ["rollout", "channels"]);
  const ro = vendoredFiles(kit, "rollout", "sdk", uses).filter((f) => RUN_CLI.test(f.rel));
  const ch = vendoredFiles(kit, "channels", "sdk", uses).filter((f) => RUN_CLI.test(f.rel));
  expect(ro.length).toBeGreaterThan(0);
  expect(ro.every((f) => !realFile(f))).toBe(true);
  const slots = readFileSync(ro.find((f) => f.rel.endsWith("/slots-cli.ts"))?.abs as string, "utf8");
  expect(slots).toContain('forward("kit/core/rollout/slots-cli.ts", process.argv.slice(2), false, true)');
  const play = readFileSync(ch.find((f) => f.rel === "kit/packs/channels/play/adapter.ts")?.abs as string, "utf8");
  expect(play).toContain('import { forward } from "../../../core/config/bin/kit.ts"');
  expect(play).toContain(
    'forward("kit/core/cli/src/main.ts", ["channel", "play", ...process.argv.slice(2)], false, true)',
  );
  expect(ch.every((f) => f.rel.endsWith("/adapter.ts"))).toBe(true);
  rmSync(dir, { recursive: true, force: true });
});

test("thin: a stubbed command's library imports stay (release-result writer reached by a computed path)", () => {
  const kit = loadKit(join(import.meta.dir, "../.."));
  if (!kit.modules.includes("rollout")) return;
  const dir = mkdtempSync(join(tmpdir(), "kit-lib-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "package.json"), "{}");
  spawnSync("git", ["add", "-A"], { cwd: dir });
  const files = vendoredFiles(kit, "rollout", "sdk", packageUses(kit, dir, ["rollout"]));
  const real = files.filter(realFile).map((f) => f.rel);
  expect(real).toContain("kit/core/rollout/src/release-result.ts");
  expect(real).toContain("kit/core/rollout/src/slots.ts");
  expect(files.filter((f) => RUN_CLI.test(f.rel)).every((f) => !realFile(f))).toBe(true);
  rmSync(dir, { recursive: true, force: true });
});

test("the pinned contract accepts exactly the stub the CLI writes (one text in both places)", () => {
  for (const rel of ["kit/core/rollout/slots-cli.ts", "kit/core/rollout/cli.ts", "kit/packs/channels/play/adapter.ts"])
    expect(contractStub(rel)).toBe(commandStubText(rel));
});

test("pending: a legacy file and a manifest list that differ are merged, not dropped", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-pending5-"));
  mkdirSync(join(dir, ".kit"), { recursive: true });
  const legacy = { from: "a", to: "b", changes: [], files: [{ path: "compose.ts", changes: [] }], managed: [] };
  writeFileSync(join(dir, ".kit/update-pending.json"), JSON.stringify(legacy));
  const m = {
    schema: 1,
    kit: { version: "0.2.0", upstream: "x", tagPrefix: "kit@", commit: "c" },
    product: { id: "p", name: "P" },
    modules: {},
    platforms: {},
    changes: {
      applied: [],
      skipped: {},
      pending: { from: "b", to: "c", changes: [], files: [{ path: "health.ts", changes: [] }], managed: [] },
    },
  } as unknown as Manifest;
  saveManifest(dir, m);
  const saved = JSON.parse(readFileSync(join(dir, ".kit/manifest.json"), "utf8"));
  expect(saved.changes.pending.files.map((f: { path: string }) => f.path).sort()).toEqual(["compose.ts", "health.ts"]);
  expect(existsSync(join(dir, ".kit/update-pending.json"))).toBe(false);
  rmSync(dir, { recursive: true, force: true });
});

test("vendor sdk: a direct run of an entry stub from a subdirectory, a repo-root variable or another bun binary", () => {
  const entries = new Set(["kit/core/cli/src/main.ts"]);
  for (const line of [
    "KIT_RESULT='' /opt/homebrew/bin/bun ../../kit/core/cli/src/main.ts channel app-store publish --dir ../..",
    '"$BUN" ../../kit/core/cli/src/main.ts channel app-store publish --dir ../..',
    'adapter() { bun "$(git rev-parse --show-toplevel)/kit/core/cli/src/main.ts" channel "$1" "${@:2}"; }',
    'bun "$ROOT/kit/core/cli/src/main.ts" channel play status',
    '"/opt/homebrew/bin/bun" ../../kit/core/cli/src/main.ts channel play status',
    '"$BUN" run ../../kit/core/cli/src/main.ts channel play status',
  ])
    expect(goneRefs("r.sh", line, entries)).toEqual([]);
  // an ignore glob excluding kit/packs names nothing to read
  expect(goneRefs("biome.json", '"includes": ["**", "!kit/core", "!kit/packs", "!.kit"]', entries)).toEqual([]);
  // a non-entry file stays a refusal whatever the prefix
  expect(goneRefs("r.sh", "bun ../../kit/core/cli/src/thin.ts", entries).length).toBe(1);
});
