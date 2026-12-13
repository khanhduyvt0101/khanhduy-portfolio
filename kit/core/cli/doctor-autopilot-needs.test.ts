import { expect, test } from "bun:test";
import { checkAutopilot } from "./src/commands/doctor-checks.ts";

// Two product cut-overs: gate steps take `host: "buildq"`, doctor rejected the same name in a job's needs.
test("autopilot needs take any capability name a gate step's host takes; a malformed name is still an error", () => {
  const findings: { id: string; message: string }[] = [];
  const jobs = [
    { id: "release", kind: "release", needs: ["buildq", "macos"] },
    { id: "nightly", kind: "extended", needs: ["Bad Cap"] },
  ];
  checkAutopilot("/nonexistent", { autopilot: { agent: { command: "x" }, jobs } } as never, findings as never);
  expect(findings.filter((f) => f.id === "autopilot-job").map((f) => f.message)).toEqual([
    'job nightly: "Bad Cap" is not a capability name (lowercase letters, digits, . _ -; as in KIT_HOST_CAPS)',
  ]);
});
