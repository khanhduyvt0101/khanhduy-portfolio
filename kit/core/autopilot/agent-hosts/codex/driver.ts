#!/usr/bin/env bun
/**
 * Agent driver for Codex CLI (`autopilot.agent.command`, README in this folder). One `exec` session in the current
 * directory, prompt on stdin, events as JSONL; the token counts of its `turn.completed` events are summed into
 * `--usage-file`. Codex has no turn or budget flag: the runner's time limit bounds the session, and cost stays 0
 * unless the account bills per token (then read it from the provider). The events name no model: the ledger shows one
 * only when the job sets `model`. Flags verified against codex-cli 0.174.0
 * `exec --help`; check them again after an update.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { driverArgs, splitToolsets } from "../driver-args.ts";

export function codexArgs(a: ReturnType<typeof driverArgs>, gitDirs: string[]): string[] {
  const top = splitToolsets(a.toolsets).includes("web") ? ["--search"] : [];
  const args = [...top, "exec", "--json", "--ephemeral"];
  // Lean session (`autopilot.md` rule 11): a named profile layered on the user's config, or no user config at all
  // (no MCP servers or connectors from it). Codex's own shell and patch tools are the `terminal,file` toolsets.
  args.push(...(a.profile ? ["--profile", a.profile] : ["--ignore-user-config"]));
  // Nobody answers an approval in a scheduled run: the CLI must not ask (0.174.0 rejected each ask, the commit failed).
  args.push("-c", 'approval_policy="never"');
  // Writes stay in the worktree plus its git dirs. A linked worktree keeps its index under the common dir's
  // `worktrees/<name>`, which the sandbox keeps read-only unless that dir is named too (0.174.0: the common dir alone
  // gave "index.lock: Read-only file system"). Jobs read watch, the Cashbook and the remote gate: network on.
  const sandbox = process.env.KIT_CODEX_SANDBOX || "workspace-write";
  args.push("--sandbox", sandbox);
  if (sandbox === "workspace-write") args.push("-c", "sandbox_workspace_write.network_access=true");
  for (const d of [...new Set(gitDirs.filter(Boolean))]) args.push("--add-dir", d);
  if (a.model) args.push("--model", a.model);
  if (a.effort) args.push("-c", `model_reasoning_effort="${a.effort}"`);
  return [...args, ...a.rest, "-"];
}

/** Sum of the JSONL events: tokens of each completed turn, one turn per completed item, the first error. */
export function codexUsage(jsonl: string, model: string) {
  const u = { turns: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cost_usd: 0, model: model || null };
  let error = "";
  for (const line of jsonl.split("\n")) {
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (e.type === "item.completed") u.turns++;
    if (e.type === "turn.completed" && typeof e.usage === "object" && e.usage) {
      const n = e.usage as Record<string, number>;
      u.input_tokens += n.input_tokens ?? 0;
      u.output_tokens += n.output_tokens ?? 0;
      u.cache_read_tokens += n.cached_input_tokens ?? 0;
    }
    if ((e.type === "turn.failed" || e.type === "error") && !error) {
      const err = (e.error ?? e) as Record<string, unknown>;
      error = String(err.message ?? "codex error");
    }
  }
  return { usage: u, error };
}

if (import.meta.main) {
  const a = driverArgs(process.argv.slice(2));
  const git = (flag: string) => {
    const r = Bun.spawnSync(["git", "rev-parse", flag], { stdout: "pipe", stderr: "ignore" });
    return r.exitCode === 0 ? resolve(r.stdout.toString().trim()) : "";
  };
  const p = Bun.spawn(
    [process.env.KIT_CODEX_BIN || "codex", ...codexArgs(a, [git("--git-common-dir"), git("--absolute-git-dir")])],
    {
      stdin: new Blob([readFileSync(a.promptFile)]),
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const out = await new Response(p.stdout).text();
  const code = await p.exited;
  const { usage, error } = codexUsage(out, a.model);
  if (a.usageFile) writeFileSync(a.usageFile, JSON.stringify(usage));
  const last = out.trim().split("\n").slice(-20).join("\n");
  console.log(error ? `codex: ${error}` : last.slice(-4000));
  process.exit(code !== 0 ? code : error ? 1 : 0);
}
