// The OS sandbox of a contained (coding) run (standard `security.md` rule 13): the W1 box (`box.ts`) per PHASE. Every
// phase (the session and each fix round, the gate, a rebase onto a moved base) gets a fresh unit with a fresh copy of
// the tree made from an exact commit of the runner's OWN repository, bound writable at the worktree's path, the base
// worktree's dependencies (its `node_modules` store read-only, the rest copied), no network (sessions: the model relay
// only). What the phase committed leaves the box as one git bundle; the runner fetches it into its own repository
// (index-pack + fsck, never git in the box's copy), checks it builds on the phase's base, and moves the run branch.
// The host worktree stays on the base: no session-written file is ever checked out, run or hooked outside a box.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  constants as FS,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { hostSetting } from "../keywords.ts";
import { safeGitEnv } from "../trust/git-guard.ts";
import type { Exec, ServiceSpec } from "../types.ts";
import { shell } from "../util.ts";
import {
  BACK,
  BOX_LIB,
  BOX_SOCK,
  BOX_UID,
  type BoxConfig,
  boxEnv,
  boxProblem,
  cloneAt,
  copyBack,
  discard,
  furnish,
  launch,
  MODEL_PORT,
  ownDir,
  ownFile,
  programs,
  type Reserved,
  reserve,
  SandboxUnavailable,
  setupError,
  stopped,
} from "./box.ts";
import { BOX_EGRESS_SOCK, EGRESS_PORT, type Egress, egressEnv, startEgress } from "./egress.ts";
import { POST_FAILED } from "./inner.ts";
import { loadRelay, type Relay, type RelayQuota, relayQuota, startRelay } from "./relay.ts";
import { GATE_FLOOR_S, remoteGate, remoteGateOff } from "./remote.ts";
import {
  BOX_SERVICE_SOCK,
  resolveCommandAuth,
  SERVICE_PORT,
  type ServiceStats,
  type Services,
  servicesEnv,
  startServices,
} from "./services.ts";

/** A bundle bigger than this is refused (a session cannot fill the runner's disk through it). */
const MAX_BUNDLE = 256 * 1024 * 1024;
/** More commits than this on top of the base in one phase: refused. */
const MAX_COMMITS = 500;

export type PhaseKind = "session" | "gate" | "rebase";

export interface Phase {
  kind: PhaseKind;
  /** the commit the copy starts at (in the runner's repository) */
  head: string;
  /** the base tip the copy knows as `refs/remotes/origin/<base>` (the commits on top of its fork point leave the box) */
  base: string;
  /** the command line (`sh -c`), run in the copy at the worktree's path */
  command: string;
  /** the run's facts for the box (KIT_RUN_ID, KIT_RUN_PROFILE, ...): nothing else of the runner's environment */
  env?: Record<string, string | undefined>;
  timeoutS: number;
  stdin?: string;
  /** commit what the command left: `all` (a session), `tracked` (files a gate rewrote) */
  commit?: { what: "all" | "tracked"; message: string };
  /** the session's prompt, written to `.autopilot/prompt.md` of the copy */
  prompt?: string;
  /** a session's public-web host globs (`Job.sandbox.hosts`; security.md rule 15): none = no egress endpoint */
  hosts?: string[];
  /** a session's credentialed services (`Job.sandbox.services`; security.md rule 22): none = no service endpoint */
  services?: Record<string, ServiceSpec>;
  /** the run's canary values for the service relay's outbound scan; missing files = no services (fail closed) */
  canaries?: { values: string[]; missing: string[] };
}

export interface PhaseResult {
  code: number;
  stdout: string;
  stderr: string;
  /** the commit the phase ended at, as the runner's repository now holds it (= `head` when it added none) */
  head: string;
  /** the unit it ran in, for the run file (`buildq:<job>` for a gate phase on the build queue) */
  unit: string;
  /** where a gate phase ran: `local` (a box on this host) or `buildq` (an isolated build-queue job) */
  where?: "local" | "buildq";
}

export interface ContainedBox {
  phase(p: Phase): Promise<PhaseResult>;
  /** the relay's quota evidence of this run's last session phase (`relay.ts relayQuota`), or null */
  quota(): RelayQuota | null;
  /** the host worktree changed (new base): folders already opened for the box are opened again */
  forget?(): void;
  /** what the run's sessions spent per credentialed service (security.md rule 22) */
  services?(): Record<string, ServiceStats>;
}

