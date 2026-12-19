import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearPinnedBunCopies, installPinnedWorkspace } from "./src/pinned-bun-install.ts";

const cached = "@kit+example@file+.kit+pin+packages+@kit+example+0441d6f8f57aca1e";

function seed(dir: string, entry: string): string {
  const path = join(dir, entry);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "package.json"), "{}");
  return path;
}

test("refreshes only isolated copies of file dependencies from the pin", () => {
  const root = mkdtempSync(join(tmpdir(), "kit-bun-pin-"));
  try {
    const source = seed(root, "revision/packages/@kit/example");
    const store = join(root, "node_modules/.bun");
    const copy = seed(store, cached);
    const registry = seed(store, "@kit+example@1.2.3");
    const otherLocal = seed(store, "@kit+example@file+packages+example");
    clearPinnedBunCopies(root);
    expect(existsSync(copy)).toBe(true);
    mkdirSync(join(root, ".kit"));
    symlinkSync(join(root, "revision"), join(root, ".kit/pin"), "junction");
    clearPinnedBunCopies(root);
    expect(existsSync(copy)).toBe(false);
    for (const dir of [source, registry, otherLocal]) expect(existsSync(join(dir, "package.json"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("does not clean through a linked Bun store or linked node_modules", () => {
  const root = mkdtempSync(join(tmpdir(), "kit-bun-pin-"));
  try {
    const copy = seed(root, `shared/.bun/${cached}`);
    mkdirSync(join(root, ".kit"));
    mkdirSync(join(root, "revision"));
    symlinkSync(join(root, "revision"), join(root, ".kit/pin"), "junction");
    symlinkSync(join(root, "shared"), join(root, "node_modules"), "junction");
    clearPinnedBunCopies(root);
    expect(existsSync(copy)).toBe(true);
    rmSync(join(root, "node_modules"));
    mkdirSync(join(root, "node_modules"));
    symlinkSync(join(root, "shared/.bun"), join(root, "node_modules/.bun"), "junction");
    clearPinnedBunCopies(root);
    expect(existsSync(copy)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("can repeat the frozen workspace install of a read-only pinned package", async () => {
  const root = mkdtempSync(join(tmpdir(), "kit-bun-pin-"));
  try {
    const pkg = seed(root, "revision/packages/@kit/example");
    const manifest = join(pkg, "package.json");
    writeFileSync(manifest, JSON.stringify({ name: "@kit/example", version: "1.0.0" }));
    chmodSync(manifest, 0o444);
    mkdirSync(join(root, ".kit"));
    symlinkSync(join(root, "revision"), join(root, ".kit/pin"), "junction");
    writeFileSync(join(root, "bunfig.toml"), '[install]\nlinker = "isolated"\n');
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "fixture", dependencies: { "@kit/example": "file:.kit/pin/packages/@kit/example" } }),
    );
    const seedInstall = Bun.spawnSync(["bun", "install"], { cwd: root });
    expect(seedInstall.exitCode).toBe(0);
    expect(await installPinnedWorkspace(root, true)).toBe(0);
    expect(await installPinnedWorkspace(root, true)).toBe(0);
    expect(existsSync(join(root, "node_modules/@kit/example/package.json"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
