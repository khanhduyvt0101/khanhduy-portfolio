import { expect, test } from "bun:test";
import { checkAutopilot } from "./src/commands/doctor-checks.ts";

// A product cut-over: trigger + urgent precheck without a watch url failed only at run time.
test("autopilot-watch-url: trigger without a watch url warns, a configured url does not", () => {
  const saved = process.env.WATCH_URL;
  delete process.env.WATCH_URL;
  try {
    const autopilot = { trigger: { job: "bugfix-urgent" }, jobs: [{ id: "bugfix-urgent", kind: "bugfix" }] };
    const missing: { id: string }[] = [];
    checkAutopilot("/nonexistent", { autopilot } as never, missing as never);
    expect(missing.map((f) => f.id)).toContain("autopilot-watch-url");
    const set: { id: string }[] = [];
    checkAutopilot("/nonexistent", { autopilot, services: { watch: { url: "http://w" } } } as never, set as never);
    expect(set.map((f) => f.id)).not.toContain("autopilot-watch-url");
  } finally {
    if (saved !== undefined) process.env.WATCH_URL = saved;
  }
});
