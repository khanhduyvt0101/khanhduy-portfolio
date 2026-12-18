/** The release result contract (src/release-result.ts): exits count only with matching `$KIT_RESULT` evidence. */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanResult, judge, MAX_RESULT_BYTES, parseResult, writeResult } from "./src/release-result.ts";

const p = (o: unknown) => parseResult(JSON.stringify(o)).result;

test("parse: shape errors are no result", () => {
  expect(parseResult("").error).toContain("no $KIT_RESULT");
  expect(parseResult("{").error).toContain("not JSON");
  expect(parseResult("[]").error).toContain("no object");
  expect(parseResult('{"state":"done"}').error).toContain("state must be one of");
  expect(parseResult('{"state":"live","targets":[{"current":"v2"}]}').error).toContain("need an id");
  expect(parseResult('{"state":"live","targets":[{"id":"a","current":2}]}').error).toContain("must be a string");
  expect(parseResult('{"state":"human","human":[1]}').error).toContain("array of strings");
  expect(parseResult(`{"state":"noop","note":"${"x".repeat(MAX_RESULT_BYTES)}"}`).error).toContain("bytes");
});

test("exit table: each exit counts only with its evidence", () => {
  const live = p({ state: "live", targets: [{ id: "api", previous: "v1", current: "v2" }] });
  expect(judge(0, live)).toMatchObject({ counted: true, outcome: "released" });
  expect(judge(0, p({ state: "noop" }))).toMatchObject({ counted: true, outcome: "noop" });
  expect(judge(0, p({ state: "submitted", targets: [{ id: "ios", receipt: "sub-1" }] }))).toMatchObject({
    counted: true,
    outcome: "submitted",
  });
  expect(judge(0, p({ state: "live", targets: [{ id: "api" }] })).counted).toBe(false);
  expect(judge(0, p({ state: "live" })).counted).toBe(false);
  expect(judge(0, null)).toMatchObject({ counted: false, outcome: "unknown" });
  // 3: a human step, nothing moved (a partial may not park)
  expect(judge(3, p({ state: "human", human: ["sign in to the store"] })).counted).toBe(true);
  expect(
    judge(3, p({ state: "human", human: ["x"], targets: [{ id: "api", previous: "v1", current: "v2" }] })).counted,
  ).toBe(false);
  expect(judge(3, p({ state: "human" })).counted).toBe(false);
  // 4: unchanged against the baseline
  expect(judge(4, p({ state: "unchanged", targets: [{ id: "api", previous: "v1", current: "v1" }] })).counted).toBe(
    true,
  );
  expect(judge(4, p({ state: "unchanged", targets: [{ id: "api", previous: "v1", current: "v2" }] })).counted).toBe(
    false,
  );
  // 5: every target back on its previous id, at least one restored
  const restored = { id: "api", previous: "v1", current: "v2", restored: "v1" };
  expect(
    judge(5, p({ state: "restored", targets: [restored, { id: "web", previous: "w1", current: "w1" }] })),
  ).toMatchObject({
    counted: true,
    outcome: "rolled_back",
  });
  expect(judge(5, p({ state: "restored", targets: [{ ...restored, restored: "v0" }] })).counted).toBe(false);
  expect(judge(5, p({ state: "restored", targets: [{ id: "api", previous: "v1", current: "v2" }] })).counted).toBe(
    false,
  );
  expect(judge(5, p({ state: "restored", targets: [{ id: "api", previous: "v1", current: "v1" }] })).counted).toBe(
    false,
  );
  // contradictions never count: a noop that moved, a park that removed a target, an unchanged without baseline
  expect(judge(0, p({ state: "noop", targets: [{ id: "api", previous: "v1", current: "v2" }] })).counted).toBe(false);
  expect(
    judge(3, p({ state: "human", human: ["x"], targets: [{ id: "api", previous: "v1", current: null }] })).counted,
  ).toBe(false);
  expect(judge(3, p({ state: "human", human: [" "] })).counted).toBe(false);
  expect(judge(4, p({ state: "unchanged", targets: [{ id: "api" }] })).counted).toBe(false);
  // never counted: 1, other codes, signals, timeouts
  expect(judge(1, live).counted).toBe(false);
  expect(judge(75, live).counted).toBe(false);
  expect(judge(null, live).why).toContain("signal");
  expect(judge(0, live, true).why).toContain("time limit");
  expect(judge(5, live).counted).toBe(false);
});

test("writeResult writes $KIT_RESULT and nothing outside kit release", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-result-"));
  try {
    const file = join(dir, "r.json");
    writeResult({ state: "noop" }, { KIT_RESULT: file });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ state: "noop" });
    writeResult({ state: "noop" }, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanResult keeps only the contract's fields, clipped", () => {
  const dirty = {
    state: "live",
    targets: [{ id: "api", current: "v2", token: "secret", previous: "x".repeat(500) }],
    phases: { build: 3, bad: "x", "a b": 1 },
    raw: { authorization: "Bearer secret" },
  } as never;
  const c = cleanResult(dirty);
  expect(JSON.stringify(c)).not.toContain("secret");
  expect(c.targets?.[0]?.previous?.length).toBe(200);
  expect(c.phases).toEqual({ build: 3 });
});
