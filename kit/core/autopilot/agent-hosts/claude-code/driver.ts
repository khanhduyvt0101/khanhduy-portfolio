#!/usr/bin/env bun
/**
 * Agent driver for Claude Code (`autopilot.agent.command`, README in this folder). One non-interactive session in
 * the current directory: prompt from `--prompt-file`, the runner's limits as flags, the lean toolset mapped to
 * Claude Code tool names, and its JSON result written to `--usage-file` (the runner reads turns, tokens and cost
 * from it). Exit: the CLI's own code, or 1 when its result says it ended in an error (max turns, budget).
 * Flags verified against Claude Code 2.1.332 `--help`; check them again after an update.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { driverArgs, splitToolsets } from "../driver-args.ts";

/** Kit toolset names (the lean default is `terminal,file`) -> Claude Code tool names. Unknown names pass as-is. */
export const CLAUDE_TOOLS: Record<string, string[]> = {
  terminal: ["Bash"],
  file: ["Read", "Edit", "Write", "Glob", "Grep"],
  web: ["WebFetch", "WebSearch"],
};

export function claudeArgs(a: ReturnType<typeof driverArgs>): string[] {
  const tools = [...new Set(splitToolsets(a.toolsets).flatMap((t) => CLAUDE_TOOLS[t] ?? [t]))].join(",");
  const args = ["-p", "--output-format", "json", "--no-session-persistence"];
  // Lean session (`autopilot.md` rule 11): only these tools, granted without a prompt; nothing else is asked for.
  args.push("--tools", tools, "--allowedTools", tools, "--permission-mode", "dontAsk");
  // No MCP servers, skills or slash commands; settings and CLAUDE.md of the repo only (not the user's).
  args.push("--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "project");
  if (a.maxTurns) args.push("--max-turns", a.maxTurns);
  if (Number(a.maxBudgetUsd) > 0) args.push("--max-budget-usd", a.maxBudgetUsd);
  if (a.model) args.push("--model", a.model);
  if (a.effort) args.push("--effort", a.effort);
  // `{profile}` = a settings file of the unattended profile (permissions, model, env), optional.
  if (a.profile) args.push("--settings", a.profile);
  return [...args, ...a.rest];
}

if (import.meta.main) {
  const a = driverArgs(process.argv.slice(2));
  const bin = process.env.KIT_CLAUDE_BIN || "claude";
  const p = Bun.spawn([bin, ...claudeArgs(a)], {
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
  if (result && a.usageFile) writeFileSync(a.usageFile, JSON.stringify(result));
  // The final answer goes to the run's detail file; the usage numbers are in the usage file.
  console.log(result ? `${result.subtype ?? ""} ${String(result.result ?? "").slice(-4000)}` : out.slice(-4000));
  process.exit(code !== 0 ? code : result?.is_error ? 1 : result ? 0 : 1);
}
