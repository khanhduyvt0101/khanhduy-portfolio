#!/usr/bin/env bun
// The JOB side of a contained run's gate phase on the build queue (standard `security.md` rule 13; `remote.ts` is the
// runner side). It runs from the runner's own pinned Kit revision (`/opt/kit/releases/<sha>`, read-only), never from
// the tree, as root of its OWN throw-away micro-VM (a build-queue lane that starts one VM per job and honours
// the `root` cap). That root is only the trusted wrapper; the tree's code runs as BOX_UID with no capabilities:
//   1. the base's dependencies are installed in a separate checkout of the base commit (network on; base files only,
//      the same trust as the runner installing its own base worktree), as the lane's normal user;
//   2. the head is a fresh copy at the worktree's own path, the base's `node_modules` placed as the local box does
//      (`contained.ts placeDependencies`), the base's `kit/` and the pinned revision bound read-only;
//   3. `bwrap` as root (no user namespace, so a fresh /proc mounts) gives it a new mount, pid, net (lo only), ipc,
//      uts and cgroup namespace, an empty root with the system dirs read-only, its own /tmp, and a seccomp filter that
//      refuses new user namespaces; `setpriv` drops to BOX_UID with every capability gone and no_new_privs; `inner.ts`
//      checks that this holds (preflight, exit 78) and hands the work back as one git bundle;
//   4. the bundle (no-follow, single link, capped), the command's stdout/stderr (capped) and a result file go to
//      $BUILDQ_OUT. The job itself always exits 0: the result file is the verdict, anything else is no verdict.
//   bun remote-job.ts <input dir>   (plan.json, repo.bundle, shallow)

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch as osArch } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Exec } from "../types.ts";
import { realExec } from "../util.ts";
import {
  BACK,
  BOX_BIN,
  BOX_LIB,
  BOX_UID,
  cloneAt,
  ETC,
  ownDir,
  ownFile,
  programs,
  REMOTE_TOOLS,
  SYSTEM,
} from "./box.ts";
import { openForBox, placeDependencies, takeBundle } from "./contained.ts";
import { STARTED } from "./inner.ts";

/** stdout / stderr of the gate kept for the runner (its JSON verdict is on stdout). */
const MAX_OUTPUT = 8 * 1024 * 1024;
/** The uid that installs the base's dependencies in the job's VM (trusted base files; not root, not the box's). */
const INSTALL_UID = BOX_UID + 1;
const BOX_OUT = "/run/kit-sandbox/out";

export interface Plan {
  v: 1;
  /** the runner's random id of this phase: a result for another plan is never a verdict */
  nonce: string;
  head: string;
  base: string;
  /** the host worktree's commit: whose dependencies the copy gets (the local box binds that worktree's) */
  deps: string;
  /** merge-base of head and base: the bundle back holds the commits on top of it */
  fork: string;
  baseBranch: string;
  depth: number;
  /** the host worktree's path: the copy is mounted there (paths in the gate's output stay the runner's) */
  worktree: string;
  command: string;
  /** the phase environment the runner computed (`phaseEnv`): nothing else reaches the box */
  env: Record<string, string>;
  /** commit what the gate left of tracked files with this message (null: a base check, nothing taken back) */
  commitMessage: string | null;
  /** epoch ms by which the gate must be done (queue wait and install already count against the phase's budget) */
  deadline: number;
  /** the product's dependency install (`warmCommand`), run in the base checkout */
  warmCommand: string;
  /** bind the base's `kit/` over the copy (a gate's verdict comes from the base's own kit) */
  baseKit: boolean;
  /** pinned Kit revisions to bind read-only at their own path (the runner's, a thin worktree's) */
  kitHomes: string[];
  nitroCache?: boolean;
  /** the box's /tmp size (the local box's KIT_SANDBOX_TMP_SIZE) */
  tmpSize?: string;
  /**
   * the host's toolchain setup (KIT_SANDBOX_REMOTE_SETUP): run after the dependency install, as its user, in the
   * dependency checkout, network on, `KIT_BOX_TOOLS` = REMOTE_TOOLS (bound read-only into the box afterwards)
   */
  setup?: string;
}

