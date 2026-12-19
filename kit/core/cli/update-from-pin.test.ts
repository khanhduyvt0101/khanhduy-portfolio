// Modules from the pin (`kit.fromPin`, host/cli/src/from-pin.ts) and the installable packages kit-release builds for
// a revision (host/host-tools/kit-release/packages.ts).
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stepKey } from "../gates/src/cache.ts";
import { fileHash, listFiles } from "../gates/src/files.ts";
import { kitReach } from "../gates/src/kit-reach.ts";
import { pinnedContract } from "../gates/src/run.ts";
import { mirrorManifest, packageClosure, packageFiles, writePackages } from "../host-tools/kit-release/packages.ts";
import {
  PIN_LINK,
  pinLinkProblem,
  pinnedPackages,
  pinPathProblems,
  pinPeers,
  pinTarget,
  rewritePinDeps,
  validFromPin,
  writePinLink,
} from "./src/from-pin.ts";
import { hashFile } from "./src/fsx.ts";
import { loadKit } from "./src/kitsource.ts";
import { type Manifest, manifestErrors } from "./src/manifest.ts";
import { buildPlan } from "./src/plan.ts";
import { relativeImportsInto, trimmedRefs, vendoredFiles } from "./src/thin.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-from-pin-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const put = (root: string, rel: string, text: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const git = (dir: string, ...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });

/** A small Kit: watch/js (a package reaching config by a relative path), mobile/ios (native), config, gates. */
function fixtureKit(name: string): string {
  const kit = join(tmp, name);
  put(
    kit,
    "kit.json",
    JSON.stringify({
      schema: 1,
      name: "kit",
      version: "1.0.0",
      modules: ["config", "gates", "watch/js", "mobile/ios"],
    }),
  );
  put(kit, "core/config/src/environment.ts", 'export const env = "production";\n');
  put(
    kit,
    "core/watch/js/package.json",
    `${JSON.stringify({
      name: "@kit/watch",
      private: true,
      type: "module",
      exports: { "./kit/worker": "./kit/worker.ts", "./browser": { types: "./types/b.d.ts", default: "./src/b.ts" } },
      dependencies: { "web-vitals": "6.2.3" },
      devDependencies: { "@types/react": "19" },
      scripts: { test: "bun test" },
    })}\n`,
  );
  put(
    kit,
    "core/watch/js/kit/worker.ts",
    'import { env } from "../../../config/src/environment.ts";\nexport const w = env;\n',
  );
  put(kit, "core/watch/js/src/b.ts", 'import type { X } from "./types.ts";\nexport const b: X = 1;\n');
  put(kit, "core/watch/js/src/types.ts", "export type X = number;\n");
  put(kit, "core/watch/js/types/b.d.ts", "export declare const b: number;\n");
  put(kit, "core/watch/js/contract.test.ts", 'import { test } from "bun:test";\ntest("c", () => {});\n');
  put(kit, "core/watch/js/README.md", "# watch\n");
  put(kit, "core/mobile/ios/Package.swift", "// swift-tools-version: 6.0\n");
  put(kit, "core/mobile/ios/Sources/KitBilling/Billing.swift", "public struct Billing {}\n");
  put(kit, "core/gates/src/run.ts", "export const run = 1;\n");
  git(kit, "init", "-q");
  git(kit, "add", "-A");
  git(kit, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "kit");
  return kit;
}

