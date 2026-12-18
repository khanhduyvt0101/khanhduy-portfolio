// Every merge needs kit/gate-full on the exact head (forge.md rule 3): a job that merges cannot be configured without
// a gate; `gate: "none"` stays valid for jobs that never merge (or only open a PR for a person).
import { expect, test } from "bun:test";
import { resolveJob } from "./src/config.ts";

test('gate: "none" is refused on every job that merges, accepted on jobs that do not', () => {
  expect(() => resolveJob({ id: "fix", kind: "bugfix", gate: "none" })).toThrow("merge: auto requires a gate");
  expect(() => resolveJob({ id: "c", kind: "custom", merge: "auto", gate: "none" })).toThrow("requires a gate");
  expect(() =>
    resolveJob({ id: "h", kind: "custom", merge: "controller", deploy: { run: "x" }, gate: "none" }),
  ).toThrow("requires a gate");
  expect(resolveJob({ id: "n", kind: "custom", merge: "none", gate: "none" }).gate).toBe("none");
  expect(resolveJob({ id: "p", kind: "custom", merge: "pr", gate: "none" }).gate).toBe("none");
  expect(resolveJob("insights").gate).toBe("none");
});
