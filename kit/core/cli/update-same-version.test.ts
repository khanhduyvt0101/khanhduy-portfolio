// `kit update --kit <checkout>` between two commits of the same kit version shows the change notes added in between.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "./src/git.ts";
import { loadKit } from "./src/kitsource.ts";
import type { Manifest } from "./src/manifest.ts";
import { buildPlan, notesAt } from "./src/plan.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-same-version-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const note = (id: string) => ({
  id,
  title: id,
  class: "core",
  modules: ["cli"],
  platforms: [],
  intent: "x",
  why: "y",
  verify: [],
  risk: "low",
  touches: { db: false, env: false, secrets: false },
  optIn: false,
});

test("notes added after the installed commit of the same version are planned; older ones are not", () => {
  const kitDir = join(tmp, "kit");
  mkdirSync(join(kitDir, "releases/1.0.0/notes"), { recursive: true });
  mkdirSync(join(kitDir, "core/cli"), { recursive: true });
  writeFileSync(join(kitDir, "kit.json"), JSON.stringify({ schema: 1, name: "kit", version: "1.0.0" }));
  writeFileSync(join(kitDir, "core/cli/a.ts"), "a\n");
  writeFileSync(join(kitDir, "releases/1.0.0/notes/1.0.0-old.json"), JSON.stringify(note("1.0.0-old")));
  const run = (...a: string[]) =>
    expect(git(["-c", "user.email=t@t", "-c", "user.name=t", ...a], kitDir).ok).toBe(true);
  run("init", "-q", "-b", "main");
  run("add", "-A");
  run("commit", "-qm", "one");
  const first = git(["rev-parse", "HEAD"], kitDir).out;
  writeFileSync(join(kitDir, "releases/1.0.0/notes/1.0.0-new.json"), JSON.stringify(note("1.0.0-new")));
  run("add", "-A");
  run("commit", "-qm", "two");

  expect([...(notesAt(kitDir, first, "1.0.0") ?? [])]).toEqual(["1.0.0-old"]);
  expect(notesAt(kitDir, "f".repeat(40), "1.0.0")).toBeNull();

  const product = join(tmp, "product");
  mkdirSync(product, { recursive: true });
  const manifest = {
    schema: 1,
    kind: "product",
    kit: { version: "1.0.0", upstream: kitDir, tagPrefix: "kit@", commit: first },
    product: { id: "demo", name: "Demo" },
    modules: {},
    platforms: {},
    changes: { applied: [], skipped: {} },
  } as unknown as Manifest;
  const plan = buildPlan(product, manifest, loadKit(kitDir));
  expect(plan.releases).toEqual(["1.0.0"]);
  expect(plan.changes.map((c) => c.id)).toEqual(["1.0.0-new"]);
  // same commit or an unknown one: no notes (unchanged behaviour)
  const unknown = { ...manifest, kit: { ...manifest.kit, commit: "e".repeat(40) } } as Manifest;
  expect(buildPlan(product, unknown, loadKit(kitDir)).changes).toEqual([]);
});