export interface JobResult {
  v: 1;
  nonce: string;
  head: string;
  /** `setup`: no verdict (the gate never ran or its box could not be confirmed); `ran`: `code` is the verdict */
  phase: "setup" | "ran";
  code?: number;
  error?: string;
  arch: string;
  installS?: number;
  gateS?: number;
}

/**
 * A classic seccomp filter for bwrap `--seccomp`: refuse new user namespaces (`unshare`/`clone` with CLONE_NEWUSER,
 * `setns`; `clone3` answers ENOSYS so libc falls back to `clone`, whose flags are visible), like systemd's
 * RestrictNamespaces of the local box for the one namespace kind that hands an unprivileged process root powers. A
 * call from another architecture's ABI is refused. Little-endian `struct sock_filter` array.
 */
export function userNsFilter(arch: string = process.arch): Buffer {
  const a =
    arch === "arm64"
      ? { audit: 0xc00000b7, clone: 220, unshare: 97, setns: 268 }
      : arch === "x64"
        ? { audit: 0xc000003e, clone: 56, unshare: 272, setns: 308 }
        : null;
  if (!a) throw new Error(`no seccomp filter for ${arch}`);
  const CLONE3 = 435;
  const NEWUSER = 0x10000000;
  const ALLOW = 0x7fff0000;
  const ERRNO = (e: number) => 0x00050000 | e;
  const EPERM = 1;
  const ENOSYS = 38;
  const LD = 0x20; // BPF_LD | BPF_W | BPF_ABS
  const JEQ = 0x15; // BPF_JMP | BPF_JEQ | BPF_K
  const JSET = 0x45; // BPF_JMP | BPF_JSET | BPF_K
  const RET = 0x06; // BPF_RET | BPF_K
  // [code, jt, jf, k]; jt/jf = instructions to skip
  const prog: [number, number, number, number][] = [
    [LD, 0, 0, 4],
    [JEQ, 1, 0, a.audit],
    [RET, 0, 0, ERRNO(EPERM)],
    [LD, 0, 0, 0],
    [JEQ, 5, 0, a.unshare], // 4 -> 10
    [JEQ, 4, 0, a.clone], // 5 -> 10
    [JEQ, 6, 0, a.setns], // 6 -> 13
    [JEQ, 1, 0, CLONE3], // 7 -> 9
    [RET, 0, 0, ALLOW], // 8
    [RET, 0, 0, ERRNO(ENOSYS)], // 9
    [LD, 0, 0, 16], // 10
    [JSET, 1, 0, NEWUSER], // 11 -> 13
    [RET, 0, 0, ALLOW], // 12
    [RET, 0, 0, ERRNO(EPERM)], // 13
  ];
  const buf = Buffer.alloc(prog.length * 8);
  for (const [i, [code, jt, jf, k]] of prog.entries()) {
    buf.writeUInt16LE(code, i * 8);
    buf.writeUInt8(jt, i * 8 + 2);
    buf.writeUInt8(jf, i * 8 + 3);
    buf.writeUInt32LE(k >>> 0, i * 8 + 4);
  }
  return buf;
}

/** One `src:dst` bind as bwrap arguments (read-only or not). */
const bind = (spec: string, ro: boolean): string[] => {
  const i = spec.indexOf(":");
  const src = i < 0 ? spec : spec.slice(0, i);
  const dst = i < 0 ? spec : spec.slice(i + 1);
  return [ro ? "--ro-bind" : "--bind", src, dst];
};

export interface BoxArgs {
  /** host paths (VM) of the box's own files: passwd, group, hosts */
  etc: { passwd: string; group: string; hosts: string };
  programs: Record<string, string>;
  lib: string;
  ro: string[];
  rw: string[];
  worktree: string;
  env: Record<string, string>;
  tmpSize: string;
  seccompFd: number;
}

/**
 * bwrap's argument list for the gate box (pure: the tests print it). Started as root WITHOUT a user namespace (a
 * fresh /proc needs it), so the drop to BOX_UID is `setpriv` inside, before anything of the tree runs.
 */