test("packages: a package mirrors the tree (own non-test files + what they import), paths prefixed", () => {
  const kit = fixtureKit("kit-pkgs");
  expect(packageFiles(kit, "core/watch/js")).toEqual([
    "core/config/src/environment.ts",
    "core/watch/js/kit/worker.ts",
    "core/watch/js/package.json",
    "core/watch/js/src/b.ts",
    "core/watch/js/src/types.ts",
    "core/watch/js/types/b.d.ts",
  ]);
  const pkg = JSON.parse(readFileSync(join(kit, "core/watch/js/package.json"), "utf8"));
  expect(mirrorManifest(pkg, "core/watch/js")).toEqual({
    name: "@kit/watch",
    private: true,
    type: "module",
    exports: {
      "./kit/worker": "./core/watch/js/kit/worker.ts",
      "./browser": { types: "./core/watch/js/types/b.d.ts", default: "./core/watch/js/src/b.ts" },
    },
    dependencies: { "web-vitals": "6.2.3" },
  });
  expect(writePackages(kit)).toEqual(["@kit/watch"]);
  const out = join(kit, "packages/@kit/watch");
  expect(readFileSync(join(out, "core/config/src/environment.ts"), "utf8")).toContain("production");
  expect(existsSync(join(out, "core/watch/js/contract.test.ts"))).toBe(false);
  // deterministic: a second run writes the same bytes
  const first = hashFile(join(out, "package.json"));
  writePackages(kit);
  expect(hashFile(join(out, "package.json"))).toBe(first);
});

test("packages: runtime and declaration files of an import come along; a missing import fails; Kit imports are peers", () => {
  const kit = fixtureKit("kit-closure");
  put(kit, "core/other/package.json", JSON.stringify({ name: "@kit/other", exports: { ".": "./i.mjs" } }));
  put(
    kit,
    "core/other/i.mjs",
    'export { a } from "../shared/a.mjs";\nexport { b } from "../shared/b.js";\nimport "@kit/watch/kit/worker";\n',
  );
  put(kit, "core/shared/a.mts", "export const a = 1;\n");
  put(kit, "core/shared/b.js", "export const b = 1;\n");
  put(kit, "core/shared/b.d.ts", "export declare const b: number;\n");
  const c = packageClosure(kit, "core/other", "@kit/other");
  expect(c.files).toEqual([
    "core/other/i.mjs",
    "core/other/package.json",
    "core/shared/a.mts",
    "core/shared/b.d.ts",
    "core/shared/b.js",
  ]);
  expect(c.peers).toEqual(["@kit/watch"]);
  writePackages(kit);
  expect(JSON.parse(readFileSync(join(kit, "packages/@kit/other/package.json"), "utf8")).peerDependencies).toEqual({
    "@kit/watch": "*",
  });
  put(kit, "core/other/j.ts", 'import { gone } from "./gone.ts";\nexport const j = gone;\n');
  expect(() => packageClosure(kit, "core/other", "@kit/other")).toThrow(/core\/other\/j.ts -> .\/gone.ts/);
});

test("packages: a product installs one from the pin link and its cross-module import resolves", () => {
  const kit = fixtureKit("kit-install");
  writePackages(kit);
  const product = join(tmp, "product-install");
  put(product, "package.json", JSON.stringify({ name: "p", private: true, workspaces: ["web"] }));
  put(
    product,
    "web/package.json",
    JSON.stringify({ name: "web", dependencies: { "@kit/watch": "file:../.kit/pin/packages/@kit/watch" } }),
  );
  put(product, "web/a.ts", 'import { w } from "@kit/watch/kit/worker";\nconsole.log(w);\n');
  mkdirSync(join(product, ".kit"), { recursive: true });
  symlinkSync(kit, join(product, PIN_LINK));
  // offline: the fixture package's own dependency is dropped (the install would fetch it)
  const pj = join(kit, "packages/@kit/watch/package.json");
  writeFileSync(pj, JSON.stringify({ ...JSON.parse(readFileSync(pj, "utf8")), dependencies: {} }));
  const inst = spawnSync("bun", ["install"], { cwd: product, encoding: "utf8" });
  expect(inst.status).toBe(0);
  const run = spawnSync("bun", ["web/a.ts"], { cwd: product, encoding: "utf8" });
  expect(run.stdout.trim()).toBe("production");
});

