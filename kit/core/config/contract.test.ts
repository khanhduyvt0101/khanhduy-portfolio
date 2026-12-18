import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deployTarget, ENVIRONMENT_ALIASES, resolveEnvironment } from "./src/environment.ts";
import { defineCompany, defineConfig } from "./src/index.ts";

test("config contract: helpers return the config unchanged and presets are valid JSON", () => {
  const config = { gates: { full: [{ id: "x", run: "true" }] } };
  expect(defineConfig(config)).toBe(config);
  const company = { id: "acme", name: "Acme", domain: "acme.test", bundlePrefix: "test.acme", timezone: "UTC" };
  expect(defineCompany(company)).toBe(company);
  for (const preset of ["biome.base.json", "tsconfig.base.json"]) {
    expect(typeof JSON.parse(readFileSync(join(import.meta.dir, preset), "utf8"))).toBe("object");
  }
});

test("environment contract: four declared names, nothing guessed, a deploy target is never implicit", () => {
  expect(["production", " Preview ", "development", "test"].map(resolveEnvironment)).toEqual([
    "production",
    "preview",
    "development",
    "test",
  ]);
  // Missing values and the names older repos used resolve to `unknown`, never to production.
  for (const value of [undefined, "", ...Object.keys(ENVIRONMENT_ALIASES)])
    expect(resolveEnvironment(value)).toBe("unknown");
  expect(deployTarget(["production", "--dry-run"], ["production"])).toBe("production");
  expect(deployTarget(["--dry-run"], ["production"])).toBeNull();
  expect(deployTarget([], ["production", "preview"])).toBeNull();
  expect(deployTarget(["preview"], ["production"])).toBeNull();
});

test("config contract: the SDK imports only itself (kit.config.ts typechecks with the vendored SDKs, thin vendoring)", () => {
  const src = join(import.meta.dir, "src");
  for (const file of readdirSync(src).filter((f) => f.endsWith(".ts"))) {
    const text = readFileSync(join(src, file), "utf8");
    const outside = [...text.matchAll(/from "(\.\.\/[^"]*)"/g)].map((m) => m[1]);
    expect({ file, outside }).toEqual({ file, outside: [] });
  }
});
