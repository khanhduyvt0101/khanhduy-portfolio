#!/usr/bin/env bun
// Runs INSIDE a sandbox unit (`sandbox/box.ts`), as the box's own uid, before the agent: checks that the box really
// holds (fail closed), forwards 127.0.0.1:<port> to the relay's unix socket (the CLIs speak TCP only; the box has its
// own network namespace, so nothing else is on that loopback), then runs the agent command with the box's stdin.
//   bun inner.ts [--writable] [--post <out dir> --base <sha> [--commit-all <msg> | --commit-tracked <msg>]]
//                [<port>=<unix socket>...] -- <command>
// Exit 78 + a `kit-sandbox: preflight:` line = the box is not what it should be: the runner records
// `sandbox_unavailable` and the session never ran.
// `--writable`: a contained run's phase, whose copy of the tree is its own to change (security.md rule 13).
// `--post`: after the command, the work in the copy leaves the box as one git bundle (`<out>/work.bundle`, the commits
// on top of `--base`); what the command left uncommitted is committed first. The runner fetches the bundle into its
// own repository (never running git in this copy) and trusts nothing else written here.

import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Socket } from "bun";

/** Bytes waiting for one side: written in order, the rest kept until that side drains (no write is dropped). */
class Pipe {
  private queue: Uint8Array[] = [];
  private ending = false;
  constructor(private to: () => Socket<unknown> | null) {}
  push(d: Uint8Array) {
    this.queue.push(new Uint8Array(d));
    this.flush();
  }
  end() {
    this.ending = true;
    this.flush();
  }
  flush() {
    const sock = this.to();
    if (!sock) return;
    while (this.queue.length) {
      const head = this.queue[0] as Uint8Array;
      const n = sock.write(head);
      if (n < head.byteLength) {
        this.queue[0] = head.subarray(Math.max(0, n));
        return; // the rest goes on `drain`
      }
      this.queue.shift();
    }
    if (this.ending) sock.end();
  }
}

/** Forward every connection to `127.0.0.1:port` to the unix socket `sock`, bytes in order, in both directions. */
export function bridge(port: number, sock: string) {
  type Side = { up: Socket<undefined> | null; toUp: Pipe; toClient: Pipe };
  return Bun.listen<Side>({
    hostname: "127.0.0.1",
    port,
    socket: {
      open(s) {
        const side: Side = { up: null, toUp: new Pipe(() => side.up), toClient: new Pipe(() => s) };
        s.data = side;
        Bun.connect({
          unix: sock,
          socket: {
            data: (_u, d) => side.toClient.push(d),
            drain: () => side.toUp.flush(),
            close: () => side.toClient.end(),
            error: () => side.toClient.end(),
          },
        }).then(
          (up) => {
            side.up = up;
            side.toUp.flush();
          },
          () => s.end(),
        );
      },
      data: (s, d) => s.data.toUp.push(d),
      drain: (s) => s.data.toClient.flush(),
      close: (s) => s.data.toUp.end(),
      error: (s) => s.data.toUp.end(),
    },
  });
}

/** What must hold inside the box; the first broken rule, or "" when all hold. */
export function preflight(env: Record<string, string | undefined>, writable = false): string {
  if (process.getuid?.() === 0) return "running as uid 0";
  for (const f of (env.KIT_BOX_CANARIES ?? "").split(":").filter(Boolean)) {
    try {
      accessSync(f, constants.R_OK);
      // a folder counts when it shows something (the folders above the worktree are empty mount points)
      if (!statSync(f).isDirectory() || readdirSync(f).length) return `secret path ${f} is readable`;
    } catch {
      // unreadable or not there: as it should be
    }
  }
  // the system, and the tree itself (a reader's copy is read-only; only `.autopilot/` and /tmp take writes)
  for (const f of [
    "/usr/.kit-box-probe",
    "/etc/.kit-box-probe",
    ...(writable ? [] : [`${process.cwd()}/.kit-box-probe`]),
  ]) {
    try {
      writeFileSync(f, "x");
      return `could write ${f}`;
    } catch {
      // read-only: as it should be
    }
  }
  const nets = netDevices();
  if (nets === null) return "cannot list network devices (/sys/class/net, /proc/net/dev)";
  if (nets.join(",") !== "lo") return `network devices besides lo: ${nets.join(",")}`;
  // no capability left (the local box: an empty bounding set; a build-queue box: setpriv dropped them all)
  const eff = /^CapEff:\s*([0-9a-f]+)$/m.exec(readText("/proc/self/status"))?.[1];
  if (eff !== undefined && /[^0]/.test(eff)) return `capabilities left: ${eff}`;
  // a build-queue box (`remote-job.ts`): its seccomp filter refuses new user namespaces (RestrictNamespaces locally)
  if (env.KIT_BOX_REMOTE === "1") {
    if (eff === undefined) return "cannot read the capabilities (/proc/self/status)";
    const u = spawnSync("unshare", ["-r", "true"], { stdio: "ignore", timeout: 10_000 });
    if (u.status === 0) return "a new user namespace could be made";
  }
  return "";
}

/** The box's network devices: /sys/class/net, else /proc/net/dev (a box without /sys); null = neither readable. */
function netDevices(): string[] | null {
  try {
    return readdirSync("/sys/class/net").sort();
  } catch {}
  try {
    return readText("/proc/net/dev", true)
      .split("\n")
      .slice(2)
      .map((l) => l.split(":")[0]?.trim() ?? "")
      .filter(Boolean)
      .sort();
  } catch {
    return null;
  }
}