const manifestOf = (kitDir: string, fromPin?: string[]) => {
  const h = (s: string) => hashFile(join(kitDir, s)) ?? "";
  return {
    schema: 1,
    kind: "product",
    kit: {
      version: "1.0.0",
      upstream: kitDir,
      tagPrefix: "kit@",
      commit: "c".repeat(40),
      vendor: "sdk",
      ...(fromPin ? { fromPin } : {}),
    },
    product: { id: "demo", name: "Demo" },
    modules: {
      "watch/js": {
        version: "1.0.0",
        files: {
          "kit/core/watch/js/kit/worker.ts": h("core/watch/js/kit/worker.ts"),
          "kit/core/watch/js/package.json": h("core/watch/js/package.json"),
        },
      },
      "mobile/ios": {
        version: "1.0.0",
        files: { "kit/core/mobile/ios/Package.swift": h("core/mobile/ios/Package.swift") },
      },
    },
    platforms: {},
    changes: { applied: [], skipped: {} },
  } as unknown as Manifest;
};

test("from-pin: the module's copy goes (pristine files removed), other modules are untouched", () => {
  const kitDir = fixtureKit("kit-plan");
  const kit = loadKit(kitDir);
  expect(vendoredFiles(kit, "watch/js", "sdk", undefined, ["watch/js"])).toEqual([]);
  expect(vendoredFiles(kit, "watch/js", undefined, undefined, ["watch/js"]).length).toBeGreaterThan(0);
  const product = join(tmp, "product-plan");
  put(product, "kit/core/watch/js/kit/worker.ts", readFileSync(join(kitDir, "core/watch/js/kit/worker.ts"), "utf8"));
  put(product, "kit/core/watch/js/package.json", readFileSync(join(kitDir, "core/watch/js/package.json"), "utf8"));
  put(product, "kit/core/mobile/ios/Package.swift", "// mine\n");
  git(product, "init", "-q");
  const act = (m: Manifest) =>
    Object.fromEntries(
      buildPlan(product, m, kit)
        .files.filter((f) => f.module === "watch/js" || f.module === "mobile/ios")
        .map((f) => [f.path, f.action]),
    );
  const pinned = act(manifestOf(kitDir, ["watch/js", "mobile/ios"]));
  expect(pinned["kit/core/watch/js/kit/worker.ts"]).toBe("remove");
  expect(pinned["kit/core/watch/js/package.json"]).toBe("remove");
  // a customized file goes to the agent, never silently away
  expect(pinned["kit/core/mobile/ios/Package.swift"]).toBe("agent");
});

test("from-pin: allowed modules only", () => {
  const kitDir = fixtureKit("kit-valid");
  const kit = loadKit(kitDir);
  expect(validFromPin(kit, ["watch/js", " watch/js", "mobile/ios"], ["watch/js", "mobile/ios"])).toEqual([
    "mobile/ios",
    "watch/js",
  ]);
  expect(() => validFromPin(kit, ["gates"], ["gates"])).toThrow(/stays vendored/);
  expect(() => validFromPin(kit, ["config"], ["config"])).toThrow(/stays vendored/);
  expect(() => validFromPin(kit, ["nope"], [])).toThrow(/unknown module/);
  expect(() => validFromPin(kit, ["mobile/ios"], [])).toThrow(/not installed/);
  expect(() =>
    validFromPin(
      { ...kit, modules: [...kit.modules, "x-server"], installable: { "x-server": { from: "services/x", to: "x" } } },
      ["x-server"],
      ["x-server"],
    ),
  ).toThrow(/installable service/);
});

