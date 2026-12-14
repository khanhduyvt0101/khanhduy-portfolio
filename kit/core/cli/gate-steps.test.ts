import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { callerSteps, collectSteps, notInThisJob, usesDocker } from "./src/commands/gate.ts";
import type { Manifest } from "./src/manifest.ts";

const kitRoot = resolve(import.meta.dir, "..", "..");
const tmp = mkdtempSync(join(tmpdir(), "kit-gate-steps-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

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

test("usesDocker: the command or a repo script it names (one level) calls docker; prose and other tools do not count", () => {
  const dir = mkdtempSync(join(tmp, "docker-"));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "packages/api"), { recursive: true });
  // a test wrapper that starts a throwaway Postgres in a container (fallback without docker inside)
  writeFileSync(
    join(dir, "scripts/with-test-db.sh"),
    "#!/bin/sh\n# When Docker is available, start a database.\nif ! command -v docker >/dev/null; then exit 1; fi\ndocker run -d postgres:17\n",
  );
  writeFileSync(join(dir, "scripts/plain.sh"), "#!/bin/sh\n# talks about Docker in prose only\nbun test\n");
  writeFileSync(join(dir, "packages/api/it.sh"), "docker compose up -d\n");
  const at = (run: string, cwd = ".") => usesDocker(dir, { run, cwd });
  expect(at("scripts/with-test-db.sh bun run test")).toBe(true);
  expect(at("NO_ANALYTICS=1 sh ./scripts/with-test-db.sh bun run test")).toBe(true);
  expect(at("docker compose -f ops/compose.yml config -q")).toBe(true);
  expect(at("bash it.sh", "packages/api")).toBe(true);
  expect(at("scripts/plain.sh")).toBe(false);
  expect(at("bun run test")).toBe(false);
  expect(at("bun test test/dockerfile.test.ts")).toBe(false);
});

test("a product step that calls docker gets wants: docker; one that declares host keeps only host", async () => {
  const dir = mkdtempSync(join(tmp, "wants-"));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts/db.sh"), "docker run -d postgres\n");
  writeFileSync(
    join(dir, "kit.config.ts"),
    `export default { gates: { full: [
      { id: "test", run: "scripts/db.sh bun test" },
      { id: "e2e", run: "docker compose up", host: "docker" },
      { id: "lint", run: "bun run lint" },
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
  expect(byId.get("test")?.wants).toEqual(["docker"]);
  expect(byId.get("test")?.host).toBeUndefined();
  expect(byId.get("e2e")?.wants).toBeUndefined();
  expect(byId.get("lint")?.wants).toBeUndefined();
  expect(callerSteps(steps, ["linux", "docker"], false)).toEqual(["test", "e2e"]);
});