export function bwrapArgs(b: BoxArgs, inner: string[]): string[] {
  const out = [
    "--unshare-net",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-cgroup",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--hostname",
    "kit-box",
  ];
  for (const d of SYSTEM) {
    const st = lstatSync(d, { throwIfNoEntry: false });
    if (!st) continue;
    // a merged-/usr system (`/bin -> usr/bin`): the same link in the box
    if (st.isSymbolicLink()) out.push("--symlink", readlinkSync(d), d);
    else if (st.isDirectory()) out.push("--ro-bind", d, d);
  }
  const etc = ETC.filter((f) => existsSync(f));
  // every folder above a mount point: made traversable for the box's uid first (bwrap makes them 0700 as root)
  const dests = [
    ...etc,
    "/etc/passwd",
    ...Object.keys(b.programs).map((n) => `${BOX_BIN}/${n}`),
    BOX_LIB,
    ...[...b.ro, ...b.rw].map((r) => (r.includes(":") ? r.slice(r.indexOf(":") + 1) : r)),
    b.worktree,
  ];
  const above = new Set<string>();
  for (const d of dests) for (let p = dirname(d); p !== "/" && p !== "."; p = dirname(p)) above.add(p);
  // only in the box's own empty root: never inside a system dir or another mount (the copy's own folders)
  for (const d of [...above].sort((x, y) => x.split("/").length - y.split("/").length || x.localeCompare(y)))
    if (![...SYSTEM, ...dests].some((s) => d === s || d.startsWith(`${s}/`))) out.push("--perms", "0755", "--dir", d);
  for (const f of etc) out.push("--ro-bind", f, f);
  out.push("--ro-bind", b.etc.passwd, "/etc/passwd", "--ro-bind", b.etc.group, "/etc/group");
  out.push("--ro-bind", b.etc.hosts, "/etc/hosts");
  // host scripts and tools under /usr/local are not the tree's (its programs come from BOX_BIN)
  out.push("--tmpfs", "/usr/local", "--proc", "/proc", "--dev", "/dev");
  out.push("--perms", "1777", "--size", String(tmpBytes(b.tmpSize)), "--tmpfs", "/tmp");
  for (const [name, real] of Object.entries(b.programs)) out.push("--ro-bind", real, `${BOX_BIN}/${name}`);
  out.push("--ro-bind", b.lib, BOX_LIB);
  // parents before what is mounted inside them (the copy at the worktree first, then its dependency store and caches)
  const dst = (r: string) => (r.includes(":") ? r.slice(r.indexOf(":") + 1) : r);
  const mounts = [...b.ro.map((r) => ({ r, ro: true })), ...b.rw.map((r) => ({ r, ro: false }))].sort(
    (x, y) => dst(x.r).split("/").length - dst(y.r).split("/").length,
  );
  for (const m of mounts) out.push(...bind(m.r, m.ro));
  out.push("--chdir", b.worktree);
  for (const [k, v] of Object.entries(b.env)) out.push("--setenv", k, v);
  out.push("--seccomp", String(b.seccompFd));
  out.push(
    "/usr/bin/setpriv",
    `--reuid=${BOX_UID}`,
    `--regid=${BOX_UID}`,
    "--clear-groups",
    "--bounding-set=-all",
    "--inh-caps=-all",
    "--no-new-privs",
    "--",
    `${BOX_BIN}/bun`,
    `${BOX_LIB}/inner.ts`,
    ...inner,
  );
  return out;
}

/**
 * The paths the box's preflight must find unreadable or empty. A canary on the worktree's own path (a worktree under
 * /home) is never empty in the box: there it is a folder bwrap made in the box's empty root, holding only the way to
 * the mount point; none of the VM's own files is mounted there. Such a canary is replaced by what the VM holds beside
 * that way, one level at a time, so every other entry of it is still checked.
 */
export function boxCanaries(
  worktree: string,
  fixed: string[],
  list: (dir: string) => string[] = (d) => {
    try {
      return readdirSync(d);
    } catch {
      return [];
    }
  },
): string[] {
  const onPath = (d: string) => worktree === d || worktree.startsWith(`${d.replace(/\/+$/, "")}/`);
  const out: string[] = [];
  const todo = [...fixed];
  for (let d = todo.shift(); d !== undefined; d = todo.shift()) {
    if (!onPath(d)) out.push(d);
    else if (d !== worktree) for (const n of list(d)) todo.push(join(d, n));
  }
  return out;
}

