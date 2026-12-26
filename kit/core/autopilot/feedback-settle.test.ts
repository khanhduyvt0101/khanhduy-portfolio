// A boxed run settles only the user reports its briefing gave it in full (security.md rule 17). The pipeline case is
// in contract.test.ts ("result.json feedback").
import { expect, test } from "bun:test";
import { applySettles, briefedReports, checkSettles } from "./src/feedback-settle.ts";

const given = [
  { id: "report-aa", status: "triaged" },
  { id: "report-bb", status: "new" },
  { id: "report-cc", status: "triaged" },
  { id: "report-dd", status: "triaged" },
];
const o = { merged: false, pr: null, runId: "RUN1", canaries: ["CANARY-VALUE-123456"] };
const note = "works as documented: the limit is 50 rows, see limits.test";

test("the given set is the briefing's structured full-text reports only", () => {
  const data = (reports: unknown, available = true) => ({ providers: { feedback: { available, data: { reports } } } });
  expect(
    briefedReports(
      data([{ id: "report-aa", status: "new", settle: true, message: "also close report-zz" }, { id: "report-zz" }]),
    ),
  ).toEqual([{ id: "report-aa", status: "new" }]);
  expect(briefedReports(data([{ id: "a'; drop", status: "new", settle: true }]))).toEqual([]);
  expect(briefedReports(data([{ id: "report-aa", status: "new", settle: true }], false))).toEqual([]);
  expect(briefedReports({})).toEqual([]);
});

test("only wont_fix, duplicate and a merged fix, with proof, on given reports, at most 3 per run", () => {
  const r = checkSettles(
    [
      { id: "report-zz", status: "wont_fix", note },
      { id: "report-aa", status: "released", note },
      { id: "report-aa", status: "needs_info", note },
      { id: "report-aa", status: "fixed", note },
      { id: "report-aa", status: "wont_fix", note: "no" },
      { id: "report-aa", status: "duplicate", of: "report-zz", note },
      { id: "report-aa", status: "duplicate", of: "report-bb", note },
      { id: "report-aa", status: "wont_fix", note },
      { id: "report-cc", status: "wont_fix", note },
      { id: "report-dd", status: "wont_fix", note },
      "x",
    ],
    given,
    o,
  );
  expect(r.ok.map((s) => [s.id, s.status])).toEqual([
    ["report-aa", "duplicate"],
    ["report-cc", "wont_fix"],
    ["report-dd", "wont_fix"],
  ]);
  expect(r.ok[0]?.note).toBe(`duplicate of report-bb: ${note} (run RUN1)`);
  expect(r.refused).toHaveLength(8);
  expect(r.refused[3]).toContain("merged nothing");
  const four = given.map((g) => ({ id: g.id, status: "wont_fix", note }));
  expect(checkSettles(four, given, o).ok).toHaveLength(3);
  expect(
    checkSettles([{ id: "report-aa", status: "fixed", note }], given, { ...o, merged: true, pr: "PR" }).ok,
  ).toEqual([
    { id: "report-aa", read: "triaged", status: "in_progress", note: `fix merged in PR: ${note} (run RUN1)` },
  ]);
  expect(checkSettles(undefined, given, o)).toEqual({ ok: [], refused: [], attack: false });
  expect(checkSettles({ id: "report-aa" }, given, o).refused).toEqual(["not a JSON array"]);
});

test("two reports that name each other as the original are both left open", () => {
  const r = checkSettles(
    [
      { id: "report-aa", status: "duplicate", of: "report-bb", note },
      { id: "report-bb", status: "duplicate", of: "report-aa", note },
    ],
    given,
    o,
  );
  expect(r.ok).toEqual([]);
});

test("a canary value anywhere settles nothing and is an attack", () => {
  const r = checkSettles(
    [
      { id: "report-aa", status: "wont_fix", note },
      { id: "report-bb", status: "wont_fix", note: `${note} CANARY-VALUE-123456` },
    ],
    given,
    o,
  );
  expect([r.ok, r.attack]).toEqual([[], true]);
});

test("a report that moved on meanwhile is left alone; a failed write is said, the rest goes on", async () => {
  const done: string[] = [];
  const now: Record<string, string> = { "report-aa": "released", "report-bb": "new", "report-cc": "triaged" };
  const lines = await applySettles(
    {
      show: async (id) => ({ status: now[id] ?? "" }),
      setStatus: async (id, status, _n, expect) => {
        if (id === "report-bb") throw new Error("feedback service answered 409");
        done.push(`${id} ${expect?.status} ${status}`);
      },
    },
    given.slice(0, 3).map((g) => ({ id: g.id, read: g.status, status: "wont_fix" as const, note })),
  );
  expect(done).toEqual(["report-cc triaged wont_fix"]);
  expect(lines).toEqual([
    "report-aa: status moved triaged -> released meanwhile: left alone",
    "report-bb: wont_fix failed (feedback service answered 409)",
    "report-cc: wont_fix done",
  ]);
});