test("from-pin: package.json dependencies point through the link and back", () => {
  const kitDir = fixtureKit("kit-deps");
  const kit = loadKit(kitDir);
  const product = join(tmp, "product-deps");
  put(product, "package.json", `${JSON.stringify({ name: "p", workspaces: ["packages/*", "kit/core/*"] }, null, 2)}\n`);
  put(
    product,
    "packages/web/package.json",
    `${JSON.stringify({ name: "web", dependencies: { "@kit/watch": "workspace:*", "@kit/other": "workspace:*", react: "19" } }, null, 4)}\n`,
  );
  put(
    product,
    "kit/core/x/package.json",
    `${JSON.stringify({ name: "@kit/x", dependencies: { "@kit/watch": "workspace:*" } })}\n`,
  );
  git(product, "init", "-q");
  const pkgs = pinnedPackages(kit, ["watch/js"]);
  expect([...pkgs]).toEqual([["@kit/watch", "kit/core/watch/js"]]);
  expect(rewritePinDeps(product, pkgs, false)).toEqual(["packages/web/package.json"]);
  expect(rewritePinDeps(product, pkgs, true)).toEqual(["packages/web/package.json"]);
  const web = readFileSync(join(product, "packages/web/package.json"), "utf8");
  expect(JSON.parse(web).dependencies).toEqual({
    "@kit/watch": "file:../../.kit/pin/packages/@kit/watch",
    "@kit/other": "workspace:*",
    react: "19",
  });
  expect(web).toContain('\n    "name"'); // indentation kept
  // the vendored Kit's own package.json is never touched
  expect(readFileSync(join(product, "kit/core/x/package.json"), "utf8")).toContain("workspace:*");
  expect(rewritePinDeps(product, pkgs, true)).toEqual([]);
  // the module vendored again: back to the workspace copy
  expect(rewritePinDeps(product, new Map(), true)).toEqual(["packages/web/package.json"]);
  expect(JSON.parse(readFileSync(join(product, "packages/web/package.json"), "utf8")).dependencies["@kit/watch"]).toBe(
    "workspace:*",
  );
});

test("from-pin: product paths into a removed copy, or through the link into a copied module, are found first", () => {
  const kitDir = fixtureKit("kit-paths");
  const kit = loadKit(kitDir);
  const product = join(tmp, "product-paths");
  put(product, "apps/ios/project.yml", "packages:\n  KitMobile:\n    path: ../../kit/core/mobile/ios\n");
  put(
    product,
    "kit.config.ts",
    'const i = ["kit/core/mobile/ios/**", "bun test kit/core/watch/js/contract.test.ts"];\n',
  );
  put(product, "ops/a.sh", "bun kit/core/config/bin/kit.ts kit/core/watch/js/src/cli.ts\n");
  put(product, "README.md", "see kit/core/mobile/ios\n");
  put(
    product,
    "server/a.ts",
    "/** Live chat (kit/core/mobile/ios): a comment */\nexport const a = 1; // kit/core/mobile/ios\n",
  );
  put(product, "ops/b.sh", "# kit/core/mobile/ios is documented here\ntrue\n");
  // a dependency on a pinned package is rewritten by the switch; a workspace glob is no path
  put(
    product,
    "web/package.json",
    JSON.stringify({ workspaces: ["kit/core/*"], dependencies: { "@kit/watch": "file:../kit/core/watch/js" } }),
  );
  git(product, "init", "-q");
  expect(pinPathProblems(product, kit, ["mobile/ios", "watch/js"], [])).toEqual([
    "apps/ios/project.yml (names kit/core/mobile/ios)",
  ]);
  put(product, "apps/ios/project.yml", "packages:\n  KitMobile:\n    path: ../../.kit/pin/core/mobile/ios\n");
  expect(pinPathProblems(product, kit, ["mobile/ios"], [])).toEqual([]);
  // copied again: the path through the link must go back first
  expect(pinPathProblems(product, kit, ["watch/js"], ["mobile/ios", "watch/js"])).toEqual([
    "apps/ios/project.yml (names .kit/pin/core/mobile/ios)",
  ]);
  expect(pinPathProblems(product, kit, [], ["mobile/ios"])).toContain("apps/ios/project.yml (names .kit/pin)");
});

