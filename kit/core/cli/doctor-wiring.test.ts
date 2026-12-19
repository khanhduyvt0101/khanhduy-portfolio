// Pack wiring checks (`wire.checks`) under thin vendoring: a native SDK module the build never names is not copied, and
// its contract test belongs to the pin; a full copy, or a module the thin copy kept, must still hold the file.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Finding } from "./src/commands/doctor.ts";
import { checkWiring, thinDroppedNative } from "./src/commands/doctor-checks.ts";
import type { Manifest } from "./src/manifest.ts";

const KT = "kit/core/watch/kotlin/kit/src/test/kotlin/kit/watch/kit/KitWatchContractTest.kt";

function product(vendor: "sdk" | "full", files: string[] = []): { root: string; manifest: Manifest } {
  const root = mkdtempSync(join(tmpdir(), "kit-wiring-"));
  const write = (rel: string, body: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  };
  write(".kit/packs/android/pack.json", JSON.stringify({ id: "android", wire: { checks: [KT] } }));
  for (const f of files) write(f, "");
  const manifest = {
    kit: { version: "1.0.0", vendor },
    platforms: { android: { paths: {} } },
    modules: {},
  } as unknown as Manifest;
  return { root, manifest };
}

const ids = (root: string, manifest: Manifest) => {
  const findings: Finding[] = [];
  checkWiring(root, manifest, [], findings);
  return findings.map((f) => `${f.id} ${f.path}`);
};

test("thin product whose build does not name the native watch SDK: no wire-check-missing", () => {
  const { root, manifest } = product("sdk", ["kit/core/watch/js/index.ts"]);
  expect(ids(root, manifest)).toEqual([]);
});

test("thin product that kept the native module still needs its contract test", () => {
  const { root, manifest } = product("sdk", ["kit/core/watch/kotlin/kit/build.gradle.kts"]);
  expect(ids(root, manifest)).toEqual([`wire-check-missing ${KT}`]);
});

test("full vendoring still needs the file", () => {
  const { root, manifest } = product("full");
  expect(ids(root, manifest)).toEqual([`wire-check-missing ${KT}`]);
});

test("thinDroppedNative: only files of a path-named native module whose directory is absent", () => {
  const root = mkdtempSync(join(tmpdir(), "kit-wiring-"));
  expect(thinDroppedNative(root, KT)).toBe(true);
  expect(thinDroppedNative(root, "kit/core/watch/swift/Tests/KitWatchTests/ContractTests.swift")).toBe(true);
  expect(thinDroppedNative(root, "kit/core/watch/contract.test.ts")).toBe(false);
  expect(thinDroppedNative(root, "kit/core/config/src/index.ts")).toBe(false);
  expect(thinDroppedNative(root, "packages/android/app/src/test/Foo.kt")).toBe(false);
});
