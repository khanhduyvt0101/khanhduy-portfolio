import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kit } from "./src/kitsource.ts";
import { syncManaged } from "./src/managed.ts";
import type { Manifest } from "./src/manifest.ts";

// Supply-chain files reach every repo through `kit update` (the nightly fleet sync): seeds and JSON defaults never
// overwrite what the product already has (app-security.md rows 31-33).
const kit = { root: join(import.meta.dir, "..", "..") } as Kit;
const manifest = (kind: "product" | "platform") =>
  ({
    schema: 1,
    kind,
    kit: { version: "0.1.0" },
    product: { id: "acme", name: "Acme" },
    platforms: {},
    modules: {},
  }) as unknown as Manifest;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "kit-managed-"));
  dirs.push(dir);
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
  return dir;
}
const pkg = (extra: object = {}) => JSON.stringify({ name: "acme", scripts: {}, ...extra });

test("a product without bunfig/renovate/trusted list gets them; plan first, write on apply", () => {
  const dir = repo({ "package.json": pkg() });
  const plan = syncManaged(kit, dir, manifest("product"), false);
  const seeds = plan.filter((i) => i.id === "seed" || i.id === "trustedDependencies");
  expect(seeds.map((i) => `${i.file}:${i.state}`).sort()).toEqual([
    "bunfig.toml:updated",
    "package.json:updated",
    "renovate.json:updated",
  ]);
  expect(existsSync(join(dir, "bunfig.toml"))).toBe(false);
  syncManaged(kit, dir, manifest("product"), true);
  expect(readFileSync(join(dir, "bunfig.toml"), "utf8")).toContain("minimumReleaseAge = 259200");
  expect(JSON.parse(readFileSync(join(dir, "renovate.json"), "utf8")).automerge).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).trustedDependencies).toEqual([]);
  const again = syncManaged(kit, dir, manifest("product"), false).filter((i) => i.state === "updated");
  expect(again.filter((i) => i.id === "seed" || i.id === "trustedDependencies")).toEqual([]);
});

test("the product's own bunfig, renovate config and trusted list are kept", () => {
  const dir = repo({
    "package.json": pkg({ trustedDependencies: ["esbuild"] }),
    "bunfig.toml": '[test]\nroot = "src"\n',
    "renovate.json": "{}\n",
  });
  syncManaged(kit, dir, manifest("product"), true);
  expect(readFileSync(join(dir, "bunfig.toml"), "utf8")).toBe('[test]\nroot = "src"\n');
  expect(readFileSync(join(dir, "renovate.json"), "utf8")).toBe("{}\n");
  expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).trustedDependencies).toEqual(["esbuild"]);
});

test("a skip entry in the repo's .kit/managed.json keeps a seed out", () => {
  const dir = repo({ "package.json": pkg(), ".kit/managed.json": JSON.stringify({ skip: ["renovate.json:seed"] }) });
  syncManaged(kit, dir, manifest("product"), true);
  expect(existsSync(join(dir, "renovate.json"))).toBe(false);
  expect(existsSync(join(dir, "bunfig.toml"))).toBe(true);
  const platform = repo({ "package.json": pkg() });
  syncManaged(kit, platform, manifest("platform"), true);
  expect(readFileSync(join(platform, "bunfig.toml"), "utf8")).toContain("minimumReleaseAge = 259200");
});