export interface ContainedOptions {
  /** the runner's own exec (git in its repository, systemd-run) */
  exec: Exec;
  runId: string;
  product: string;
  /** the host worktree (on the base): the path the copy is mounted at, and where the dependencies come from */
  worktree: string;
  /** the runner's repository (the main checkout): copies are made from it, bundles fetched into it */
  repoDir: string;
  baseBranch: string;
  env: Record<string, string | undefined>;
  /** the product's dependency install (`warmCommand`): a gate phase on the build queue installs the base with it */
  warmCommand?: string;
}

export type ContainedFactory = (o: ContainedOptions) => ContainedBox;

/**
 * Kinds whose contained runs may run WITHOUT the box: `KIT_CONTAINED_UNBOXED=<kinds>` (`*` = all), the one documented
 * lever (standard `security.md` rule 13) for a host or product that cannot box a kind yet; `job:<id>` names one job. Read ONLY from owner files,
 * never from the process environment (a `.env` in the product's checkout would reach it): the product's env files
 * (`KIT_ENV_FILES`, set by the host shim; one that has the key at all wins, empty = box everything), else the host
 * file (`KIT_HOST_ENV`, default /etc/kit/host.env). A file the runner does not own, that others can write, or a link
 * is not read; a list with anything but kind names and `*` counts as empty (boxed). Every unboxed run is noted.
 */
export function unboxedKinds(env: Record<string, string | undefined> = process.env): Set<string> {
  const files = (env.KIT_ENV_FILES ?? "")
    .split(/[\n:]+/)
    .map((f) => f.trim())
    .filter((f) => f.startsWith("/"));
  // the shim sources them in order, so the LAST file that sets the key wins; then the host file
  const host = env.KIT_HOST_ENV || "/etc/kit/host.env";
  // the shim lists the shared files first and the product's own file last: only that one may name a job
  const own = files.at(-1);
  for (const f of [...files.reverse(), host]) {
    const v = ownerSetting(f, "KIT_CONTAINED_UNBOXED");
    if (v === null) return new Set(); // a file that cannot be trusted or read: box everything (fail closed)
    if (v === undefined) continue;
    const kinds = v.split(/[\s,]+/).filter(Boolean);
    // a kind name, `*`, or `job:<id>` (one job only: the rest of its kind stays boxed). A job id names a job of ONE
    // product: only the product's own env file (the last one) may say it; a shared or host file would unbox that id
    // in every product
    const valid = kinds.every(
      (k) => k === "*" || /^[a-z][a-z0-9-]{0,40}$/.test(k) || (f === own && /^job:[a-z0-9][a-z0-9-]{0,62}$/.test(k)),
    );
    return valid ? new Set(kinds) : new Set();
  }
  return new Set();
}

/**
 * `name` in an owner file (KEY=VALUE lines, `#` comments; the last assignment wins, as in sh): "" when set empty,
 * undefined when the file or the key is absent, null when the file cannot be trusted (a link, writable by others, not
 * the runner's or root's, inside the checkout the runner works in: a repository file is no owner's setting) or read.
 */
