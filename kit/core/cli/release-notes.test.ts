// Change notes: the optional `audience` / `breaking` / `migration` fields; a breaking note must say how to migrate.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readReleaseNotes } from "./src/release-notes.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-notes-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function release(name: string, extra: Record<string, unknown>) {
  const root = join(tmp, name);
  mkdirSync(join(root, "releases", "1.0.0", "notes"), { recursive: true });
  const note = {
    id: "1.0.0-fixture",
    title: "Fixture",
    class: "core",
    modules: [],
    platforms: [],
    intent: "Intent",
    why: "Why",
    verify: [],
    risk: "low",
    touches: { db: false, env: false, secrets: false },
    optIn: false,
    ...extra,
  };
  writeFileSync(join(root, "releases", "1.0.0", "notes", "1.0.0-fixture.json"), JSON.stringify(note));
  return () => readReleaseNotes(root, "1.0.0");
}

test("change notes: audience and breaking are optional; a breaking note without migration text is refused", () => {
  // A note written before the fields existed stays valid and gains nothing.
  expect(release("plain", {})()[0]).not.toHaveProperty("audience");
  for (const audience of ["fleet", "edition", "both"])
    expect(release(`audience-${audience}`, { audience, breaking: false })()[0]?.audience).toBe(audience as "both");
  expect(release("migrated", { breaking: true, migration: "Rename env A to B before updating." })()[0]).toMatchObject({
    breaking: true,
    migration: "Rename env A to B before updating.",
  });

  expect(release("bad-audience", { audience: "buyers" })).toThrow(/audience/);
  expect(release("no-migration", { breaking: true })).toThrow(/breaking and needs a non-empty "migration"/);
  expect(release("blank-migration", { breaking: true, migration: "  " })).toThrow(/needs a non-empty "migration"/);
});
