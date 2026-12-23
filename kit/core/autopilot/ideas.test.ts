import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveJob } from "./src/config.ts";
import { featurePrecheck } from "./src/feature-precheck.ts";
import { ideaBudget, ideaPrompt, noteIdea, opensOwnIdea, readIdeas, weekOf } from "./src/ideas.ts";
import type { SignalReport } from "./src/signal.ts";

// Owner rule (autopilot.md rule 18): requests first and uncapped; own ideas only with a budget, at most N a week.
const TZ = "Asia/Ho_Chi_Minh";
const tmp = () => mkdtempSync(join(tmpdir(), "kit-ideas-"));
const state = (limit = 3) => ({ stateDir: tmp(), product: "demo", limit, timezone: TZ });
const at = (iso: string) => Date.parse(iso);
const MON = at("2026-12-21T07:00:00Z");
const ask = { id: "r-1", kind: "idea", status: "new", created_at: 0 } as SignalReport;
const reports = (list: SignalReport[]) => ({ reports: async () => ({ reports: list, classify: () => null }) });
const env = { KIT_PRODUCT: "demo" };

describe("own ideas of a feature job", () => {
  test("default: no budget, the precheck answers as before and never marks an own idea", async () => {
    expect(resolveJob({ id: "feature", kind: "feature" })).not.toHaveProperty("ownIdeasPerWeek");
    expect(await featurePrecheck(tmp(), env, reports([]))).toEqual({
      code: 1,
      line: "feature precheck: no real-user request for demo",
    });
    expect(ideaPrompt(0, null)).toBe("");
    for (const bad of [-1, 1.5, 21])
      expect(() => resolveJob({ id: "feature", kind: "feature", ownIdeasPerWeek: bad })).toThrow("ownIdeasPerWeek");
    expect(() => resolveJob({ id: "bugfix", kind: "bugfix", ownIdeasPerWeek: 1 })).toThrow("ownIdeasPerWeek");
  });

  test("three ideas a week, then none until Monday; requests are never capped or counted", async () => {
    const s = state();
    const open = (list: SignalReport[], now: number) => featurePrecheck(tmp(), env, reports(list), s, now);
    for (let i = 0; i < 3; i++) {
      const now = MON + i * 86_400_000;
      const r = await open([], now);
      expect([r.code, r.line.split("\n")[1]]).toEqual([0, `KIT_OWN_IDEA: ${i}/3`]);
      noteIdea(s, { runId: `R${i}`, own: opensOwnIdea(r.line), id: `F-${i}`, failed: false }, now);
    }
    const thu = MON + 3 * 86_400_000;
    expect((await open([], thu)).code).toBe(1);
    const asked = await open([ask], thu);
    expect([asked.code, opensOwnIdea(asked.line)]).toEqual([0, false]);
    noteIdea(s, { runId: "R9", own: false, id: "F-9", failed: false }, thu);
    expect(readIdeas(s.stateDir, "demo")).toHaveLength(3);
    // Sunday 23:59 in the timezone is still this week, one minute later is the next one
    expect((await open([], at("2026-12-27T16:59:00Z"))).code).toBe(1);
    expect((await open([], at("2026-12-27T17:00:00Z"))).code).toBe(0);
    expect(weekOf(at("2026-12-27T16:59:00Z"), TZ)).toBe("2026-12-21");
    expect(weekOf(at("2026-12-27T17:00:00Z"), TZ)).toBe("2026-12-28");
  });

  test("one idea counts once: retry, resume and a session that died; a run that picks nothing is free", async () => {
    const s = state(1);
    const note = (r: Parameters<typeof noteIdea>[1], now = MON) => noteIdea(s, r, now);
    note({ runId: "A", own: true, id: null, failed: false }); // nothing strong enough
    expect(ideaBudget(s, MON).left).toBe(1);
    note({ runId: "B", own: true, id: null, failed: true }); // timed out: an unnamed slot
    expect(ideaBudget(s, MON)).toMatchObject({ left: 0, unfinished: null });
    note({ runId: "C", earlier: ["B"], own: false, id: null, failed: true }); // its resume
    note({ runId: "D", own: true, id: "F-1", failed: true }); // the next idea takes the slot over
    let b = ideaBudget(s, MON);
    expect([b.started.map((i) => i.id), b.left, b.unfinished]).toEqual([["F-1"], 0, null]); // 3 runs: enough
    const t = state(1);
    noteIdea(t, { runId: "A", own: true, id: "F-2", failed: true }, MON);
    b = ideaBudget(t, MON);
    expect([b.left, b.unfinished?.id]).toEqual([0, "F-2"]);
    expect((await featurePrecheck(tmp(), env, reports([]), t, MON)).code).toBe(0); // may be finished
    expect(ideaPrompt(1, b)).toContain("unfinished: F-2");
    noteIdea(t, { runId: "B", earlier: ["A"], own: false, id: null, failed: false }, MON);
    b = ideaBudget(t, MON);
    expect([b.started.length, b.unfinished]).toEqual([1, null]);
    expect((await featurePrecheck(tmp(), env, reports([]), t, MON)).code).toBe(1);
  });

  test("a count that cannot be read opens nothing", async () => {
    const s = state();
    mkdirSync(join(s.stateDir, "ideas"));
    writeFileSync(join(s.stateDir, "ideas", "demo.json"), "{");
    expect((await featurePrecheck(tmp(), env, reports([]), s, MON)).code).toBe(2);
    expect((await featurePrecheck(tmp(), env, reports([ask]), s, MON)).code).toBe(0);
  });
});