/** `1G`, `512M` -> bytes (the local box's KIT_SANDBOX_TMP_SIZE form). */
export function tmpBytes(size: string): number {
  const m = /^(\d+)([KMG]?)$/i.exec(size.trim());
  if (!m) return 1024 ** 3;
  const unit = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[(m[2] ?? "").toUpperCase()] ?? 1;
  return Number(m[1]) * unit;
}

/** The plan as the runner wrote it, every field checked (a bad plan is a setup error, never a guess). */
export function readPlan(text: string): Plan {
  const p = JSON.parse(text) as Plan;
  const sha = (x: unknown) => typeof x === "string" && /^[0-9a-f]{40}$/.test(x);
  if (p?.v !== 1 || typeof p.nonce !== "string" || !/^[0-9a-f]{16,64}$/.test(p.nonce)) throw new Error("bad plan");
  for (const k of ["head", "base", "deps", "fork"] as const) if (!sha(p[k])) throw new Error(`bad plan: ${k}`);
  if (typeof p.worktree !== "string" || !p.worktree.startsWith("/") || /\s|\/\.\.(\/|$)/.test(p.worktree))
    throw new Error("bad plan: worktree");
  if (typeof p.command !== "string" || !p.command) throw new Error("bad plan: command");
  if (!/^[\w./-]+$/.test(p.baseBranch ?? "")) throw new Error("bad plan: baseBranch");
  if (!Array.isArray(p.kitHomes)) throw new Error("bad plan: kitHomes");
  for (const h of p.kitHomes)
    if (typeof h !== "string" || !/^\/[\w./-]*\/[0-9a-f]{40}$/.test(h) || /\/\.\.?(\/|$)/.test(h))
      throw new Error("bad plan: kit revision path");
  if (p.setup !== undefined && (typeof p.setup !== "string" || p.setup.length > 2000 || /[\0\n\r]/.test(p.setup)))
    throw new Error("bad plan: setup");
  return p;
}

const tailText = (s: string) => s.trim().split("\n").slice(-3).join(" | ").slice(-400);

const write = (dir: string, name: string, data: string | Buffer) => {
  const f = join(dir, name);
  rmSync(f, { force: true });
  writeFileSync(f, data, { mode: 0o644, flag: "wx" });
};

/** The box's own passwd/group (host users + BOX_UID) and hosts (localhost only). */
function boxEtc(dir: string): BoxArgs["etc"] {
  const add = (file: string, line: string) => {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {}
    return `${text.endsWith("\n") || !text ? text : `${text}\n`}${line}\n`;
  };
  const etc = { passwd: join(dir, "passwd"), group: join(dir, "group"), hosts: join(dir, "hosts") };
  writeFileSync(etc.passwd, add("/etc/passwd", `kit-box:x:${BOX_UID}:${BOX_UID}:kit sandbox:/tmp:/usr/sbin/nologin`));
  writeFileSync(etc.group, add("/etc/group", `kit-box:x:${BOX_UID}:`));
  writeFileSync(etc.hosts, "127.0.0.1 localhost\n::1 localhost\n");
  return etc;
}

/** chown -R without following links (VM-local files the runner made for the box). */
function chownTree(path: string, uid: number, gid: number): void {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink()) return;
  chownSync(path, uid, gid);
  if (st.isDirectory()) for (const n of readdirSync(path)) chownTree(join(path, n), uid, gid);
}

/** Every shared-folder mount of the VM (the build volume) gets nosuid,nodev: nothing set-id runs from it. */
function hardenMounts(run: (cmd: string[]) => number): void {
  for (const line of readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
    const f = line.split(" ");
    const sep = f.indexOf("-");
    if (sep < 0 || !/^(virtiofs|9p|nfs4?|fuse\..*)$/.test(f[sep + 1] ?? "")) continue;
    const mp = (f[4] ?? "").replace(/\\040/g, " ");
    // per mount (bind remount: the shared superblock keeps its flags), read-only ones stay read-only
    const ro = (f[5] ?? "").split(",").includes("ro") ? ",ro" : "";
    if (run(["mount", "-o", `remount,bind,nosuid,nodev${ro}`, mp]) !== 0)
      throw new Error(`cannot remount ${mp} nosuid,nodev`);
  }
}

