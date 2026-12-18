#!/usr/bin/env bun
/**
 * Agent driver for Claude Code (`autopilot.agent.command`, README in this folder). One non-interactive session in
 * the current directory: prompt from `--prompt-file`, the runner's limits as flags, the lean toolset mapped to
 * Claude Code tool names, and its JSON result written to `--usage-file` (the runner reads turns, tokens and cost
 * from it). Exit: the CLI's own code, or 1 when its result says it ended in an error (max turns, budget).
 * Flags verified against Claude Code 2.1.332 `--help`; check them again after an update.
 */
import { readFileSync, writeFileSync } from "node:fs";
import {
  driverArgs,
  orExit,
  type RunProfile,
  restFor,
  runProfileOrExit,
  splitToolsets,
  trustedFile,
} from "../driver-args.ts";

/** Kit toolset names (the lean default is `terminal,file`) -> Claude Code tool names. Unknown names pass as-is. */
export const CLAUDE_TOOLS: Record<string, string[]> = {
  terminal: ["Bash"],
  file: ["Read", "Edit", "Write", "Glob", "Grep"],
  web: ["WebFetch", "WebSearch"],
};

/** Tools a `reader` session never gets (it answers; it changes no file and fetches nothing). */
const READER_DENY = new Set(["Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"]);

export function claudeArgs(a: ReturnType<typeof driverArgs>, profile: RunProfile = "operator"): string[] {
  const all = [...new Set(splitToolsets(a.toolsets).flatMap((t) => CLAUDE_TOOLS[t] ?? [t]))];
  const tools = (profile === "reader" ? all.filter((t) => !READER_DENY.has(t)) : all).join(",");
  const args = ["-p", "--output-format", "json", "--no-session-persistence"];
  // Lean session (`autopilot.md` rule 11): only these tools, granted without a prompt; nothing else is asked for.
  args.push("--tools", tools, "--allowedTools", tools, "--permission-mode", "dontAsk");
  // No MCP servers, skills or slash commands; settings and CLAUDE.md of the repo only (not the user's).
  // A run fed by outsiders' text loads no settings file of the repo: the session could have written one itself.
  const sources = profile === "operator" ? "project" : "";
  args.push("--strict-mcp-config", "--disable-slash-commands", "--setting-sources", sources);
  if (a.maxTurns) args.push("--max-turns", a.maxTurns);
  if (Number(a.maxBudgetUsd) > 0) args.push("--max-budget-usd", a.maxBudgetUsd);
  if (a.model) args.push("--model", a.model);
  if (a.effort) args.push("--effort", a.effort);
  // `{profile}` = a settings file of the unattended profile (permissions, model, env), optional.
  // A restricted run loads it only from outside the working tree, and refuses owner flags that would widen it.
  if (a.profile) args.push("--settings", trustedFile(a.profile, profile));
  return [...args, ...restFor(a.rest, profile)];
}

/**
 * What the usage file says a session cost. `--cost plan`: the login is a subscription plan (a setup token), so the
 * CLI's `total_cost_usd` is a list-price estimate, not money spent: the run costs 0 (the plan fee is allocated by run
 * count) and the estimate stays as `list_cost_usd`. Default `api`: the CLI's number, as before.
 */
export function usageOf(result: Record<string, unknown>, cost = ""): Record<string, unknown> {
  if (cost === "" || cost === "api") return result;
  if (cost !== "plan") throw new Error(`driver: --cost must be plan or api, got ${JSON.stringify(cost.slice(0, 20))}`);
  return { ...result, cost_usd: 0, list_cost_usd: result.total_cost_usd ?? null };
}

if (import.meta.main) {
  const a = driverArgs(process.argv.slice(2));
  const profile = runProfileOrExit();
  orExit(() => usageOf({}, a.cost));
  const bin = process.env.KIT_CLAUDE_BIN || "claude";
  // the agent works on the product tree, never under a Kit pin (a thin product's stub started this driver through
  // kit-release; the product's vendored rollout refuses a pin that is not its own)
  const { KIT_PIN: _pin, ...env } = process.env;
  const p = Bun.spawn([bin, ...orExit(() => claudeArgs(a, profile))], {
    env,
    stdin: new Blob([readFileSync(a.promptFile)]),
    stdout: "pipe",
    stderr: "inherit",
  });
  const out = await new Response(p.stdout).text();
  const code = await p.exited;
  let result: Record<string, unknown> | null = null;
  try {
    result = JSON.parse(out.trim().split("\n").pop() ?? "") as Record<string, unknown>;
  } catch {
    result = null;
  }
  if (result && a.usageFile) writeFileSync(a.usageFile, JSON.stringify(usageOf(result, a.cost)));
  // The final answer goes to the run's detail file; the usage numbers are in the usage file.
  console.log(result ? `${result.subtype ?? ""} ${String(result.result ?? "").slice(-4000)}` : out.slice(-4000));
  process.exit(code !== 0 ? code : result?.is_error ? 1 : result ? 0 : 1);
}