function ownerSetting(file: string, name: string): string | null | undefined {
  try {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) return undefined;
    const me = process.getuid?.() ?? 0;
    if (!st.isFile() || (st.uid !== me && st.uid !== 0) || (st.mode & 0o022) !== 0) return null;
    const real = realpathSync(file);
    const cwd = realpathSync(process.cwd());
    if (real === cwd || real.startsWith(`${cwd}/`)) return null;
    let out: string | undefined;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (m?.[1] !== name) continue;
      const raw = (m[2] ?? "").trim();
      const q = /^(["'])(.*)\1\s*(?:#.*)?$/.exec(raw);
      out = q
        ? (q[2] ?? "")
        : raw
            .replace(/\s+#.*$/, "")
            .replace(/^#.*$/, "")
            .trim();
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Whether a contained run of this job is boxed: not when the lever names its kind (or `*`), or the job itself as
 * `job:<id>` (the narrow form: a job that truly cannot be boxed does not unbox its whole kind).
 * A follow-up is always boxed: the lever never names it. Its host work (secrets, runner env, Kit PRs) is for tasks of
 * internal or operator lineage, which run with the operator profile anyway; a tainted task never reaches a follow-up
 * session (`followup.ts` `openTasks`), so a contained follow-up (a job set to `profile: "contained"`) has no host need.
 */
export const boxesKind = (
  kind: string,
  env: Record<string, string | undefined> = process.env,
  jobId?: string,
): boolean => {
  if (kind === "followup") return true;
  const k = unboxedKinds(env);
  return !(k.has("*") || k.has(kind) || (jobId !== undefined && k.has(`job:${jobId}`)));
};

/** The old opt-in list (`KIT_SANDBOX_KINDS`), now ignored: `autopilot sandbox check` warns when it is still set. */
export const legacySandboxKinds = (env: Record<string, string | undefined> = process.env): string =>
  hostSetting("KIT_SANDBOX_KINDS", env) ?? "";

/**
 * The base worktree's dependencies for a copy (computed on the host worktree, which holds base files only): every
 * `node_modules` folder; bun's store (`node_modules/.bun`, files hardlinked to the machine's package cache) is bound
 * read-only, everything else in the folder (links, `.bin`, small files) is copied, so tools can write their caches.
 * A folder without a store (hoisted layout) is bound read-only whole: copying it would be the whole install.
 * Nothing is ever chowned or hardlinked: the copies are new files.
 */
export function dependencies(worktree: string): { ro: string[]; copy: string[]; mkdir: string[] } {
  const ro: string[] = [];
  const copy: string[] = [];
  const mkdir: string[] = [];
  const walk = (rel: string, depth: number) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(join(worktree, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === ".git" || e.name === ".autopilot") continue;
      const sub = rel ? `${rel}/${e.name}` : e.name;
      if (e.name !== "node_modules") {
        if (depth < 6) walk(sub, depth + 1);
        continue;
      }
      mkdir.push(sub);
      const inside = readdirSync(join(worktree, sub));
      if (!inside.includes(".bun")) {
        // a workspace's folder of an isolated install is links only: copied; a real (hoisted) install: read-only
        if (small(join(worktree, sub))) copy.push(...inside.map((x) => `${sub}/${x}`));
        else ro.push(sub);
        continue;
      }
      ro.push(`${sub}/.bun`);
      mkdir.push(`${sub}/.bun`);
      for (const x of inside) if (x !== ".bun") copy.push(`${sub}/${x}`);
    }
  };
  walk("", 0);
  return { ro, copy, mkdir };
}

/** Is the folder under COPY_MAX bytes of regular files (links not followed)? */
function small(dir: string): boolean {
  let total = 0;
  const walk = (d: string): boolean => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const f = join(d, e.name);
      if (e.isDirectory()) {
        if (!walk(f)) return false;
      } else if (e.isFile()) {
        total += lstatSync(f).size;
        if (total > COPY_MAX) return false;
      }
    }
    return true;
  };
  return walk(dir);
}

/** A `node_modules` folder without bun's store is copied when smaller than this, else bound read-only. */
const COPY_MAX = 32 * 1024 * 1024;

/**
 * A host folder bound read-only into a box is read by the box's own uid: give others read (and enter on folders and
 * on files someone may already run) of the folder's tree. A runner under umask 077 made the base worktree's `kit/` and
 * `node_modules` folders 0700 (gate: "Module not found kit/core/cli/src/main.ts"; tests: EACCES on the store). Links
 * are not followed and nothing becomes writable. A file with more than one hard link (a package manager's cache links
 * its files into `node_modules`) is never chmod-ed: that would open the other name too, wherever it lives; when it
 * needs opening it is replaced by a private copy (same bytes) instead. A folder is walked once per run (`done`); its
 * hard-linked files are looked at again on every later call: they share their mode with every other name, and a
 * `bun install` under umask 077 anywhere on the host (another product's autopilot warming its tree) sets a linked
 * bin target back to 0700 between two phases of a run (gate: "Permission denied" on node_modules/vitest/vitest.mjs
 * in the box, reported as a red base for every run at that tip).
 */
export function openForBox(path: string, done: Set<string> = new Set()): void {
  let shared = linkedFiles.get(done);
  if (!shared) {
    shared = new Map();
    linkedFiles.set(done, shared);
  }
  if (done.has(path)) {
    for (const f of shared.get(path) ?? []) openFile(f);
    return;
  }
  const linked: string[] = [];
  const open = (p: string) => {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      const mode = st.mode & 0o7777;
      if ((mode & 0o055) !== 0o055) chmodSync(p, mode | 0o055);
      for (const name of readdirSync(p)) open(join(p, name));
      return;
    }
    if (st.isFile() && openFile(p, st)) linked.push(p);
  };
  open(path);
  shared.set(path, linked);
  done.add(path);
}

/** The hard-linked files found under each opened folder, per run (`done` of `openForBox`). */
const linkedFiles = new WeakMap<Set<string>, Map<string, string[]>>();

/**
 * One regular file of `openForBox`: readable by others. True when it is still hard-linked afterwards (its mode may
 * change again under it).
 */
function openFile(p: string, known?: Stats): boolean {
  const st = known ?? lstatSync(p, { throwIfNoEntry: false });
  if (!st?.isFile()) return false;
  const perm = st.mode & 0o777; // never set-id or sticky bits on what the box reads
  const want = perm | 0o044 | (perm & 0o111 ? 0o011 : 0);
  if (want === perm) return st.nlink > 1;
  if (st.nlink === 1) {
    chmodSync(p, want);
    return false;
  }
  const tmp = join(dirname(p), `.kit-box-${randomBytes(6).toString("hex")}`);
  try {
    copyFileSync(p, tmp, FS.COPYFILE_EXCL);
    chmodSync(tmp, want & ~0o022);
    renameSync(tmp, p);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return false;
}

/**
 * Tool caches written INSIDE a `node_modules` folder (vite bundles its config into `.vite-temp`, vite/vitest keep
 * `.vite`, `.vitest` and `.vitest-cache`, babel/eslint/terser `.cache`): over a folder bound read-only whole they get
 * the box's own empty, writable folder (a tool that cannot write them fails: "mkdir node_modules/.vite-temp: ENOENT").
 * The vite/vitest ones rebuild themselves, so a filled one on the host (its own gates) is covered too; `.cache` may
 * hold downloads a step needs (browsers), so it is covered only when missing or empty.
 */
export const WRITABLE_CACHES = [".vite-temp", ".vite", ".vitest", ".vitest-cache", ".cache"] as const;
const ONLY_WHEN_EMPTY = new Set<string>([".cache"]);

/**
 * Tool cache mount points in each read-only whole `node_modules` folder of the host worktree (base files,
 * the runner's own): made when missing, never through a link. `src:dst` binds from the box's
 * state dir. The names are fixed in code: only the host may also opt into Nitro's `.nitro` scratch.
 */
export function cacheBinds(worktree: string, ro: string[], state: string, nitroCache = false): string[] {
  const binds: string[] = [];
  const names = nitroCache ? [...WRITABLE_CACHES, ".nitro"] : WRITABLE_CACHES;
  for (const [i, r] of ro.entries()) {
    if (basename(r) !== "node_modules") continue; // bun's store (`.bun`) sits in a copied folder: writable already
    for (const name of names) {
      const dst = join(worktree, r, name);
      let st = lstatSync(dst, { throwIfNoEntry: false });
      if (!st) {
        try {
          mkdirSync(dst, { mode: 0o755 });
        } catch (e) {
          // another phase on the same worktree made it first: looked at again below
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
        st = lstatSync(dst, { throwIfNoEntry: false });
      }
      // a file or link of that name: left alone; a filled `.cache` stays visible, read-only
      if (!st?.isDirectory() || (ONLY_WHEN_EMPTY.has(name) && readdirSync(dst).length)) continue;
      const src = join(state, "caches", `${i}${name}`);
      mkdirSync(src, { recursive: true, mode: 0o700 });
      binds.push(`${src}:${dst}`);
    }
  }
  return binds;
}

/** The copy's deps: folders made, small parts copied (cp -a: new files, links kept as links), store bound read-only. */
export function placeDependencies(
  worktree: string,
  repo: string,
  opened: Set<string>,
  state: string,
  nitroCache: boolean | undefined,
): { ro: string[]; rw: string[] } {
  const d = dependencies(worktree);
  // every folder on the way checked: the copy is the session's tree, a committed link must not take root elsewhere
  for (const m of d.mkdir) ownDir(repo, m);
  for (const c of d.copy) {
    const parent = ownDir(repo, dirname(c));
    rmSync(join(parent, basename(c)), { recursive: true, force: true }); // what the tree committed there (no follow)
    execFileSync("cp", ["-a", "--no-preserve=ownership", join(worktree, c), parent], { stdio: "ignore" });
  }
  for (const r of d.ro) openForBox(join(worktree, r), opened);
  return {
    ro: d.ro.map((r) => `${join(worktree, r)}:${join(worktree, r)}`),
    rw: cacheBinds(worktree, d.ro, state, nitroCache),
  };
}

/**
 * Open the box's bundle (every folder on the way a real folder, the file itself no link, regular, capped) and copy it
 * to a private file of the runner. "" = the phase wrote none (no new commits).
 */
export function takeBundle(state: string, into: string): string {
  for (const dir of [state, join(state, "out")])
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return "";
  let fd: number;
  try {
    fd = openSync(join(state, "out", "work.bundle"), FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (e) {
    // no bundle = no new commits; one that cannot be opened (a link, no access) is never "no change"
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new Error(`the box's bundle cannot be opened: ${(e as Error).message}`);
  }
  const dst = join(into, "work.bundle");
  const out = openSync(dst, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_BUNDLE)
      throw new Error(`the box's bundle is not a single-link regular file or over ${MAX_BUNDLE} bytes`);
    const buf = Buffer.alloc(1 << 20);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > MAX_BUNDLE) throw new Error(`the box's bundle is over ${MAX_BUNDLE} bytes`);
      writeSync(out, buf, 0, n);
    }
  } finally {
    closeSync(fd);
    closeSync(out);
  }
  return dst;
}

/**
 * Fetch a phase's bundle into the runner's repository (quarantine ref, fsck on, no tags/submodules/FETCH_HEAD) and
 * return its head, which must build on `base` with at most MAX_COMMITS commits; anything else is refused (Error).
 */
export async function importWork(
  exec: Exec,
  repoDir: string,
  bundle: string,
  /** the phase's fork point (merge-base of its head and the base tip): the commits must build on it */
  fork: string,
  /** the base tip: at most MAX_COMMITS commits on top of it */
  base: string,
  runId: string,
): Promise<string> {
  const ref = `refs/kit-box/${runId.replace(/[^\w.-]/g, "")}`;
  const env = { ...safeGitEnv({}), GIT_TERMINAL_PROMPT: "0" };
  const git = (...a: string[]) => exec(["git", ...a], { cwd: repoDir, env, timeoutS: 600 });
  try {
    const f = await git(
      "-c",
      "transfer.fsckObjects=true",
      "-c",
      "fetch.fsckObjects=true",
      "-c",
      "gc.auto=0",
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      bundle,
      `+HEAD:${ref}`,
    );
    if (f.code !== 0) throw new Error(`the box's commits were refused: ${f.stderr.trim().slice(-300)}`);
    const head = (await git("rev-parse", "--verify", `${ref}^{commit}`)).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(head)) throw new Error("the box's bundle has no commit");
    if ((await git("merge-base", "--is-ancestor", fork, head)).code !== 0)
      throw new Error(`the box's commits do not build on ${fork.slice(0, 12)}`);
    const c = await git("rev-list", "--count", `${base}..${head}`);
    const n = c.code === 0 && /^\d+$/.test(c.stdout.trim()) ? Number(c.stdout.trim()) : Number.NaN;
    if (!(n >= 0 && n <= MAX_COMMITS)) throw new Error(`the box brought ${n} commits (at most ${MAX_COMMITS})`);
    return head;
  } finally {
    await git("update-ref", "-d", ref);
  }
}

/** The fork point of head and base, and how deep the copy must be so it is in the copy. */
async function forkOf(
  exec: Exec,
  repoDir: string,
  head: string,
  base: string,
): Promise<{ fork: string; depth: number }> {
  const env = safeGitEnv({});
  const fork = (await exec(["git", "merge-base", head, base], { cwd: repoDir, env })).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(fork))
    throw new SandboxUnavailable(`no common history of ${head.slice(0, 12)} and the base`);
  const count = async (r: string) =>
    Number((await exec(["git", "rev-list", "--count", r], { cwd: repoDir, env })).stdout.trim()) || 0;
  return { fork, depth: Math.max(await count(`${fork}..${head}`), await count(`${fork}..${base}`)) + 50 };
}