export async function main(input: string, out: string, exec: Exec = realExec): Promise<JobResult> {
  const dir = resolve(input);
  const result: JobResult = { v: 1, nonce: "", head: "", phase: "setup", arch: osArch() };
  let plan: Plan;
  try {
    plan = readPlan(readFileSync(join(dir, "plan.json"), "utf8"));
  } catch (e) {
    return { ...result, error: `plan: ${(e as Error).message}` };
  }
  result.nonce = plan.nonce;
  result.head = plan.head;
  const say = (s: string) => console.error(`kit-boxgate: ${s}`);
  const run1 = (cmd: string[]) => spawnSync(cmd[0] as string, cmd.slice(1), { stdio: "ignore" }).status ?? 1;
  let work = "";
  try {
    if (process.platform !== "linux") throw new Error(`not Linux (${process.platform})`);
    if (process.getuid?.() !== 0) throw new Error("not root of the job's VM (ask the build queue for the root cap)");
    for (const p of ["/usr/bin/bwrap", "/usr/bin/setpriv", "/usr/bin/git"])
      if (!existsSync(p)) throw new Error(`${p} missing on this host`);
    process.umask(0o022);
    hardenMounts(run1);
    // the job's own private dir on the VM's disk (never the shared build volume)
    const base = process.env.TMPDIR && !process.env.TMPDIR.startsWith("/Volumes/") ? process.env.TMPDIR : "/tmp";
    mkdirSync(base, { recursive: true });
    work = mkdtempSync(join(base, "kit-boxgate-"));
    // the install uid works in deps/ below it: it may pass through, not list or write
    chmodSync(work, 0o711);
    if (realpathSync(work).startsWith("/Volumes/")) throw new Error("the work dir is on the shared volume");
    const gitEnv = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", HOME: work };
    const git = async (cwd: string, ...a: string[]) => {
      const r = await exec(["git", ...a], { cwd, env: gitEnv, timeoutS: 600 });
      if (r.code !== 0) throw new Error(`git ${a[0]}: ${r.stderr.trim().slice(-300)}`);
      return r.stdout.trim();
    };
    // the runner's bundle (fsck on): head, base and the dependency commit with just enough history
    const repo = join(work, "repo");
    await git(work, "init", "-q", repo);
    if (existsSync(join(dir, "shallow"))) copyFileSync(join(dir, "shallow"), join(repo, ".git", "shallow"));
    await git(
      repo,
      "-c",
      "transfer.fsckObjects=true",
      "fetch",
      "-q",
      "--no-tags",
      join(dir, "repo.bundle"),
      "+refs/heads/*:refs/heads/*",
    );
    for (const s of [plan.head, plan.base, plan.deps]) await git(repo, "cat-file", "-e", `${s}^{commit}`);
    // 1. the base's dependencies, installed as the lane's user in a checkout of the dependency commit
    const deps = join(work, "deps");
    await cloneAt(exec, repo, deps, { head: plan.deps, timeoutS: 600 });
    // installed by an unprivileged uid (never root, never the box's), home in the work dir: the owner of the lane's
    // package cache (the lane user, as every other job of the lane installs), else its own uid with a private cache
    // (a cache another uid owns fails with EACCES on link)
    const home = join(work, "home");
    mkdirSync(home, { mode: 0o700 });
    const cacheDir = process.env.BUN_INSTALL_CACHE_DIR;
    const cache = cacheDir ? lstatSync(cacheDir, { throwIfNoEntry: false }) : undefined;
    const owner = cache?.isDirectory() && cache.uid !== 0 && cache.uid !== BOX_UID ? cache : undefined;
    const uid = owner ? owner.uid : INSTALL_UID;
    const gid = owner ? owner.gid : INSTALL_UID;
    const cacheEnv: Record<string, string> = owner ? {} : { BUN_INSTALL_CACHE_DIR: join(home, "bun-cache") };
    chownTree(home, uid, gid);
    chownTree(deps, uid, gid);
    const t0 = Date.now();
    if (plan.warmCommand) {
      const r = await exec(
        [
          "/usr/bin/setpriv",
          `--reuid=${uid}`,
          `--regid=${gid}`,
          "--clear-groups",
          "--",
          "/bin/sh",
          "-c",
          `umask 022 && ${plan.warmCommand}`,
        ],
        { cwd: deps, env: { HOME: home, ...cacheEnv }, timeoutS: 1800 }, // the job's env (no credential) + HOME
      );
      if (r.code !== 0)
        throw new Error(`dependency install failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(-400)}`);
    }
    // 1b. the host's toolchains for the gate (a Python venv, ...): same user, network and trust as the install;
    // owned by root afterwards, so the box (another uid) can only read them
    let tools = "";
    if (plan.setup) {
      tools = REMOTE_TOOLS;
      rmSync(tools, { recursive: true, force: true });
      mkdirSync(tools, { recursive: true, mode: 0o755 });
      chmodSync(tools, 0o755);
      chownSync(tools, uid, gid);
      const r = await exec(
        [
          "/usr/bin/setpriv",
          `--reuid=${uid}`,
          `--regid=${gid}`,
          "--clear-groups",
          "--",
          "/bin/sh",
          "-c",
          `umask 022 && ${plan.setup}`,
        ],
        { cwd: deps, env: { HOME: home, ...cacheEnv, KIT_BOX_TOOLS: tools }, timeoutS: 1800 },
      );
      if (r.code !== 0)
        throw new Error(`toolchain setup failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(-400)}`);
      chownTree(tools, 0, 0);
    }
    result.installS = Math.round((Date.now() - t0) / 1000);
    // 2. the head's copy at the worktree's path (as cloneAt makes the local box's), the base's dependencies in it
    const box = join(work, "box");
    mkdirSync(box, { mode: 0o700 });
    const copy = join(box, "repo");
    await cloneAt(exec, repo, copy, {
      head: plan.head,
      base: plan.base,
      baseBranch: plan.baseBranch,
      depth: plan.depth,
      timeoutS: 600,
    });
    mkdirSync(join(box, "out"), { mode: 0o700 });
    const ap = ownDir(copy, ".autopilot");
    for (const f of BACK) rmSync(join(ap, f), { force: true });
    ownFile(ap, ".gitignore", "*\n");
    const opened = new Set<string>();
    const placed = placeDependencies(deps, copy, opened, box, plan.nitroCache);
    // the binds name the dependency checkout as their mount point: in the box they sit under the worktree's path
    const at = (spec: string) => {
      const [src, dst = src] = spec.split(":");
      return `${src}:${(dst as string).replace(deps, plan.worktree)}`;
    };
    const ro = placed.ro.map(at);
    const rw = placed.rw.map(at);
    if (plan.baseKit && lstatSync(join(deps, "kit"), { throwIfNoEntry: false })?.isDirectory()) {
      ownDir(copy, "kit");
      openForBox(join(deps, "kit"), opened);
      ro.push(`${join(deps, "kit")}:${join(plan.worktree, "kit")}`);
    }
    for (const h of plan.kitHomes) {
      if (!existsSync(join(h, ".manifest"))) throw new Error(`Kit revision ${h} is not installed on this host`);
      ro.push(`${h}:${h}`);
    }
    if (tools) ro.push(`${tools}:${tools}`);
    chownTree(copy, BOX_UID, BOX_UID);
    chownTree(join(box, "out"), BOX_UID, BOX_UID);
    if (existsSync(join(box, "caches"))) chownTree(join(box, "caches"), BOX_UID, BOX_UID);
    const lib = join(work, "lib");
    mkdirSync(lib, { mode: 0o755 });
    copyFileSync(join(import.meta.dir, "inner.ts"), join(lib, "inner.ts"));
    const progs = programs(process.env);
    if (!progs.bun) throw new Error("no bun binary on this host");
    // the runner's phase environment; the programs and the secret paths are this host's
    const env: Record<string, string> = { ...plan.env };
    for (const k of Object.keys(env)) if (/^KIT_[A-Z]+_BIN$/.test(k)) delete env[k];
    for (const name of ["bun", "node", "claude", "codex"])
      if (progs[name]) env[`KIT_${name.toUpperCase()}_BIN`] = `${BOX_BIN}/${name}`;
    env.KIT_BOX_CANARIES = boxCanaries(plan.worktree, [
      "/Volumes",
      "/Users",
      "/home",
      repo,
      deps,
      process.cwd(),
      out,
    ]).join(":");
    env.KIT_BOX_REMOTE = "1";
    const filter = join(work, "seccomp.bpf");
    writeFileSync(filter, userNsFilter());
    const fd = openSync(filter, "r");
    const secs = Math.floor((plan.deadline - Date.now()) / 1000);
    if (secs < 30) throw new Error(`no time left for the gate (${secs} s)`);
    const argv = bwrapArgs(
      {
        etc: boxEtc(work),
        programs: progs,
        lib,
        ro,
        rw: [`${copy}:${plan.worktree}`, `${join(box, "out")}:${BOX_OUT}`, ...rw],
        worktree: plan.worktree,
        env,
        tmpSize: plan.tmpSize || "1G",
        seccompFd: 3,
      },
      [
        "--writable",
        "--post",
        BOX_OUT,
        "--base",
        plan.fork,
        ...(plan.commitMessage ? ["--commit-tracked", plan.commitMessage] : []),
        "--",
        plan.command,
      ],
    );
    say(`gate in a box: uid ${BOX_UID}, no network, ${secs} s left (install ${result.installS} s)`);
    const g0 = Date.now();
    // fd 3 = the seccomp filter; nothing else of the wrapper's is inherited
    const p = Bun.spawn(["/usr/bin/bwrap", ...argv], { cwd: "/", env: {}, stdio: ["ignore", "pipe", "pipe", fd] });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      p.kill("SIGKILL");
    }, secs * 1000);
    const [stdout, stderr] = await Promise.all([
      new Response(p.stdout as ReadableStream).text(),
      new Response(p.stderr as ReadableStream).text(),
    ]);
    const code = await p.exited;
    clearTimeout(timer);
    closeSync(fd);
    result.gateS = Math.round((Date.now() - g0) / 1000);
    write(out, "stderr.txt", stderr.slice(-MAX_OUTPUT));
    // the box ended (bwrap --die-with-parent, pid namespace gone with its init): only now read what it wrote
    if (code === 78 && /^kit-sandbox: preflight: /m.test(stderr))
      throw new Error(/^kit-sandbox: preflight: .*$/m.exec(stderr)?.[0] ?? "preflight");
    // the command never started (bwrap, setpriv or bun failed before inner.ts wrote its marker): no verdict
    if (!lstatSync(join(box, "out", STARTED), { throwIfNoEntry: false })?.isFile())
      throw new Error(`the box did not start the command (exit ${code}): ${tailText(stderr)}`);
    // out of time: whatever the gate printed is no verdict (its postlude may not have run)
    if (timedOut || code === 124) throw new Error(`the gate ran out of the phase's time (${secs} s)`);
    mkdirSync(join(out, "out"), { recursive: true });
    const bundle = takeBundle(box, join(out, "out"));
    if (bundle) say(`bundle back (${lstatSync(bundle).size} bytes)`);
    write(out, "stdout.txt", stdout.slice(-MAX_OUTPUT));
    return { ...result, phase: "ran", code };
  } catch (e) {
    return { ...result, error: (e as Error).message.slice(0, 1000) };
  } finally {
    if (work) rmSync(work, { recursive: true, force: true });
    if (plan.setup) rmSync(REMOTE_TOOLS, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const dir = process.argv[2] ?? "";
  const out = process.env.BUILDQ_OUT ?? "";
  let r: JobResult;
  if (!dir || !out)
    r = {
      v: 1,
      nonce: "",
      head: "",
      phase: "setup",
      error: "usage: remote-job.ts <input dir> ($BUILDQ_OUT)",
      arch: osArch(),
    };
  else r = await main(dir, out);
  if (out) writeFileSync(join(out, "result.json"), JSON.stringify(r), { mode: 0o644 });
  console.error(
    `kit-boxgate: ${r.phase}${r.code !== undefined ? ` exit ${r.code}` : ""}${r.error ? `: ${r.error}` : ""}`,
  );
  process.exit(0);
}