function readText(path: string, strict = false): string {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (strict) throw e;
    return "";
  }
}

export interface Post {
  /** where the bundle goes (a folder of the box's own state, outside the copy) */
  out: string;
  /** the commit the phase started from: the bundle holds what is on top of it */
  base: string;
  /** commit what the command left: `all` = every change (a session), `tracked` = changed tracked files (a gate) */
  commit?: { what: "all" | "tracked"; message: string };
}

/** Written into the post folder right before the phase command starts (the box held: preflight passed). */
export const STARTED = ".started";

/** Exit code of a box whose postlude failed (its work could not leave the box). */
export const POST_FAILED = 75;

/**
 * After the phase command, in the copy (cwd): stop a rebase/cherry-pick/merge the command left half done, commit what
 * it left (hooks of the copy run here, inside the box), and write the commits on top of `base` as one bundle. Returns
 * what went wrong ("" = fine); the runner treats a missing bundle as "no new commits".
 */
export function postlude(p: Post, cwd = process.cwd(), env: Record<string, string | undefined> = process.env): string {
  const git = (...a: string[]) =>
    spawnSync("git", a, { cwd, env: env as Record<string, string>, encoding: "utf8", timeout: 600_000 });
  const dir = git("rev-parse", "--absolute-git-dir").stdout.trim();
  if (dir) {
    if (existsSync(join(dir, "rebase-merge")) || existsSync(join(dir, "rebase-apply"))) git("rebase", "--abort");
    if (existsSync(join(dir, "CHERRY_PICK_HEAD"))) git("cherry-pick", "--abort");
    if (existsSync(join(dir, "MERGE_HEAD"))) git("merge", "--abort");
  }
  if (p.commit) {
    const st = git("status", "--porcelain", ...(p.commit.what === "tracked" ? ["--untracked-files=no"] : []));
    if (st.status !== 0) return `git status failed: ${st.stderr.trim().slice(-300)}`;
    if (st.stdout.trim()) {
      // the runner's own files (.autopilot: prompt, ignore list, results) are never part of the change: unstaged after
      // the add (an exclude pathspec fails the add when the product's .gitignore lists .autopilot)
      const added = git("add", p.commit.what === "all" ? "-A" : "-u", "--", ".");
      const add = added.status === 0 ? git("reset", "-q", "--", ".autopilot") : added;
      const staged = add.status === 0 ? git("diff", "--cached", "--quiet").status : 0;
      const c =
        add.status !== 0
          ? add
          : staged === 1
            ? git("commit", "--quiet", "-m", p.commit.message)
            : { ...add, status: staged };
      if (c.status !== 0)
        return `committing what the command left failed: ${(c.stderr || c.stdout).trim().slice(-300)}`;
    }
  }
  mkdirSync(p.out, { recursive: true });
  const ahead = git("rev-list", "--count", `${p.base}..HEAD`).stdout.trim();
  if (ahead === "0" || !ahead) return ahead ? "" : "cannot count the commits on top of the base";
  const b = git("bundle", "create", "--quiet", join(p.out, "work.bundle"), "HEAD", `^${p.base}`);
  return b.status === 0 ? "" : `git bundle failed: ${b.stderr.trim().slice(-300)}`;
}

/** The arguments before `--`: flags, then `<port>=<socket>` maps. */
export function parseArgs(argv: string[]): { writable: boolean; post: Post | null; maps: string[][]; command: string } {
  const cut = argv.indexOf("--");
  const head = cut < 0 ? argv : argv.slice(0, cut);
  const command = cut < 0 ? "" : argv.slice(cut + 1).join(" ");
  let writable = false;
  const post: Partial<Post> = {};
  const maps: string[][] = [];
  for (let i = 0; i < head.length; i++) {
    const a = head[i] as string;
    const next = () => head[++i] ?? "";
    if (a === "--writable") writable = true;
    else if (a === "--post") post.out = next();
    else if (a === "--base") post.base = next();
    else if (a === "--commit-all") post.commit = { what: "all", message: next() };
    else if (a === "--commit-tracked") post.commit = { what: "tracked", message: next() };
    else maps.push(a.split("="));
  }
  return { writable, post: post.out && post.base ? (post as Post) : null, maps, command };
}

if (import.meta.main) {
  const { writable, post, maps, command } = parseArgs(process.argv.slice(2));
  const broken = command ? preflight(process.env, writable) : "no agent command";
  if (broken) {
    console.error(`kit-sandbox: preflight: ${broken}`);
    process.exit(78);
  }
  for (const [port = "", sock = ""] of maps) bridge(Number(port), sock);
  const { KIT_BOX_CANARIES: _, ...env } = process.env;
  // the box held and the command starts now: a build-queue wrapper tells a launcher failure (no marker) from the
  // command's own exit code by this file (`remote-job.ts`)
  if (post) {
    mkdirSync(post.out, { recursive: true });
    writeFileSync(join(post.out, STARTED), "");
  }
  // Codex refuses a CODEX_HOME that does not exist (the box's /tmp starts empty)
  if (env.CODEX_HOME) mkdirSync(env.CODEX_HOME, { recursive: true, mode: 0o700 });
  const p = Bun.spawn(["/bin/sh", "-c", command], { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  const code = await p.exited;
  if (post) {
    const problem = postlude(post, process.cwd(), env);
    if (problem) {
      // the work could not be handed back: never "no change" (the runner fails the phase)
      console.error(`kit-sandbox: post: ${problem}`);
      process.exit(POST_FAILED);
    }
  }
  process.exit(code);
}
