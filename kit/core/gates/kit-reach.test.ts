// Per-module pass keys: which Kit files a gate step reaches (kit-reach.ts) and what re-keys it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { selectedSteps } from "../cli/src/commands/gate.ts";
import { sharedPassKey, stepKey, touches } from "./src/cache.ts";
import { kitKeyFiles, kitReach } from "./src/kit-reach.ts";

let root: string;
let n = 0;
const put = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  // a new length each write: fileHash memoises by size and mtime
  writeFileSync(join(root, path), `${text}\n${" ".repeat(n++)}\n`);
};
const tree: Record<string, string> = {
  ".kit/manifest.json": JSON.stringify({
    kit: { commit: "a1", vendor: "sdk" },
    modules: { watch: {}, "watch/js": {} },
  }),
  "kit.config.ts": 'import { defineConfig } from "./kit/core/config/src/index.ts";\nexport default defineConfig({});',
  "package.json": JSON.stringify({ scripts: { kit: "bun kit/core/config/bin/kit.ts kit/core/cli/src/main.ts" } }),
  "bun.lock": '{ "workspaces": { "kit/core/cashbook": {}, "kit/core/watch/js": {} } }',
  "apps/web/package.json": JSON.stringify({
    dependencies: { "@kit/watch": "workspace:*" },
    scripts: { build: "bun build.ts", release: "bun ../../kit/core/cli/src/main.ts release" },
  }),
  "apps/web/src/app.ts": 'import { track } from "@kit/watch/browser";\n// see kit/core/cashbook/README for money\n',
  "apps/web/build.ts": "export {};",
  "apps/web/tsconfig.json": '{ "extends": "../../kit/core/config/tsconfig.base.json", "include": ["src"] }',
  "apps/web/src/mail.tsx": 'export const sample = "deploy with kit-release";',
  "kit/core/config/tsconfig.base.json": '{ "compilerOptions": { "strict": true } }',
  "apps/web/NOTES.md": "uses kit/core/cashbook/src/index.ts",
  "apps/ops/deploy.sh": "#!/bin/sh\n# kit/core/cashbook is not used here\nbun kit/core/cli/src/main.ts deploy\n",
  "apps/ios/project.yml": "packages:\n  KitWatch:\n    path: ../../kit/core/watch/swift\n",
  "kit/core/config/src/index.ts": "export const defineConfig = (c: object) => c;",
  "kit/core/config/src/environment.ts": "export const env = 1;",
  "kit/core/config/bin/kit.ts": "export function forward() {}",
  "kit/core/cli/src/main.ts":
    '// Kit thin vendoring (kit.vendor "sdk"): runs this file.\nimport { forward } from "../../config/bin/kit.ts";\nforward();',
  "kit/core/watch/js/package.json": JSON.stringify({
    name: "@kit/watch",
    exports: { "./browser": "./kit/browser.ts", ".": "./src/index.ts" },
  }),
  "kit/core/watch/js/kit/browser.ts":
    'import { env } from "../../../config/src/environment.ts";\nexport const track = env;',
  "kit/core/watch/js/src/index.ts": "export const server = 1;",
  "kit/core/watch/js/kit/events.json": "[]",
  "kit/core/watch/js/contract.test.ts":
    'import { test } from "bun:test";\nimport "./kit/browser.ts";\ntest("x", () => {});',
  "kit/core/watch/swift/Package.swift": "// swift-tools-version:5.9",
  "kit/core/watch/swift/Sources/Watch.swift": "struct Watch {}",
  "kit/core/watch/core-events.json": "[]",
  "kit/core/cashbook/src/index.ts": "export const spend = 1;",
  "kit/core/cashbook/src/lazy.ts": "export const load = (p: string) => import(p);",
  "kit/core/cashbook/src/other.ts": "export const other = 1;",
  "kit/core/cashbook/README.md": "money",
};
const files = () => Object.keys(tree).sort();
const web = { run: "bun run build", cwd: "apps/web", inputs: ["apps/web/**", "kit.config.ts", "bun.lock"] };
const ios = { run: "xcodebuild test", cwd: "apps/ios", inputs: ["apps/ios/**"] };
const ops = { run: "sh deploy.sh", cwd: "apps/ops", inputs: ["apps/ops/**"] };
const contract = { run: "bun test ./kit/core/watch/js/contract.test.ts", cwd: ".", inputs: ["kit/core/watch/js/**"] };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "kit-reach-"));
  for (const [f, t] of Object.entries(tree)) put(f, t);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("kit reach", () => {
  test("a product step reaches the package exports it imports and their imports, not the rest of the Kit", () => {
    const r = kitReach(root, web, files());
    expect(r.modules).toEqual(["kit/core/config", "kit/core/watch/js"]);
    expect(r.pin).toBe(false);
    const keys = kitKeyFiles(root, web, files());
    expect(keys).toContain("kit/core/watch/js/kit/browser.ts");
    expect(keys).toContain("kit/core/config/src/environment.ts");
    // the package.json of an imported or declared package and data next to a reached file count; unreached code
    // (the package's other entry points) does not
    expect(keys).toContain("kit/core/watch/js/package.json");
    expect(keys).not.toContain("kit/core/watch/js/src/index.ts");
    expect(keys).toContain("kit/core/watch/js/kit/events.json");
    expect(keys).not.toContain("kit/core/watch/js/contract.test.ts");
    // kit.config.ts as an input keys the step but is no read (its imports do not count); lockfiles and prose neither
    expect(keys).not.toContain("kit/core/config/src/index.ts");
    expect(keys.some((f) => f.startsWith("kit/core/cashbook/"))).toBe(false);
    expect(keys).not.toContain(".kit/manifest.json");
    // a tsconfig `extends` target is one file, not its whole directory (the forwarder next to it is not reached)
    expect(keys).toContain("kit/core/config/tsconfig.base.json");
    expect(keys).not.toContain("kit/core/config/bin/kit.ts");
  });

  test("native projects reach a Kit directory by path; comments are no reference", () => {
    expect(kitReach(root, ios, files()).modules).toEqual(["kit/core/watch"]);
    expect(kitKeyFiles(root, ios, files())).toContain("kit/core/watch/swift/Sources/Watch.swift");
    const r = kitReach(root, ops, files());
    expect(r.modules).toEqual(["kit/core/cli", "kit/core/config"]);
  });

  test("a step that runs a thin-vendoring stub runs pinned code: the manifest keys it", () => {
    const r = kitReach(root, ops, files());
    expect(r.pin).toBe(true);
    expect(kitKeyFiles(root, ops, files())).toContain(".kit/manifest.json");
    // a package script the command does not run does not count (apps/web `release`)
    expect(kitReach(root, web, files()).pin).toBe(false);
    const viaScript = { ...web, run: "bun run release" };
    expect(kitReach(root, viaScript, files()).pin).toBe(true);
  });

  test("a non-literal dynamic import in a Kit file reaches its whole module", () => {
    const lazy = { run: "bun test", cwd: ".", inputs: ["kit/core/cashbook/src/lazy.ts"] };
    expect(kitKeyFiles(root, lazy, files())).toContain("kit/core/cashbook/src/other.ts");
  });

  test("keys move only with what a step reaches; affected selection follows the same files", () => {
    const keyOf = (s: typeof web) => stepKey(root, s, files());
    const before = { web: keyOf(web), ios: keyOf(ios), ops: keyOf(ops) };
    put("kit/core/cashbook/src/index.ts", "export const spend = 2;");
    put("kit/core/watch/js/contract.test.ts", tree["kit/core/watch/js/contract.test.ts"] ?? "");
    put("kit/core/watch/js/src/index.ts", "export const server = 2;");
    expect({ web: keyOf(web), ios: keyOf(ios), ops: keyOf(ops) }).toEqual(before);
    put(".kit/manifest.json", tree[".kit/manifest.json"]?.replace("a1", "b2") ?? "");
    expect([keyOf(web), keyOf(ios)]).toEqual([before.web, before.ios]);
    expect(keyOf(ops)).not.toBe(before.ops);
    put("kit/core/config/src/environment.ts", "export const env = 2;");
    expect(keyOf(web)).not.toBe(before.web);
    expect(keyOf(ios)).toBe(before.ios);
    const steps = [web, ios, ops].map((s, i) => ({
      ...s,
      id: ["web", "ios", "ops"][i] as string,
      from: "full" as const,
    }));
    const ids = (changed: string[]) => selectedSteps(steps, changed, root, files()).map((s) => s.id);
    expect(ids(["kit/core/config/src/environment.ts"])).toEqual(["web"]);
    expect(ids(["kit/core/watch/swift/Sources/Watch.swift"])).toEqual(["ios"]);
    expect(ids([".kit/manifest.json"])).toEqual(["ops"]);
    expect(ids(["kit/core/cashbook/src/index.ts"])).toEqual([]);
    expect(ids(["bun.lock"])).toEqual(["web", "ios", "ops"]);
    // a deleted Kit file (not in the tree any more) could have been read by any step
    expect(touches(root, web, files(), ["kit/core/cashbook/src/gone.ts"])).toBe(true);
    expect(touches(root, ios, files(), ["kit/core/cashbook/src/gone.ts"])).toBe(true);
    expect(touches(root, ios, files(), ["kit/core/cashbook/README.md"])).toBe(false);
  });

  test("a pure Kit module test is shared across products only on byte-identical module files", () => {
    const prev = process.env.KIT_GATE_SHARED_PASSES;
    process.env.KIT_GATE_SHARED_PASSES = join(root, "shared");
    try {
      const a = sharedPassKey(root, contract, files());
      expect(a).not.toBeNull();
      expect(sharedPassKey(root, web, files())).toBeNull(); // product inputs: never shared
      expect(sharedPassKey(root, { ...contract, cwd: "apps/web" }, files())).toBeNull();
      put(
        "kit/core/watch/js/kit/browser.ts",
        'import { env } from "../../../config/src/environment.ts";\nexport const track = 3;',
      );
      expect(sharedPassKey(root, contract, files())?.key).not.toBe(a?.key);
      // a test that imports a package from node_modules depends on the product's lockfile: not shared
      put(
        "kit/core/watch/js/contract.test.ts",
        'import { test } from "bun:test";\nimport z from "zod";\ntest("x", () => {});',
      );
      expect(sharedPassKey(root, contract, [...files()])).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.KIT_GATE_SHARED_PASSES;
      else process.env.KIT_GATE_SHARED_PASSES = prev;
    }
  });
  test("TypeScript `.js` specifiers, package manifests, joined segments, computed imports and manifest reads", () => {
    put("kit/core/security/src/a.ts", 'export { b } from "./b.js";');
    put("kit/core/security/src/b.ts", "export const b = 1;");
    put("kit/core/security/src/b.d.ts", "export declare const b: number;");
    put("kit/core/security/check.sh", "true");
    put("kit/core/ai/src/plugins.ts", "export const load = (n: string) => import(`./plugins/${n}.ts`);");
    put("kit/core/ai/src/plugins/x.ts", "export const x = 1;");
    put(
      "kit/core/site/src/id.ts",
      'import { readFileSync } from "node:fs";\nexport const id = readFileSync(".kit/manifest.json", "utf8");',
    );
    put("apps/sec/a.ts", 'import "../../kit/core/security/src/a.ts";');
    put(
      "apps/sec/run.ts",
      'import { join } from "node:path";\nexport const f = join(process.cwd(), "kit", "core", "security", "check.sh");',
    );
    put("apps/sec/dyn.ts", 'const dir = "kit";\nexport const load = (p: string) => import(`../../${dir}/${p}`);');
    put("apps/sec/ai.ts", 'import "../../kit/core/ai/src/plugins.ts";');
    put("apps/sec/site.ts", 'import "../../kit/core/site/src/id.ts";');
    put("apps/sh/build.sh", "#!/bin/sh\n. ./common.sh\n");
    put("apps/sh/common.sh", "#!/bin/sh\nbun ../../kit/core/cashbook/src/index.ts\n");
    const f = files()
      .concat([
        "kit/core/security/src/a.ts",
        "kit/core/security/src/b.ts",
        "kit/core/security/src/b.d.ts",
        "kit/core/security/check.sh",
        "kit/core/ai/src/plugins.ts",
        "kit/core/ai/src/plugins/x.ts",
        "kit/core/site/src/id.ts",
        "apps/sec/a.ts",
        "apps/sec/run.ts",
        "apps/sec/dyn.ts",
        "apps/sec/ai.ts",
        "apps/sec/site.ts",
        "apps/sh/build.sh",
        "apps/sh/common.sh",
      ])
      .sort();
    const keys = (inputs: string[], run = "bun test", cwd = ".") => kitKeyFiles(root, { run, cwd, inputs }, f);
    expect(keys(["apps/sec/a.ts"])).toEqual(
      expect.arrayContaining(["kit/core/security/src/b.ts", "kit/core/security/src/b.d.ts"]),
    );
    expect(keys(["apps/sec/run.ts"])).toContain("kit/core/security/check.sh");
    expect(keys(["apps/sec/ai.ts"])).toContain("kit/core/ai/src/plugins/x.ts");
    expect(keys(["apps/sec/site.ts"])).toContain(".kit/manifest.json");
    // a computed import that may leave the product's directory: the whole Kit (and the pin)
    const dyn = keys(["apps/sec/dyn.ts"]);
    expect(dyn).toEqual(expect.arrayContaining(["kit/core/cashbook/src/other.ts", ".kit/manifest.json"]));
    // a script that sources another product script outside the step's inputs: followed
    expect(keys(["apps/sh/build.sh"], "sh build.sh", "apps/sh")).toContain("kit/core/cashbook/src/index.ts");
    // `bun --cwd <dir> run <script>` reads that directory's package.json
    expect(
      kitReach(root, { run: "bun --cwd apps/web run release", cwd: ".", inputs: ["apps/web/src/**"] }, f).pin,
    ).toBe(true);
  });

  test("a file rewritten during a run (same file list) is read again", () => {
    const list = files();
    const step = { run: "bun test", cwd: ".", inputs: ["apps/web/build.ts"] };
    expect(kitKeyFiles(root, step, list).some((x) => x.startsWith("kit/core/cashbook/"))).toBe(false);
    put("apps/web/build.ts", 'import "../../kit/core/cashbook/src/index.ts";');
    expect(kitKeyFiles(root, step, list)).toContain("kit/core/cashbook/src/index.ts");
    put("apps/web/build.ts", "export {};");
  });
  test("round 2: concatenated imports, cwd-relative sources, command manifest reads, thin contract tests, Kit roots", () => {
    put("kit/core/email/src/load.ts", 'export const load = (n: string) => import("./tpl/" + n + ".ts");');
    put("kit/core/email/src/tpl/welcome.ts", "export const w = 1;");
    put("apps/mail/a.ts", 'import "../../kit/core/email/src/load.ts";');
    put("ops/build.sh", "#!/bin/sh\nsource ops/common.sh\n");
    put("ops/common.sh", "#!/bin/sh\nbun kit/core/email/src/tpl/welcome.ts\n");
    put("ops/gen.sh", "#!/bin/sh\nbun run generate\n");
    put(
      "ops/package.json",
      JSON.stringify({ scripts: { build: "sh gen.sh", generate: "bun ../kit/core/email/src/load.ts" } }),
    );
    put("ops/root.sh", '#!/bin/sh\nKIT_ROOT=kit/core\nsh "$KIT_ROOT/security/check.sh"\n');
    const f = files()
      .concat(["kit/core/email/src/load.ts", "kit/core/email/src/tpl/welcome.ts", "apps/mail/a.ts", "ops/build.sh"])
      .concat(["ops/common.sh", "ops/root.sh", "kit/core/security/check.sh", "ops/gen.sh", "ops/package.json"])
      .sort();
    put("kit/core/security/check.sh", "true");
    const keys = (inputs: string[], run = "bun test", cwd = ".") => kitKeyFiles(root, { run, cwd, inputs }, f);
    expect(keys(["apps/mail/a.ts"])).toContain("kit/core/email/src/tpl/welcome.ts");
    expect(keys(["ops/build.sh"], "sh ops/build.sh")).toContain("kit/core/email/src/tpl/welcome.ts");
    expect(keys(["ops/root.sh"], "sh ops/root.sh")).toContain("kit/core/security/check.sh");
    // a reached script that runs a package script: followed (`bun run build` -> `sh gen.sh` -> `bun run generate`)
    expect(keys(["ops/gen.sh"], "bun run build", "ops")).toContain("kit/core/email/src/load.ts");
    // a path alias over a directory (`dir/*`) is the whole directory, not its index
    put("tsconfig.paths.json", '{ "compilerOptions": { "paths": { "@x/*": ["./kit/core/email/src/tpl/*"] } } }');
    put("kit/core/email/src/tpl/index.ts", "export {};");
    const withIndex = [...f, "tsconfig.paths.json", "kit/core/email/src/tpl/index.ts"].sort();
    expect(kitKeyFiles(root, { run: "tsc", cwd: ".", inputs: ["tsconfig.paths.json"] }, withIndex)).toContain(
      "kit/core/email/src/tpl/welcome.ts",
    );
    expect(keys(["apps/web/src/**"], "cat .kit/manifest.json")).toContain(".kit/manifest.json");
    // a thin copy without the module's contract test runs the pinned one: the pin keys it
    const thin = { run: "bun test ./kit/core/billing/contract.test.ts", cwd: ".", inputs: ["kit/core/billing/**"] };
    expect(kitReach(root, thin, f).pin).toBe(true);
  });
  test("round 4: workspace scripts by --cwd, inherited tsconfig aliases, package import maps", () => {
    put("package.json", JSON.stringify({ scripts: { web: "bun run --cwd apps/w2 build" } }));
    put("apps/w2/package.json", JSON.stringify({ scripts: { build: "bun ../../kit/core/cashbook/src/other.ts" } }));
    put("tsconfig.base.json", '{ "compilerOptions": { "paths": { "@shared/*": ["./kit/core/cashbook/src/*"] } } }');
    put("apps/w3/tsconfig.json", '{ "extends": "../../tsconfig.base.json" }');
    put("apps/w3/a.ts", 'import { spend } from "@shared/index";');
    put("apps/w4/package.json", JSON.stringify({ imports: { "#cash/*": "../../kit/core/cashbook/src/*.ts" } }));
    put("apps/w4/a.ts", 'import { spend } from "#cash/index";');
    const f = files()
      .concat(["apps/w2/package.json", "tsconfig.base.json", "apps/w3/tsconfig.json", "apps/w3/a.ts"])
      .concat(["apps/w4/package.json", "apps/w4/a.ts"])
      .sort();
    const keys = (inputs: string[], run = "bun test", cwd = ".") => kitKeyFiles(root, { run, cwd, inputs }, f);
    expect(keys(["apps/w2/**"], "bun run web")).toContain("kit/core/cashbook/src/other.ts");
    expect(keys(["apps/w3/**"], "tsc -p .", "apps/w3")).toContain("kit/core/cashbook/src/other.ts");
    expect(keys(["apps/w4/**"], "bun test", "apps/w4")).toContain("kit/core/cashbook/src/other.ts");
    put("package.json", tree["package.json"] ?? "");
  });
  test("round 5: shell wrappers running another package's scripts, array and extensionless extends", () => {
    put("apps/w5/build.sh", "#!/bin/sh\nbun run --cwd apps/w2 build\n");
    put("apps/w2/package.json", JSON.stringify({ scripts: { build: "bun ../../kit/core/cashbook/src/other.ts" } }));
    put("tsconfig.base.json", '{ "compilerOptions": { "paths": { "@shared/*": ["./kit/core/cashbook/src/*"] } } }');
    put("apps/w6/tsconfig.json", '{ "extends": ["../../tsconfig.base"] }');
    const f = files()
      .concat(["apps/w5/build.sh", "apps/w2/package.json", "tsconfig.base.json", "apps/w6/tsconfig.json"])
      .sort();
    const keys = (inputs: string[], run: string, cwd = ".") => kitKeyFiles(root, { run, cwd, inputs }, f);
    expect(keys(["apps/w5/**"], "sh apps/w5/build.sh")).toContain("kit/core/cashbook/src/other.ts");
    expect(keys(["apps/w6/**"], "tsc -p .", "apps/w6")).toContain("kit/core/cashbook/src/other.ts");
  });
});
