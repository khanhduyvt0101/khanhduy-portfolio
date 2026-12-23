import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Exec } from "./types.ts";

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** ULID: 48-bit millisecond time + 80 random bits, Crockford base32, sortable by time. */
export function ulid(now = Date.now()): string {
  let t = now;
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = B32.charAt(t % 32) + time;
    t = Math.floor(t / 32);
  }
  let rand = "";
  for (const b of randomBytes(16)) rand += B32.charAt(b % 32);
  return time + rand;
}

/** Write through a temp file + rename so readers never see half a file. */
export function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

/** Last `lines` lines, at most `chars` characters: what goes back into an agent prompt or a detail file. */
export function tail(text: string, lines = 40, chars = 4000): string {
  const out = text.trimEnd().split("\n").slice(-lines).join("\n");
  return out.length > chars ? out.slice(-chars) : out;
}

/** Kill a command and everything it started: its own process group on POSIX, the process tree on Windows. */
function killTree(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    Bun.spawnSync(["taskkill", "/pid", String(pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // the group is already gone
  }
}

/** Grace between the polite stop and the hard kill of a timed-out command. */
export const KILL_GRACE_S = 10;

/** Process groups started here that still run: a runner stopped from outside takes them down with it. */
const live = new Set<number>();
const interrupts = new Set<(signal: NodeJS.Signals) => void>();
let guarded = false;
/** Let a run unwind after stopping its commands instead of exiting before it records an outcome. */
export function onInterrupt(fn: (signal: NodeJS.Signals) => void): () => void {
  interrupts.add(fn);
  guardExit();
  return () => interrupts.delete(fn);
}
function guardExit(): void {
  if (guarded) return;
  guarded = true;
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.on(sig, () => {
      for (const pid of live) killTree(pid, "SIGKILL");
      if (interrupts.size) {
        for (const interrupt of interrupts) interrupt(sig);
        return;
      }
      process.exit(128 + (sig === "SIGTERM" ? 15 : sig === "SIGINT" ? 2 : 1));
    });
}

const armTimeout = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

export async function realExec(
  cmd: string[],
  opts: NonNullable<Parameters<Exec>[1]> = {},
  schedule = armTimeout,
): ReturnType<Exec> {
  // Bun escapes every `"` of an argument as `\"`, which cmd.exe hands on unchanged: a quoted path in a configured
  // command line would reach the program with the quotes in it. A `shell()` line goes to cmd.exe as written.
  const viaCmd = process.platform === "win32" && cmd[0] === "cmd.exe" && cmd.length === 5;
  // Its own process group: on a timeout the agent host, its model calls and any test server it started all go,
  // not just the shell (a surviving grandchild kept the output pipe open and hung the run for hours).
  const proc = Bun.spawn(viaCmd ? [...cmd.slice(0, 4), `"${cmd[4]}"`] : cmd, {
    windowsVerbatimArguments: viaCmd,
    detached: process.platform !== "win32",
    cwd: opts.cwd,
    env: opts.cleanEnv ? { ...opts.env } : { ...process.env, ...opts.env },
    stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  live.add(proc.pid);
  guardExit();
  const cancel: (() => void)[] = [];
  if (opts.timeoutS) {
    cancel.push(
      schedule(() => {
        timedOut = true;
        killTree(proc.pid, "SIGTERM");
        cancel.push(schedule(() => killTree(proc.pid, "SIGKILL"), KILL_GRACE_S * 1000));
      }, opts.timeoutS * 1000),
    );
  }
  const chunks = { stdout: [] as string[], stderr: [] as string[] };
  const drain = async (name: "stdout" | "stderr", s: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    for await (const part of s) chunks[name].push(dec.decode(part, { stream: true }));
  };
  const drained = Promise.all([drain("stdout", proc.stdout), drain("stderr", proc.stderr)]).catch(() => {});
  const code = await proc.exited;
  // A background child that kept the pipes open must not keep the run waiting: read what is there and go on.
  await Promise.race([drained, Bun.sleep(2000)]);
  if (timedOut || opts.reap) killTree(proc.pid, "SIGKILL");
  live.delete(proc.pid);
  for (const stop of cancel) stop();
  return { code: timedOut ? 124 : code, stdout: chunks.stdout.join(""), stderr: chunks.stderr.join("") };
}

/** Credential shapes that must never reach a message, a detail file or the ledger. */
const SECRETS = [
  /sk-ant-[\w-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_\w{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[\w-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(bearer)\s+[\w.~+/-]{16,}=*/gi,
  // a bare JWT and a URL's user:password (crash reports and logs carry both without a variable name)
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g,
  /(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+(?=@)/gi,
  // `NAME=value` of a credential-named variable, also inside an env dump a tool printed (`\n` escapes in JSONL)
  /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|_KEY|PRIVATE_KEY|CREDENTIALS?|_DSN|COOKIE)[A-Z0-9_]*)=("[^"]*"|'[^']*'|[^\s"'\\]+)/gi,
];

/** Names of variables that hold a credential: their values are redacted wherever they show up. */
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|KEY|CREDENTIAL|COOKIE|AUTH|DSN|PRIVATE/i;

/**
 * Secret values the runner itself holds (standard `security.md` rule 8): every variable of its environment whose name
 * says it is a credential. A value printed without its name (an `env` dump in a tool's output, a token pasted into a
 * summary) is still caught. Short values and plain paths are left alone: they would blank out ordinary words.
 */
export function knownSecrets(env: Record<string, string | undefined> = process.env): string[] {
  const values = Object.entries(env)
    .filter(
      ([k, v]) => SECRET_NAME.test(k) && typeof v === "string" && v.length >= 12 && !/^[/~]/.test(v) && !/\s/.test(v),
    )
    .map(([, v]) => v as string);
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

/**
 * Replace credentials with `[redacted]`: the runner's own secret values, then credential shapes and `NAME=value` of
 * credential-named variables. The one redaction step for everything an agent or a command produced before it is
 * persisted (run file, report log, ledger, research answer) or sent (digests, chat, Watch).
 */
export function scrub(text: string, env: Record<string, string | undefined> = process.env): string {
  if (!text) return text;
  let out = text;
  for (const v of knownSecrets(env)) if (out.includes(v)) out = out.replaceAll(v, "[redacted]");
  for (const re of SECRETS)
    out = out.replace(re, (m: string, name?: string) =>
      name && /=/.test(m) ? `${name}=[redacted]` : name && /^bearer$/i.test(name) ? `${name} [redacted]` : "[redacted]",
    );
  return out;
}

/** The platform shell for commands that come from configuration as one string. */
export const shell = (command: string): string[] =>
  process.platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", command] : ["/bin/sh", "-c", command];

// cmd.exe has no `\"` escape: an embedded quote is doubled, so the quoted region never ends early (as quoteArg in gates).
export const shellQuote = (v: string): string =>
  process.platform === "win32" ? `"${v.replaceAll('"', '""')}"` : `'${v.replaceAll("'", "'\\''")}'`;

/**
 * Fill a command template from configuration: `{name}` becomes the shell-quoted value. An unset value becomes an
 * empty argument; an unknown placeholder is an error, so a typo cannot run a half-filled command.
 */
export function render(template: string, values: Record<string, string | number | null>): string {
  return template.replace(/\{([a-z_]+)\}/g, (_, name: string) => {
    if (!(name in values)) throw new Error(`autopilot: unknown placeholder {${name}} in "${template}"`);
    return shellQuote(String(values[name] ?? ""));
  });
}
