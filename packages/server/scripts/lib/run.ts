/** Quiet process helpers for the deploy scripts: output is shown only when a command fails. */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Return the failure instead of exiting. */
  allowFailure?: boolean;
}

export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export function run(cmd: string[], options: RunOptions = {}): RunResult {
  const [bin, ...args] = cmd;
  if (!bin) throw new Error("empty command");
  const child = spawnSync(bin, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const result = { ok: child.status === 0, stdout: child.stdout ?? "", stderr: child.stderr ?? "" };
  if (!result.ok && !options.allowFailure) {
    console.error(`FAIL ${cmd.join(" ")}\n${tail(result.stdout + result.stderr)}`);
    process.exit(1);
  }
  return result;
}

/**
 * `run` without blocking the event loop, for steps that run side by side (builds of several Workers). Output goes
 * to a temporary file, not a pipe: a step never stalls on a full pipe while this process waits on another call,
 * and only its tail is shown when it fails (then the process exits 1, like `run`).
 */
export function runAsync(cmd: string[], options: RunOptions = {}): Promise<RunResult> {
  const [bin, ...args] = cmd;
  if (!bin) throw new Error("empty command");
  const dir = mkdtempSync(join(tmpdir(), "deploy-step-"));
  const logPath = join(dir, "output.log");
  const fd = openSync(logPath, "w");
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", fd, fd],
    });
    let done = false;
    const finish = (ok: boolean, extra = "") => {
      if (done) return; // "error" and "close" may both fire
      done = true;
      closeSync(fd);
      const output = readFileSync(logPath, "utf8") + extra;
      rmSync(dir, { recursive: true, force: true });
      const result = { ok, stdout: output, stderr: "" };
      if (!ok && !options.allowFailure) {
        console.error(`FAIL ${cmd.join(" ")}\n${tail(output)}`);
        process.exit(1);
      }
      resolve(result);
    };
    child.on("error", (error) => finish(false, String(error)));
    child.on("close", (code) => finish(code === 0));
  });
}

/** Last lines of a command's output: enough to see the error, not the whole log. */
export const tail = (text: string, lines = 30): string => text.trim().split("\n").slice(-lines).join("\n");

export const step = (message: string): void => console.log(`> ${message}`);

/** Value of `--name value` or `--name=value`, else undefined. */
export function option(name: string, argv: string[] = process.argv.slice(2)): string | undefined {
  const inline = argv.find((a) => a.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  const next = i >= 0 ? argv[i + 1] : undefined;
  return next && !next.startsWith("--") ? next : undefined;
}

/** Arguments that are neither flags nor the value of one of `valueOptions`. */
export function positionals(valueOptions: string[], argv: string[] = process.argv.slice(2)): string[] {
  return argv.filter(
    (arg, i) => !arg.startsWith("--") && !valueOptions.includes((argv[i - 1] ?? "").replace(/^--/, "")),
  );
}

export const flag = (name: string, argv: string[] = process.argv.slice(2)): boolean => argv.includes(`--${name}`);

/** Short git sha of HEAD: the release id on Workers, source maps and watch items. */
export function gitRelease(): string {
  const sha = run(["git", "rev-parse", "--short", "HEAD"], { allowFailure: true }).stdout.trim();
  return sha || "unknown";
}
