import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface GitRun {
  ok: boolean;
  out: string;
  err: string;
}

export function git(args: string[], cwd?: string): GitRun {
  const run = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { ok: run.exitCode === 0, out: run.stdout.toString().trim(), err: run.stderr.toString().trim() };
}

export function isRepo(dir: string): boolean {
  return git(["rev-parse", "--is-inside-work-tree"], dir).out === "true";
}

export function headCommit(dir: string): string {
  const run = git(["rev-parse", "HEAD"], dir);
  return run.ok ? run.out : "";
}

/**
 * An upstream `~/<path>` is that path under the user's home directory, so one value (a kit.json `upstream` of a kit
 * handed out as files: "keep the bundle at ~/x.bundle") works for every user and machine. Anything else unchanged.
 */
export function expandHome(upstream: string): string {
  if (!upstream.startsWith("~/")) return upstream;
  return join(process.env.HOME || process.env.USERPROFILE || homedir(), upstream.slice(2));
}

/** True for an upstream that can be read without the network. */
export function isLocalUpstream(upstream: string): boolean {
  const path = expandHome(upstream);
  return isAbsolute(path) || path.startsWith(".") || path.startsWith("file://");
}
