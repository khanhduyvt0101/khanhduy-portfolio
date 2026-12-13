/**
 * Optional stop hook for agent tools that can run a command when the agent stops (the product template wires it
 * for Claude Code in `.claude/settings.json`). Nothing depends on it: AGENTS.md tells every agent to run
 * `bun run gate:fast` before finishing, and pre-push runs the fast gate. Runs the fast gate. A failing gate sends its trimmed output back to the agent (exit 2),
 * at most twice per session; after that the agent is told to report the blocker and may stop.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const MAX_FIX_ROUNDS = 2;
const root = process.env.KIT_PROJECT_DIR ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();

let session = "default";
try {
  const payload = JSON.parse(await Bun.stdin.text()) as { session_id?: string };
  session = (payload.session_id ?? session).replace(/[^A-Za-z0-9_-]/g, "");
} catch {
  // No payload: run the gate anyway.
}

const counter = join(root, ".kit", "cache", "stop-hook", `${session}.rounds`);
const main = resolve(import.meta.dir, "..", "src", "main.ts");
const run = Bun.spawnSync(["bun", main, "gate", "fast", "--dir", root], {
  cwd: root,
  env: { ...process.env },
  stdout: "pipe",
  stderr: "pipe",
});

if (run.exitCode === 0) {
  rmSync(counter, { force: true });
  process.exit(0);
}

let rounds = 0;
try {
  rounds = Number(readFileSync(counter, "utf8")) || 0;
} catch {
  // First failure of this session.
}
const output = `${run.stdout.toString()}${run.stderr.toString()}`.trim();
if (rounds >= MAX_FIX_ROUNDS) {
  rmSync(counter, { force: true });
  console.log(`gate:fast still fails after ${MAX_FIX_ROUNDS} fix rounds. Report this blocker to the user:\n${output}`);
  process.exit(0);
}
mkdirSync(join(root, ".kit", "cache", "stop-hook"), { recursive: true });
writeFileSync(counter, String(rounds + 1));
console.error(
  `gate:fast failed (fix round ${rounds + 1} of ${MAX_FIX_ROUNDS}). Fix it, do not weaken the check:\n${output}`,
);
process.exit(2);
