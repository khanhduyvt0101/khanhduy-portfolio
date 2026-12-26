#!/usr/bin/env bun
/**
 * Stand-in for the kit CLI in tests: answers by the contract {status, reason, data, next}. Every call is logged to
 * `$FAKE_DIR/kit-calls`; `$FAKE_DIR/gate-fails` holds how many more times `gate full` should fail; `gate-dirties` how
 * many more gate runs rewrite README.md; `preflight-fails` makes `doctor release` report an env finding;
 * `gate-status` holds the forge's `kit/gate-full` state of any commit (absent = success; `unreadable` = the read
 * fails, e.g. forge down), and a gate run asked to post its status writes `success` there.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const dir = process.env.FAKE_DIR ?? ".";
// ` [status]`: the call asked the gate to post its commit status (KIT_GATE_STATUS=1, the pre-merge proof).
appendFileSync(join(dir, "kit-calls"), `${args.join(" ")}${process.env.KIT_GATE_STATUS === "1" ? " [status]" : ""}\n`);
// `$FAKE_DIR/gate-env`: the variable names each gate run saw (an untrusted run's gate gets the allow-list only)
if (args[0] === "gate")
  appendFileSync(join(dir, "gate-env"), `${args[1]}: ${Object.keys(process.env).sort().join(" ")}\n`);
const answer = (code: number, status: string, reason: string, data: unknown, next: string[] = []): never => {
  console.log(JSON.stringify({ status, reason, data, next }));
  process.exit(code);
};

const reports = existsSync(join(dir, "reports.json"))
  ? (JSON.parse(readFileSync(join(dir, "reports.json"), "utf8")) as { id: string }[])
  : null;
if (args[0] === "context")
  answer(0, "ok", "", {
    briefing: `## watch\nTop issue DEMO-7: TypeError in checkout (41 users).${reports ? `\n## feedback\n${reports.map((r) => r.id).join(" ")}` : ""}`,
    // the structured reply the runner reads the run's Watch issues from (security.md rule 17)
    providers: {
      // `$FAKE_DIR/no-watch-ids`: the briefing lists no issue (a `Fixes:` trailer then names one the run was not given)
      watch: {
        available: true,
        channel: "watch-errors",
        data: { urgent: [], open: existsSync(join(dir, "no-watch-ids")) ? [] : [{ short_id: "DEMO-7" }] },
      },
      // `$FAKE_DIR/reports.json`: the user reports the briefing gives in full (rule 17)
      ...(reports ? { feedback: { available: true, channel: "feedback", data: { reports } } } : {}),
    },
  });
if (args[0] === "doctor" && args[1] === "release") {
  // `$FAKE_DIR/preflight-fails`: the machine cannot release (one env finding).
  if (existsSync(join(dir, "preflight-fails"))) {
    const finding = {
      id: "release-origin",
      severity: "error",
      message: "cannot read origin with this user's git credentials",
    };
    answer(5, "error", `release preflight (env): release-origin: ${finding.message}`, {
      class: "env",
      findings: [finding],
    });
  }
  answer(0, "ok", "", { class: "env", findings: [] });
}
// `$FAKE_DIR/pr.json`: the forge's view of any PR ({state, mergeCommit}); absent = no forge.
if (args[0] === "forge" && args[1] === "pr" && args[2] === "view") {
  const file = join(dir, "pr.json");
  if (!existsSync(file)) answer(1, "error", "no-remote: no forge", { error: "no-remote" });
  answer(0, "ok", "", { pr: JSON.parse(readFileSync(file, "utf8")) });
}
// `forge pr close`: the PR in pr.json is closed (the call itself is in kit-calls)
if (args[0] === "forge" && args[1] === "pr" && args[2] === "close") {
  const file = join(dir, "pr.json");
  if (!existsSync(file)) answer(1, "error", "no-remote: no forge", { error: "no-remote" });
  const pr = { ...JSON.parse(readFileSync(file, "utf8")), state: "closed" };
  writeFileSync(file, JSON.stringify(pr));
  answer(0, "ok", "", { pr });
}
if (args[0] === "forge" && args[1] === "status" && args[2] === "get") {
  const file = join(dir, "gate-status");
  // absent: the forge shows the head proven (most tests are not about the proof)
  const state = existsSync(file) ? readFileSync(file, "utf8").trim() : "success";
  if (state === "unreadable") answer(1, "error", "forge-error: HTTP 502", { error: "forge-error" });
  answer(0, "ok", "", { context: "kit/gate-full", state });
}
if (args[0] === "forge" && args[1] === "status" && args[2] === "set") {
  const file = join(dir, "gate-status");
  if (existsSync(file) && readFileSync(file, "utf8").trim() === "unreadable")
    answer(1, "error", "forge-error: HTTP 502", { error: "forge-error" });
  writeFileSync(join(dir, "gate-status"), `${args[args.indexOf("--state") + 1]}\n`);
  answer(0, "ok", "", {});
}
// `gate-status-old-kit`: the product's kit gates without posting its status (the runner posts it itself).
if (
  args[0] === "gate" &&
  process.env.KIT_GATE_STATUS === "1" &&
  existsSync(join(dir, "gate-status")) &&
  readFileSync(join(dir, "gate-status"), "utf8").trim() !== "unreadable" &&
  !existsSync(join(dir, "gate-status-old-kit"))
) {
  // `gate-fails-on-status`: the pre-merge gate fails (and posts failure).
  const red = existsSync(join(dir, "gate-fails-on-status"));
  writeFileSync(join(dir, "gate-status"), red ? "failure\n" : "success\n");
  if (red) answer(5, "error", "gate full failed: server:test", { steps: [{ id: "server:test", status: "failed" }] });
}
// `$FAKE_DIR/gate-queued`: how many more `gate full` calls are stopped by the runner's budget while remote lanes
// still wait in a build queue (the runner's exec timeout: exit 124, no verdict on stdout).
if (args[0] === "gate" && args[1] === "full" && existsSync(join(dir, "gate-queued"))) {
  const queued = Number(readFileSync(join(dir, "gate-queued"), "utf8").trim()) || 0;
  if (queued > 0) {
    writeFileSync(join(dir, "gate-queued"), `${queued - 1}\n`);
    process.exit(124);
  }
}
// `$FAKE_DIR/gate-queue-fails`: how many more `gate full` calls the build queue drops (no gate JSON, exit 76).
if (args[0] === "gate" && args[1] === "full" && existsSync(join(dir, "gate-queue-fails"))) {
  const left = Number(readFileSync(join(dir, "gate-queue-fails"), "utf8").trim()) || 0;
  if (left > 0) {
    writeFileSync(join(dir, "gate-queue-fails"), `${left - 1}\n`);
    answer(76, "error", "gate full: build queue returned no gate JSON (exit 76)", { gate: "full" });
  }
}
// `$FAKE_DIR/gate-host-left`: in the sandbox (KIT_GATE_HOST_STEPS set) the change touches those steps: skipped as
// `needs host`, no step failed (the gate's "passed, incomplete" verdict, exit 5). `gate-host-left-after`: one more
// step ordered after them is skipped too (it inherits their `needs`).
if (args[0] === "gate" && process.env.KIT_GATE_HOST_STEPS && existsSync(join(dir, "gate-host-left"))) {
  const ids = process.env.KIT_GATE_HOST_STEPS.split(",");
  const reason = "needs host outside-sandbox";
  const needs = ["outside-sandbox"];
  const after = existsSync(join(dir, "gate-host-left-after"))
    ? [{ id: "e2e", status: "skipped", reason: `after ${ids[0]}: skipped`, needs }]
    : [];
  answer(5, "error", `gate ${args[1]} incomplete`, {
    ok: true,
    incomplete: true,
    needs,
    needsHost: ids.map((id) => `${id} (${reason})`),
    steps: [...ids.map((id) => ({ id, status: "skipped", reason, needs })), ...after],
  });
}
if (args[0] === "gate") {
  // `$FAKE_DIR/gate-dirties`: a green gate step rewrites a tracked file (generated types), as many times as it says.
  const dirties = join(dir, "gate-dirties");
  const times = existsSync(dirties) ? Number(readFileSync(dirties, "utf8").trim()) || 0 : 0;
  if (times > 0) {
    writeFileSync(dirties, `${times - 1}\n`);
    appendFileSync("README.md", `generated ${times}\n`);
  }
  const fails = join(dir, "gate-fails");
  const left = existsSync(fails) ? Number(readFileSync(fails, "utf8").trim()) || 0 : 0;
  if (args[1] === "full" && left > 0) {
    writeFileSync(fails, `${left - 1}\n`);
    const steps = [{ id: "server:test", status: "failed", output: "expected 200, got 500" }];
    answer(5, "error", "gate full failed: server:test", { steps }, ["kit gate full --json"]);
  }
  answer(0, "ok", "", { gate: args[1] });
}
answer(1, "error", "unknown", {});