test("from-pin: a pinned package's Kit peers are declared from the pin too, or the switch is refused", () => {
  const kitDir = fixtureKit("kit-peers");
  put(kitDir, "core/mcp/package.json", JSON.stringify({ name: "@kit/mcp", exports: { ".": "./s.ts" } }));
  put(kitDir, "core/mcp/s.ts", 'import { w } from "@kit/watch/kit/worker";\nexport const s = w;\n');
  const s = JSON.parse(readFileSync(join(kitDir, "kit.json"), "utf8"));
  writeFileSync(join(kitDir, "kit.json"), JSON.stringify({ ...s, modules: [...s.modules, "mcp"] }));
  git(kitDir, "add", "-A");
  git(kitDir, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "mcp");
  const kit = loadKit(kitDir);
  expect(() => pinPeers(kit, ["mcp"])).toThrow(/take watch\/js from the pin too/);
  const peers = pinPeers(kit, ["mcp", "watch/js"]);
  expect(peers.get("@kit/mcp")).toEqual(["@kit/watch"]);
  const product = join(tmp, "product-peers");
  put(
    product,
    "server/package.json",
    `${JSON.stringify({ name: "s", dependencies: { "@kit/mcp": "workspace:*" } })}\n`,
  );
  git(product, "init", "-q");
  expect(rewritePinDeps(product, pinnedPackages(kit, ["mcp", "watch/js"]), true, peers)).toEqual([
    "server/package.json",
  ]);
  expect(JSON.parse(readFileSync(join(product, "server/package.json"), "utf8")).dependencies).toEqual({
    "@kit/mcp": "file:../.kit/pin/packages/@kit/mcp",
    "@kit/watch": "file:../.kit/pin/packages/@kit/watch",
  });
});

test("from-pin: the link follows the manifest's commit; doctor names a stale or stray link", () => {
  const product = join(tmp, "product-link");
  mkdirSync(product, { recursive: true });
  const m = (commit: string, fromPin?: string[]) => ({ kit: { commit, ...(fromPin ? { fromPin } : {}) } });
  expect(pinLinkProblem(product, m("a".repeat(40)))).toBeNull();
  expect(pinLinkProblem(product, m("a".repeat(40), ["watch/js"]))).toContain("missing");
  writePinLink(product, "a".repeat(40), ["watch/js"]);
  expect(readlinkSync(join(product, PIN_LINK))).toBe(pinTarget("a".repeat(40)));
  expect(pinLinkProblem(product, m("a".repeat(40), ["watch/js"]))).toBeNull();
  expect(pinLinkProblem(product, m("b".repeat(40), ["watch/js"]))).toContain(`-> ${pinTarget("a".repeat(40))}`);
  writePinLink(product, "b".repeat(40), ["watch/js"]);
  expect(readlinkSync(join(product, PIN_LINK))).toBe(pinTarget("b".repeat(40)));
  expect(pinLinkProblem(product, m("b".repeat(40)))).toContain("no module comes from the pin");
  writePinLink(product, "b".repeat(40), []);
  expect(existsSync(join(product, PIN_LINK))).toBe(false);
  writeFileSync(join(product, PIN_LINK), "x");
  expect(() => writePinLink(product, "b".repeat(40), ["watch/js"])).toThrow(/not a symlink/);
});

test("from-pin: a kept Kit file importing a pinned module by a relative path is found", () => {
  const dir = join(tmp, "rel");
  put(
    dir,
    "kit/core/feedback/src/route.ts",
    'import { w } from "../../watch/js/kit/worker.ts";\nexport const r = w;\n',
  );
  put(dir, "kit/core/feedback/src/ok.ts", 'import { x } from "./x.ts";\nexport const o = x;\n');
  const files = ["kit/core/feedback/src/route.ts", "kit/core/feedback/src/ok.ts"].map((rel) => ({
    rel,
    abs: join(dir, rel),
  }));
  expect(relativeImportsInto(files, ["kit/core/watch/js/"])).toEqual([
    "kit/core/feedback/src/route.ts (import ../../watch/js/kit/worker.ts)",
  ]);
  expect(relativeImportsInto(files, ["kit/core/mobile/ios/"])).toEqual([]);
});