/** Runner code a rebase phase runs inside the box (this module's `src`, never the tree's). */
const REBASE_FILES = ["git.ts", "issues.ts", "util.ts", "types.ts", "sandbox/rebase.ts"];

/** The box of a contained run (real units; tests use `ContainedFactory` stand-ins). */
export function makeContained(c: BoxConfig, o: ContainedOptions): ContainedBox {
  let quota: RelayQuota | null = null;
  /** what the run's session phases sent together (the relay's run caps) */
  const budget = { requests: 0, bytes: 0 };
  /** what the run's sessions spent per service (the services' run caps) */
  const spent: Record<string, ServiceStats> = Object.create(null);
  /** host folders already made readable for the run's boxes */
  const opened = new Set<string>();
  const phase = async (q: Phase): Promise<PhaseResult> => {
    let p = q;
    const problem = boxProblem(c);
    if (problem) throw new SandboxUnavailable(problem);
    // a gate phase on the build queue when the host enables it for the product (`remote.ts`); no verdict there = the
    // local box with what is left of the phase's time, or a park (124: the run's gate_queue) when too little is left
    let queueNote = "";
    if (p.kind === "gate" && !remoteGateOff(c, o.product, o.env)) {
      const t0 = Date.now();
      const r = await gateOnQueue(c, o, p);
      if ("code" in r) return r;
      queueNote = `[sandbox] gate not run on the build queue${r.job ? ` (job ${r.job})` : ""}: ${r.none}`;
      const left = Math.floor(p.timeoutS - (Date.now() - t0) / 1000);
      if (left < GATE_FLOOR_S)
        return {
          code: 124,
          stdout: "",
          stderr: `${queueNote}; ${left} s left: parked`,
          head: p.head,
          unit: "",
          where: "local",
        };
      p = { ...p, timeoutS: left };
    }
    const session = p.kind === "session";
    const b: Reserved = reserve(o.product, o.runId);
    let relay: Relay | null = null;
    let egress: Egress | null = null;
    let svc: Services | null = null;
    const hosts = session ? (p.hosts ?? []) : [];
    const services = session ? (p.services ?? {}) : {};
    let gone = true;
    const tmp = mkdtempSync(join(tmpdir(), "kit-box-out-"));
    try {
      let env: Record<string, string>;
      let progs: Record<string, string>;
      let ro: string[];
      let caches: string[];
      let fork = "";
      let depth = 0;
      const repo = join(b.state, "repo");
      try {
        furnish(c, b, p.kind === "rebase" ? REBASE_FILES : []);
        ({ fork, depth } = await forkOf(o.exec, o.repoDir, p.head, p.base));
        await cloneAt(o.exec, o.repoDir, repo, {
          head: p.head,
          base: p.base,
          baseBranch: o.baseBranch,
          depth,
          timeoutS: Math.min(600, p.timeoutS),
        });
        mkdirSync(join(b.state, "out"), { mode: 0o700 });
        const ap = ownDir(repo, ".autopilot");
        // the files the runner reads back start absent: a copy of a tree that committed them never hands them on
        for (const f of BACK) rmSync(join(ap, f), { force: true });
        ownFile(ap, ".gitignore", "*\n");
        if (p.prompt !== undefined) ownFile(ap, "prompt.md", p.prompt);
        ({ ro, rw: caches } = placeDependencies(o.worktree, repo, opened, b.state, c.nitroCache));
        // the gate's verdict comes from the base's own kit (a change to `kit/` is a protected path, held anyway)
        if (p.kind === "gate" && lstatSync(join(o.worktree, "kit"), { throwIfNoEntry: false })?.isDirectory()) {
          ownDir(repo, "kit"); // the mount point: a real folder of the copy, never a link the tree committed
          openForBox(join(o.worktree, "kit"), opened);
          ro.push(`${join(o.worktree, "kit")}:${join(o.worktree, "kit")}`);
        }
        // a session that may reach every public host keeps the provider's web search (security.md rule 15), unless
        // the host excludes public ranges: the provider's search fetches outside those checks
        const webTools = hosts.includes("*") && !egressDeny(o.env).length;
        if (session) relay = startRelay(c.relay, join(b.run, "model.sock"), undefined, budget, { webTools });
        if (hosts.length) egress = startEgress(join(b.run, "egress.sock"), { hosts, deny: egressDeny(o.env) });
        if (Object.keys(services).length) {
          const auth = await resolveCommandAuth(services, o.env, (cmd) =>
            o.exec(shell(cmd), { timeoutS: 20, reap: true }),
          );
          if (p.canaries?.missing.length)
            throw new SandboxUnavailable(`canary file unreadable (${p.canaries.missing.join(", ")}): no service relay`);
          svc = startServices(join(b.run, "services.sock"), auth.specs, auth.env, spent, p.canaries?.values ?? []);
        }
        progs = programs(o.env);
        if (!progs.bun) throw new SandboxUnavailable("no bun binary to run the box's bridge");
        env = {
          ...phaseEnv(c, p.kind, p.env ?? {}, progs),
          ...(egress ? egressEnv() : {}),
          ...(svc ? servicesEnv(Object.keys(services)) : {}),
        };
      } catch (e) {
        throw setupError(e);
      }
      const inner = [
        "--writable",
        "--post",
        BOX_OUT,
        "--base",
        fork,
        ...(p.commit ? [p.commit.what === "all" ? "--commit-all" : "--commit-tracked", p.commit.message] : []),
        ...(session ? [`${MODEL_PORT}=${BOX_SOCK}`] : []),
        ...(egress ? [`${EGRESS_PORT}=${BOX_EGRESS_SOCK}`] : []),
        ...(svc ? [`${SERVICE_PORT}=${BOX_SERVICE_SOCK}`] : []),
        "--",
        p.kind === "rebase" ? `bun ${BOX_LIB}/src/sandbox/rebase.ts ${o.baseBranch}` : p.command,
      ];
      gone = false;
      const t0 = Date.now();
      const r = await launch(
        c,
        o,
        b,
        {
          timeoutS: p.timeoutS,
          programs: progs,
          phase: {
            ro,
            rw: [`${b.state}/out:${BOX_OUT}`, ...caches],
            relay: session,
            egress: !!egress,
            services: !!svc,
            ...(p.kind === "session" ? {} : { tasksMax: c.gateTasksMax, memoryMax: c.gateMemoryMax }),
          },
        },
        env,
        inner,
        { stdin: p.stdin, timeoutS: p.timeoutS },
      );
      gone = true;
      if (relay) quota = relayQuota(relay.stats);
      const notes: string[] = [];
      let head = p.head;
      if (r.code === 124) notes.push("timed out: nothing taken back");
      else if (r.code === POST_FAILED)
        throw new Error(
          `the ${p.kind} could not hand its work back: ${/^kit-sandbox: post: (.*)$/m.exec(r.stderr)?.[1] ?? `exit ${POST_FAILED}`}`,
        );
      else {
        const bundle = takeBundle(b.state, tmp);
        if (bundle) head = await importWork(o.exec, o.repoDir, bundle, fork, p.base, o.runId);
        // a rebase that found the base already holds the change ends on the base (nothing on top: no bundle)
        else if (p.kind === "rebase" && /^KIT_REBASE: applied$/m.test(r.stdout)) head = p.base;
        if (session) notes.push(...copyBack(join(repo, ".autopilot"), join(o.worktree, ".autopilot"), true));
      }
      const secs = Math.round((Date.now() - t0) / 1000);
      const where = `[sandbox] ${p.kind} ran in unit ${b.unit} at ${p.head.slice(0, 12)} -> ${head.slice(0, 12)} (${secs} s, DynamicUser, writable copy, no network${relay ? ` but the relay: ${relay.stats.requests} model requests, ${relay.stats.denied} refused, ${relay.stats.stripped} provider tools removed` : ""}${egress ? `; egress to ${hosts.join(",")}: ${egress.stats.connections} tried, ${egress.stats.denied} refused, ${Math.round(egress.stats.bytes / 1024)} KiB${egress.stats.hosts.length ? ` (${egress.stats.hosts.slice(0, 8).join(" ")})` : ""}` : ""}${
        svc
          ? `; services: ${Object.entries(svc.stats)
              .map(
                ([id, x]) =>
                  `${id} ${x.requests} requests, ${x.denied} refused${x.cost ? `, cost ${x.cost.toFixed(4)}` : ""}`,
              )
              .join("; ")}`
          : ""
      })`;
      return {
        code: r.code,
        stdout: r.stdout,
        stderr: [r.stderr, ...(queueNote ? [queueNote] : []), where, ...notes.map((x) => `[sandbox] ${x}`)].join("\n"),
        head,
        unit: b.unit,
        where: "local",
      };
    } finally {
      relay?.stop();
      egress?.stop();
      svc?.stop();
      rmSync(tmp, { recursive: true, force: true });
      if (gone || stopped(b.unit)) discard(b);
    }
  };
  return { phase, quota: () => quota, forget: () => opened.clear(), services: () => spent };
}

