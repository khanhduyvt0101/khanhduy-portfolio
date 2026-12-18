#!/usr/bin/env bun
/**
 * Agent driver for Codex CLI (`autopilot.agent.command`, README in this folder). One `exec` session in the current
 * directory, prompt on stdin, events as JSONL; the token counts of its `turn.completed` events are summed into
 * `--usage-file`. Codex has no turn or budget flag: the runner's time limit bounds the session, and cost is unknown.
 * The events name no model: the ledger shows one
 * only when the job sets `model`. Flags verified against codex-cli 0.174.0
 * `exec --help`; check them again after an update.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { driverArgs, orExit, type RunProfile, restFor, runProfileOrExit, splitToolsets } from "../driver-args.ts";

/**
 * The sandbox of a session. Operator: `KIT_CODEX_SANDBOX` or `workspace-write`. A run fed by outsiders' text never
 * gets more than `workspace-write` (decision layer, `security.md`), unless the runner already started it inside an OS
 * sandbox (`KIT_RUN_SANDBOXED=1`, where Codex's own sandbox cannot nest).
 */
export function codexSandbox(profile: RunProfile, env: Record<string, string | undefined> = process.env): string {
  const asked = env.KIT_CODEX_SANDBOX || "workspace-write";
  if (profile === "operator" || env.KIT_RUN_SANDBOXED === "1") return asked;
  return asked === "read-only" ? "read-only" : "workspace-write";
}

export function codexArgs(
  a: ReturnType<typeof driverArgs>,
  gitDirs: string[],
  profile: RunProfile = "operator",
  env: Record<string, string | undefined> = process.env,
): string[] {
  const top = splitToolsets(a.toolsets).includes("web") && profile !== "reader" ? ["--search"] : [];
  const args = [...top, "exec", "--json", "--ephemeral"];
  // Lean session (`autopilot.md` rule 11): a named profile layered on the user's config, or no user config at all
  // (no MCP servers or connectors from it). Codex's own shell and patch tools are the `terminal,file` toolsets.
  // A run fed by outsiders' text never loads the user's config (it could widen the sandbox).
  args.push(...(a.profile && profile === "operator" ? ["--profile", a.profile] : ["--ignore-user-config"]));
  // Nobody answers an approval in a scheduled run: the CLI must not ask (0.174.0 rejected each ask, the commit failed).
  args.push("-c", 'approval_policy="never"');
  // Writes stay in the worktree plus its git dirs. A linked worktree keeps its index under the common dir's
  // `worktrees/<name>`, which the sandbox keeps read-only unless that dir is named too (0.174.0: the common dir alone
  // gave "index.lock: Read-only file system"). Jobs read watch, the Cashbook and the remote gate: network on.
  // A reader answers from the code it has: no network for its commands.
  const sandbox = codexSandbox(profile, env);
  args.push("--sandbox", sandbox);
  if (sandbox === "workspace-write")
    args.push("-c", `sandbox_workspace_write.network_access=${profile === "reader" ? "false" : "true"}`);
  for (const d of [...new Set(gitDirs.filter(Boolean))]) args.push("--add-dir", d);
  if (a.model) args.push("--model", a.model);
  if (a.effort) args.push("-c", `model_reasoning_effort="${a.effort}"`);
  // Inside the runner's OS sandbox the model is reached only through its relay (no credential in the session):
  // a provider pointing there, with the placeholder key the box sets.
  if (env.KIT_RUN_SANDBOXED === "1" && /^http:\/\/127\.0\.0\.1:\d+$/.test(env.KIT_MODEL_URL ?? ""))
    args.push(
      "-c",
      'model_provider="kit_relay"',
      "-c",
      `model_providers.kit_relay={name="kit relay",base_url="${env.KIT_MODEL_URL}/v1",wire_api="responses",env_key="KIT_MODEL_KEY"}`,
    );
  return [...args, ...restFor(a.rest, profile), "-"];
}

/** Sum of the JSONL events: tokens of each completed turn, one turn per completed item, the first error. */
export function codexUsage(jsonl: string, model: string) {
  const u = { turns: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, model: model || null };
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

/**
 * What the driver prints for the runner's run file: the session's own last messages, never the raw events. A tool
 * event carries the command's whole output (an `env` dump with the model key landed in a run file that way), so tool
 * events are named by type only.
 */
export function codexTail(jsonl: string, max = 4000): string {
  const lines: string[] = [];
  for (const line of jsonl.split("\n")) {
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const item = (e.item ?? {}) as Record<string, unknown>;
    if (e.type === "item.completed" && item.type === "agent_message" && typeof item.text === "string")
      lines.push(item.text);
    else if (typeof e.type === "string")
      lines.push(`[${e.type}${typeof item.type === "string" ? ` ${item.type}` : ""}]`);
  }
  return lines.slice(-20).join("\n").slice(-max);
}

if (import.meta.main) {
  const a = driverArgs(process.argv.slice(2));
  const profile = runProfileOrExit();
  const git = (flag: string) => {
    const r = Bun.spawnSync(["git", "rev-parse", flag], { stdout: "pipe", stderr: "ignore" });
    return r.exitCode === 0 ? resolve(r.stdout.toString().trim()) : "";
  };
  const p = Bun.spawn(
    [
      process.env.KIT_CODEX_BIN || "codex",
      ...orExit(() => codexArgs(a, [git("--git-common-dir"), git("--absolute-git-dir")], profile)),
    ],
    {
      // the agent works on the product tree, never under a Kit pin (see the claude-code driver)
      env: (({ KIT_PIN: _pin, ...rest }) => rest)(process.env),
      stdin: new Blob([readFileSync(a.promptFile)]),
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const out = await new Response(p.stdout).text();
  const code = await p.exited;
  const { usage, error } = codexUsage(out, a.model);
  if (a.usageFile) writeFileSync(a.usageFile, JSON.stringify(usage));
  console.log(error ? `codex: ${error}` : codexTail(out));
  process.exit(code !== 0 ? code : error ? 1 : 0);
}