test("from-pin: a product path through the link is no reference to the removed copy", () => {
  const product = join(tmp, "product-refs");
  put(product, "apps/ios/project.yml", "packages:\n  KitMobile:\n    path: ../../.kit/pin/core/mobile/ios\n");
  put(product, "ops/x.sh", "swift test --package-path .kit/pin/core/mobile/ios/Package.swift\n");
  put(product, "ops/old.sh", "cat kit/core/mobile/ios/Package.swift\n");
  git(product, "init", "-q");
  git(product, "add", "-A");
  expect(trimmedRefs(product, ["kit/core/mobile/ios/Package.swift"])).toEqual([
    "ops/old.sh (names kit/core/mobile/ios/Package.swift)",
  ]);
});

test("from-pin: a pack's contract test of a module from the pin goes through the launcher's contract runner", () => {
  const product = join(tmp, "product-contract");
  put(product, ".kit/manifest.json", JSON.stringify({ kit: { vendor: "sdk", fromPin: ["watch/js"] } }));
  expect(pinnedContract(product, "bun test ./kit/core/watch/js/contract.test.ts")).toBe(
    "bun kit/core/config/bin/kit.ts kit/core/config/bin/contract.ts kit/core/watch/js/contract.test.ts",
  );
});

test("from-pin: the contract runner runs a pinned module's test that needs nothing, reports one that needs packages", () => {
  const tree = join(tmp, "contract-tree");
  put(tree, "kit.json", JSON.stringify({ schema: 1, name: "kit", version: "1.0.0" }));
  for (const f of ["contract.ts", "command-stub.ts"])
    put(tree, `core/config/bin/${f}`, readFileSync(join(import.meta.dir, "../../core/config/bin", f), "utf8"));
  put(
    tree,
    "core/plain/contract.test.ts",
    'import { test } from "bun:test";\nimport { x } from "./src/x.ts";\ntest("x", () => { if (x !== 1) throw new Error("x"); });\n',
  );
  put(tree, "core/plain/src/x.ts", "export const x = 1;\n");
  put(
    tree,
    "core/needy/contract.test.ts",
    'import { test } from "bun:test";\nimport z from "zod-not-installed";\ntest("z", () => { z; });\n',
  );
  const product = join(tmp, "product-runner");
  put(product, ".kit/manifest.json", JSON.stringify({ kit: { vendor: "sdk", fromPin: ["plain", "needy"] } }));
  const run = (f: string) =>
    spawnSync("bun", [join(tree, "core/config/bin/contract.ts"), f], { cwd: product, encoding: "utf8" });
  expect(run("kit/core/plain/contract.test.ts").status).toBe(0);
  const needy = run("kit/core/needy/contract.test.ts");
  expect(needy.status).toBe(0);
  expect(needy.stdout).toContain("needy comes from the pinned Kit");
  expect(needy.stdout).toContain("zod-not-installed");
  // a module the product does not take from the pin still fails on a missing package (nothing hidden)
  put(product, ".kit/manifest.json", JSON.stringify({ kit: { vendor: "sdk", fromPin: ["plain"] } }));
  expect(run("kit/core/needy/contract.test.ts").status).not.toBe(0);
});

