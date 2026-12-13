import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dropGitHookEnv, gitEnv } from "../../gates/src/git-env.ts";
import { runAgent } from "../src/agent.ts";
import { resolveJob, resolveSettings } from "../src/config.ts";
import { realExec } from "../src/util.ts";

/**
 * The Claude Code and Codex drivers against stand-in CLIs: the flags the runner's limits and the lean toolset
 * become, the usage the runner reads back, and how an error or a quota stop surfaces. The stand-in logs its argv
 * and stdin, then prints what `$STUB_OUT` holds.
 */
const here = import.meta.dir;
// as the runner does at start (main.ts): under a git hook (pre-push) the drivers would otherwise ask the hook's repo
dropGitHookEnv();
const ARGS =
  "--prompt-file {prompt_file} --usage-file {usage_file} --max-turns {max_turns} --max-budget-usd {max_budget_usd} " +
  "--model {model} --effort {effort} --profile {profile} --toolsets {toolsets}";

function setup(driver: "claude-code" | "codex", out: string, exitCode = 0) {
  const dir = mkdtempSync(join(tmpdir(), `kit-driver-${driver}-`));
  const repo = join(dir, "repo");
  Bun.spawnSync(["git", "init", "-q", repo], { env: gitEnv() });
  const stub = join(dir, "stub.sh");
  writeFileSync(
    stub,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat > "${dir}/stdin"\ncat "${dir}/out"\nexit ${exitCode}\n`,
  );
  chmodSync(stub, 0o755);
  writeFileSync(join(dir, "out"), out);
  const bin = driver === "claude-code" ? "KIT_CLAUDE_BIN" : "KIT_CODEX_BIN";
  const s = resolveSettings(
    {
      autopilot: {
        product: "demo",
        agent: { command: `bun ${join(here, driver, "driver.ts")} ${ARGS}`, env: { [bin]: stub } },
      },
    },
    repo,
    {},
  );
  const job = resolveJob({ id: "bugfix", kind: "bugfix", maxTurns: 7, maxBudgetUsd: 3 });
  const go = () =>
    runAgent(s, realExec, { dir: repo, runId: "R1", job, prompt: "fix the bug", maxTurns: 7, timeoutS: 60 });
  return { dir, repo, go, argv: () => readFileSync(join(dir, "argv"), "utf8").trim().split("\n") };
}

const after = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];
const every = (argv: string[], flag: string) => argv.filter((_, i) => argv[i - 1] === flag);

describe("claude-code driver", () => {
  test("limits and lean tools become flags; the JSON result is the usage", async () => {
    const result = {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 4,
      total_cost_usd: 0.42,
      result: "fixed",
      usage: { input_tokens: 900, output_tokens: 120, cache_read_input_tokens: 5000 },
      modelUsage: { "claude-test-1": { inputTokens: 900 } },
    };
    const t = setup("claude-code", JSON.stringify(result));
    const r = await t.go();
    expect(r.code).toBe(0);
    const argv = t.argv();
    expect(argv.slice(0, 3)).toEqual(["-p", "--output-format", "json"]);
    expect(after(argv, "--max-turns")).toBe("7");
    expect(after(argv, "--max-budget-usd")).toBe("3");
    expect(after(argv, "--effort")).toBe("medium");
    expect(after(argv, "--tools")).toBe("Bash,Read,Edit,Write,Glob,Grep");
    expect(after(argv, "--allowedTools")).toBe("Bash,Read,Edit,Write,Glob,Grep");
    expect(after(argv, "--permission-mode")).toBe("dontAsk");
    expect(argv).toContain("--strict-mcp-config");
    // No model and no profile set: the host's default, no empty flag.
    expect(argv).not.toContain("--model");
    expect(argv).not.toContain("--settings");
    expect(readFileSync(join(t.dir, "stdin"), "utf8")).toBe("fix the bug");
    expect(r.usage).toMatchObject({ turns: 4, cost_usd: 0.42, input_tokens: 900, cache_read_tokens: 5000 });
    expect(r.usage?.model).toBe("claude-test-1");
  });

  test("an error result fails the session; a 429 result is a quota stop", async () => {
    const maxed = setup("claude-code", JSON.stringify({ is_error: true, subtype: "error_max_turns", num_turns: 7 }));
    const a = await maxed.go();
    expect(a.code).toBe(1);
    expect(a.quota).toBeNull();
    const limited = setup("claude-code", JSON.stringify({ is_error: true, api_error_status: 429, result: "limit" }));
    expect((await limited.go()).quota).toBe("json status 429");
  });
});

describe("codex driver", () => {
  test("exec with JSON events, a sandbox that can commit, effort; tokens summed", async () => {
    const events = [
      { type: "thread.started", thread_id: "t1" },
      { type: "item.completed", item: { type: "command_execution" } },
      { type: "item.completed", item: { type: "agent_message", text: "fixed" } },
      { type: "turn.completed", usage: { input_tokens: 800, cached_input_tokens: 300, output_tokens: 90 } },
    ];
    const t = setup("codex", events.map((e) => JSON.stringify(e)).join("\n"));
    const r = await t.go();
    expect(r.code).toBe(0);
    const argv = t.argv();
    expect(argv.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(argv).toContain("--ignore-user-config");
    expect(argv).not.toContain("--search");
    expect(after(argv, "--sandbox")).toBe("workspace-write");
    // git answers with the real path (macOS /private/var); a plain repo's git dir and common dir are one folder
    expect(every(argv, "--add-dir")).toEqual([join(realpathSync(t.repo), ".git")]);
    const config = every(argv, "-c");
    expect(config).toEqual([
      'approval_policy="never"',
      "sandbox_workspace_write.network_access=true",
      'model_reasoning_effort="medium"',
    ]);
    expect(argv.at(-1)).toBe("-");
    expect(r.usage).toMatchObject({ turns: 2, input_tokens: 800, cache_read_tokens: 300, output_tokens: 90 });
  });

  test("a linked worktree: its own git dir is writable too (the index lives there)", async () => {
    const t = setup("codex", JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1 } }));
    const env = gitEnv();
    Bun.spawnSync(["git", "-C", t.repo, "commit", "-q", "--allow-empty", "-m", "init"], { env });
    const wt = join(t.dir, "wt");
    Bun.spawnSync(["git", "-C", t.repo, "worktree", "add", "-q", wt, "-b", "ap"], { env });
    const s = resolveSettings(
      {
        autopilot: {
          product: "demo",
          agent: {
            command: `bun ${join(here, "codex", "driver.ts")} ${ARGS}`,
            env: { KIT_CODEX_BIN: join(t.dir, "stub.sh") },
          },
        },
      },
      wt,
      {},
    );
    const job = resolveJob({ id: "bugfix", kind: "bugfix" });
    const r = await runAgent(s, realExec, { dir: wt, runId: "R2", job, prompt: "p", maxTurns: 7, timeoutS: 60 });
    expect(r.code).toBe(0);
    const argv = t.argv();
    const common = join(realpathSync(t.repo), ".git");
    expect(every(argv, "--add-dir")).toEqual([common, join(common, "worktrees", "wt")]);
  });

  test("a failed turn fails the session; a usage-limit message is a quota stop", async () => {
    const t = setup(
      "codex",
      JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit." } }),
    );
    const r = await t.go();
    expect(r.code).toBe(1);
    expect(r.quota).toBe("phrase");
  });
});