/**
 * One gate phase as an isolated build-queue job (`remote.ts`, `remote-job.ts`): the same copy (head + base at their
 * shas), the same environment (`phaseEnv`), the same bundle checks and import as the local box. `{ none }` = no
 * verdict (nothing of it is used).
 */
async function gateOnQueue(
  c: BoxConfig,
  o: ContainedOptions,
  p: Phase,
): Promise<PhaseResult | { none: string; job?: string }> {
  const into = mkdtempSync(join(tmpdir(), "kit-boxgate-back-"));
  try {
    const { fork, depth } = await forkOf(o.exec, o.repoDir, p.head, p.base);
    const progs = programs(o.env);
    const r = await remoteGate({
      exec: o.exec,
      repoDir: o.repoDir,
      worktree: o.worktree,
      baseBranch: o.baseBranch,
      product: o.product,
      runId: o.runId,
      warmCommand: o.warmCommand ?? "bun install --frozen-lockfile",
      // the build host's toolchains (KIT_SANDBOX_REMOTE_ENV) instead of this host's (KIT_SANDBOX_ENV)
      env: phaseEnv({ ...c, gateEnv: c.remote?.env ?? {} }, "gate", p.env ?? {}, progs),
      head: p.head,
      base: p.base,
      fork,
      depth,
      command: p.command,
      commitMessage: p.commit?.message ?? null,
      timeoutS: p.timeoutS,
      memGb: 0,
      nitroCache: c.nitroCache,
      tmpSize: c.tmpSize,
      into,
      caps: c.remote?.caps ?? [],
      setup: c.remote?.setup ?? "",
    });
    if ("none" in r) return r;
    let head = p.head;
    const notes: string[] = [];
    if (r.code === 124) notes.push("timed out: nothing taken back");
    else if (r.code === POST_FAILED)
      throw new Error(
        `the gate could not hand its work back: ${/^kit-sandbox: post: (.*)$/m.exec(r.stderr)?.[1] ?? `exit ${POST_FAILED}`}`,
      );
    else if (r.bundle) head = await importWork(o.exec, o.repoDir, r.bundle, fork, p.base, o.runId);
    const where = `[sandbox] gate ran in build-queue job ${r.job} on ${r.host} at ${p.head.slice(0, 12)} -> ${head.slice(0, 12)} (${r.secs} s, own VM, uid ${BOX_UID}, writable copy, no network)`;
    return {
      code: r.code,
      stdout: r.stdout,
      stderr: [r.stderr, where, ...notes.map((x) => `[sandbox] ${x}`)].join("\n"),
      head,
      unit: `buildq:${r.job}`,
      where: "buildq",
    };
  } catch (e) {
    if (e instanceof SandboxUnavailable) return { none: e.message.slice(0, 300) };
    throw e;
  } finally {
    rmSync(into, { recursive: true, force: true });
  }
}