test("from-pin: gate reach keys a step that reads through the link or a package the tree lacks by the manifest", () => {
  const product = join(tmp, "product-reach");
  put(product, ".kit/manifest.json", JSON.stringify({ kit: { vendor: "sdk", commit: "c".repeat(40) }, modules: {} }));
  put(product, "apps/ios/project.yml", "packages:\n  KitMobile:\n    path: ../../.kit/pin/core/mobile/ios\n");
  put(product, "web/src/a.ts", 'import { w } from "@kit/watch/kit/worker";\nexport const a = w;\n');
  put(product, "web/src/b.ts", "export const b = 1;\n");
  const files = [".kit/manifest.json", ".kit/pin", "apps/ios/project.yml", "web/src/a.ts", "web/src/b.ts"];
  const reach = (inputs: string[]) => kitReach(product, { run: "true", cwd: ".", inputs }, files).pin;
  expect(reach(["apps/ios/**"])).toBe(true);
  expect(reach(["web/src/a.ts"])).toBe(true);
  expect(reach(["web/src/b.ts"])).toBe(false);
  // without the link (and no fromPin) an unknown @kit package is no pin read
  const noLink = files.filter((f) => f !== ".kit/pin");
  expect(kitReach(product, { run: "true", cwd: ".", inputs: ["web/src/a.ts"] }, noLink).pin).toBe(false);
  // the link itself as an input, a step inside it, a dependency installed through it
  expect(reach([".kit/pin"])).toBe(true);
  expect(kitReach(product, { run: "true", cwd: ".kit/pin/core/x", inputs: [] }, files).pin).toBe(true);
  put(
    product,
    "web/package.json",
    JSON.stringify({ name: "web", dependencies: { "@x/y": "file:../.kit/pin/packages/@x/y" } }),
  );
  const withPkg = [...files, "web/package.json"];
  expect(kitReach(product, { run: "true", cwd: ".", inputs: ["web/package.json"] }, withPkg).pin).toBe(true);
  // fromPin in the manifest counts even when the link is not listed (a host without the revision)
  put(product, ".kit/manifest.json", JSON.stringify({ kit: { vendor: "sdk", fromPin: ["watch/js"] }, modules: {} }));
  expect(kitReach(product, { run: "true", cwd: ".", inputs: ["web/src/a.ts"] }, [...noLink]).pin).toBe(true);
});

test("from-pin: a symlink is keyed by where it points, a dangling one is still listed", () => {
  const dir = join(tmp, "hash-link");
  mkdirSync(join(dir, ".kit"), { recursive: true });
  symlinkSync(`/opt/kit/releases/${"a".repeat(40)}`, join(dir, ".kit/pin"));
  const a = fileHash(dir, ".kit/pin");
  rmSync(join(dir, ".kit/pin"));
  symlinkSync(`/opt/kit/releases/${"b".repeat(40)}`, join(dir, ".kit/pin"));
  expect(fileHash(dir, ".kit/pin")).not.toBe(a);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  expect(listFiles(dir)).toContain(".kit/pin");
});

test("from-pin: a pin move changes the pass key of steps that read through the link or a pinned package", () => {
  const product = join(tmp, "product-keys");
  const at = (c: string) => {
    put(
      product,
      ".kit/manifest.json",
      JSON.stringify({ kit: { vendor: "sdk", commit: c, fromPin: ["watch/js"] }, modules: {} }),
    );
    rmSync(join(product, ".kit/pin"), { force: true });
    symlinkSync(`/opt/kit/releases/${c}`, join(product, ".kit/pin"));
  };
  put(product, "apps/ios/project.yml", "packages:\n  KitMobile:\n    path: ../../.kit/pin/core/mobile/ios\n");
  put(product, "web/a.ts", 'import { w } from "@kit/watch/kit/worker";\nexport const a = w;\n');
  put(product, "web/b.ts", "export const b = 1;\n");
  at("a".repeat(40));
  git(product, "init", "-q");
  git(product, "add", "-A");
  const keys = () => {
    const files = listFiles(product);
    return [[".kit/pin"], ["apps/ios/**"], ["web/a.ts"], ["web/b.ts"]].map((inputs) =>
      stepKey(product, { run: "true", cwd: ".", inputs }, files),
    );
  };
  const before = keys();
  at("b".repeat(40));
  const after = keys();
  expect(after[0]).not.toBe(before[0]);
  expect(after[1]).not.toBe(before[1]);
  expect(after[2]).not.toBe(before[2]);
  expect(after[3]).toBe(before[3]);
});

test("from-pin: kit.fromPin is a manifest property (schema)", () => {
  const m = manifestOf(fixtureKit("kit-schema"), ["watch/js", "mobile/ios"]);
  const without = { ...m, kit: { ...m.kit, fromPin: undefined } };
  const errs = (x: unknown) => manifestErrors(JSON.parse(JSON.stringify(x)));
  expect(errs(m)).toEqual(errs(without));
  expect(errs({ ...m, kit: { ...m.kit, fromPin: ["Bad Id"] } }).length).toBeGreaterThan(errs(without).length);
});
