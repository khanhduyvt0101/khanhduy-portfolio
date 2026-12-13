import { afterAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { callerSteps, collectSteps, notInThisJob } from "./src/commands/gate.ts";
import { packCopyPath } from "./src/install.ts";
import type { Manifest } from "./src/manifest.ts";

const kitRoot = resolve(import.meta.dir, "..", "..");
const tmp = mkdtempSync(join(tmpdir(), "kit-gate-steps-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("a pack package the product does not have (web.util) drops out of other steps' inputs and its own steps drop out", async () => {
  // An adopted web product with server + website but no util package (adopt: `unmapped-package web.util`).
  mkdirSync(join(tmp, ".kit/packs/web"), { recursive: true });
  copyFileSync(join(kitRoot, "platforms/web/pack.json"), join(tmp, packCopyPath("web")));
  const manifest: Manifest = {
    schema: 1,
    kind: "product",
    kit: { version: "0.1.0", upstream: kitRoot, tagPrefix: "acme-kit@", commit: "test" },
    product: { id: "acme", name: "Acme" } as Manifest["product"],
    modules: {},
    platforms: { web: { version: "0.1.0", paths: { server: "packages/server", website: "packages/website" } } },
    changes: { applied: [], skipped: {} },
  };
  const { steps } = await collectSteps(tmp, manifest, "full");
  const byId = new Map(steps.map((step) => [step.id, step]));
  for (const id of ["web:server:typecheck", "web:website:typecheck", "web:website:build"]) {
    const step = byId.get(id);
    expect(step?.invalid).toBeUndefined();
    expect(step?.inputs?.some((glob) => glob.includes("{util}"))).toBe(false);
    expect(step?.inputs).toContain(id.includes("server") ? "packages/server/**" : "packages/website/**");
  }
  // The util package's own step has nothing to check: it is dropped, so the product needs no gates.disable entry.
  expect(byId.has("web:util:typecheck")).toBe(false);
});

test("gates.steps.<id>.run replaces a pack step's command (same id, no disable); host: null drops its capability", async () => {
  const dir = mkdtempSync(join(tmp, "replace-"));
  mkdirSync(join(dir, ".kit/packs/ios"), { recursive: true });
  copyFileSync(join(kitRoot, "platforms/ios/pack.json"), join(dir, packCopyPath("ios")));
  await Bun.write(
    join(dir, "kit.config.ts"),
    `export default { gates: { steps: {
      "ios:unit": { run: "ops/test-lane.sh unit", inputs: ["packages/ios/**"], host: null, timeoutSec: 3600 },
      "ios:smoke": { run: "ops/test-lane.sh ui", host: "buildq" },
      "ios:test": { run: "never" },
    } } };\n`,
  );
  const manifest: Manifest = {
    schema: 1,
    kind: "product",
    kit: { version: "0.1.0", upstream: kitRoot, tagPrefix: "acme-kit@", commit: "test" },
    product: { id: "acme", name: "Acme" } as Manifest["product"],
    modules: {},
    platforms: { ios: { version: "0.1.0", paths: { ios: "packages/ios" } } },
    changes: { applied: [], skipped: {} },
  };
  const { steps, unknownOverrides } = await collectSteps(dir, manifest, "full");
  const byId = new Map(steps.map((step) => [step.id, step]));
  const unit = byId.get("ios:unit");
  expect(unit).toMatchObject({
    run: "ops/test-lane.sh unit",
    cwd: ".",
    inputs: ["packages/ios/**"],
    timeoutSec: 3600,
    replaced: true,
  });
  expect(unit?.host).toBeUndefined();
  expect(byId.get("ios:smoke")).toMatchObject({ run: "ops/test-lane.sh ui", host: "buildq", replaced: true });
  // Not overridden: the pack's own command and capability stay.
  expect(byId.get("ios:core:watch-swift")).toMatchObject({ run: "scripts/unit.sh --contract", host: "xcode" });
  expect(byId.get("ios:core:watch-swift")?.replaced).toBeUndefined();
  expect(unknownOverrides).toEqual(["ios:test"]);
});

test("gates.steps.<id>.outputs replaces a pack step's declared outputs (a framework that builds elsewhere stays cached)", async () => {
  // A static-export website writes out/, not the pack's build/client + build/server: with the pack's outputs the
  // step is never a cache hit (run.ts needs every output to exist), so the product names its real output dir.
  const dir = mkdtempSync(join(tmp, "outputs-"));
  mkdirSync(join(dir, ".kit/packs/web"), { recursive: true });
  copyFileSync(join(kitRoot, "platforms/web/pack.json"), join(dir, packCopyPath("web")));
  await Bun.write(
    join(dir, "kit.config.ts"),
    `export default { gates: { steps: { "web:website:build": { outputs: ["packages/website/out"] } } } };\n`,
  );
  const manifest: Manifest = {
    schema: 1,
    kind: "product",
    kit: { version: "0.1.0", upstream: kitRoot, tagPrefix: "acme-kit@", commit: "test" },
    product: { id: "acme", name: "Acme" } as Manifest["product"],
    modules: {},
    platforms: { web: { version: "0.1.0", paths: { website: "packages/website" } } },
    changes: { applied: [], skipped: {} },
  };
  for (const gate of ["full", "deploy"] as const) {
    const { steps, unknownOverrides } = await collectSteps(dir, manifest, gate);
    const build = steps.find((step) => step.id === "web:website:build");
    // Command, inputs and id stay the pack's; only the outputs change.
    expect(build).toMatchObject({ run: "bun run build", outputs: ["packages/website/out"] });
    expect(build?.replaced).toBeUndefined();
    expect(unknownOverrides).toEqual([]);
  }
});

test("a product step with local: true runs on the calling machine of an offloaded gate", async () => {
  const dir = mkdtempSync(join(tmp, "local-"));
  await Bun.write(
    join(dir, "kit.config.ts"),
    `export default { gates: { full: [
      { id: "cold:test", run: "python3 test_cold.py", local: true },
      { id: "unit", run: "bun test" },
      { id: "after-cold", run: "true", after: ["cold:test"] },
    ] } };\n`,
  );
  const manifest: Manifest = {
    schema: 1,
    kind: "product",
    kit: { version: "0.1.0", upstream: kitRoot, tagPrefix: "acme-kit@", commit: "test" },
    product: { id: "acme", name: "Acme" } as Manifest["product"],
    modules: {},
    platforms: {},
    changes: { applied: [], skipped: {} },
  };
  const { steps } = await collectSteps(dir, manifest, "full");
  const byId = new Map(steps.map((step) => [step.id, step]));
  expect(byId.get("cold:test")?.dispatch).toBe(true);
  expect(byId.get("unit")?.dispatch).toBeUndefined();
  expect(callerSteps(steps, ["linux"], false)).toEqual(["cold:test", "after-cold"]);
  // a caller wrapped the whole gate in its own build-queue job (no kit offload): those steps are left out there
  expect(notInThisJob(steps, ["linux"], false, { BUILDQ_JOB: "j1" })).toEqual(["cold:test", "after-cold"]);
  expect(notInThisJob(steps, ["linux"], false, { BUILDQ_JOB: "j1", KIT_GATE_OFFLOADED: "1" })).toEqual([]);
  expect(notInThisJob(steps, ["linux"], false, {})).toEqual([]);
});