/** Host `KIT_SANDBOX_EGRESS_DENY`: extra IPv4 CIDRs no box reaches (besides the built-in list and own addresses). */
function egressDeny(env: Record<string, string | undefined>): string[] {
  // every entry goes through: a malformed one makes the endpoint refuse to start (the box is not set up)
  return (hostSetting("KIT_SANDBOX_EGRESS_DENY", env) ?? "").split(/[\s,]+/).filter(Boolean);
}

/** Where the box writes its bundle (bound from its state dir, outside the copy of the tree). */
const BOX_OUT = "/run/kit-sandbox/out";

/**
 * A phase's environment before its endpoints (egress, services). Only the session gets the model relay's env (URLs,
 * placeholder keys, the relay file's own names), as only it gets the relay socket: a gate or rebase runs the tree's
 * code and gets no model env at all (security.md rule 13), so tests in it never aim at a model.
 */
export function phaseEnv(
  c: Pick<BoxConfig, "relay" | "gateEnv" | "secrets">,
  kind: PhaseKind,
  given: Record<string, string | undefined>,
  progs: Record<string, string>,
): Record<string, string> {
  const facts = {
    ...given,
    // the gate in the box runs here (no build queue: no network, no token) and posts nothing
    ...(kind === "gate"
      ? { KIT_GATE_OFFLOADED: "1", KIT_GATE_REQUIRE_COMPLETE: "1", KIT_GATE_STATUS: "0", KIT_GATE_SANDBOX: "1" }
      : {}),
  };
  return {
    // the host's toolchain locations (KIT_SANDBOX_ENV), gate phases only; first, so nothing below is overridden
    ...(kind === "gate" ? (c.gateEnv ?? {}) : {}),
    ...boxEnv(facts, progs, kind === "session" ? loadRelay(c.relay).env : null, c.secrets),
    ...gateFacts(facts),
  };
}

/** The gate flags of a gate phase pass through boxEnv's exact list. */
function gateFacts(f: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of [
    "KIT_GATE_OFFLOADED",
    "KIT_GATE_REQUIRE_COMPLETE",
    "KIT_GATE_STATUS",
    "KIT_GATE_STATUS_URL",
    "KIT_GATE_HOST_STEPS",
    "KIT_GATE_SANDBOX",
  ])
    if (f[k] !== undefined) out[k] = f[k] as string;
  // git identity of the runner's commits (never a credential)
  for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"])
    if (f[k]) out[k] = f[k] as string;
  return out;
}
