import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/**
 * git settings forced on every command of a run (as `GIT_CONFIG_*` variables, so git started by the kit CLI, a gate
 * step or a hook gets them too): a repository's own config cannot make the runner's git run a program, and replaced
 * objects cannot change what the merge decision reads. Hooks are not switched off (they may never be bypassed):
 * `snapshotGit`/`restoreGit` keep them the ones from before the session.
 */
export const SAFE_GIT_CONFIG: readonly [string, string][] = [
  ["core.fsmonitor", "false"],
  ["protocol.ext.allow", "never"],
];

/** `SAFE_GIT_CONFIG` as variables, appended after the `GIT_CONFIG_*` pairs `env` already holds. */
export function safeGitEnv(env: Record<string, string | undefined>): Record<string, string> {
  const n = Number(env.GIT_CONFIG_COUNT) || 0;
  const out: Record<string, string> = {
    GIT_CONFIG_COUNT: String(n + SAFE_GIT_CONFIG.length),
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  SAFE_GIT_CONFIG.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${n + i}`] = k;
    out[`GIT_CONFIG_VALUE_${n + i}`] = v;
  });
  return out;
}

type Entry =
  | { kind: "file"; data: Buffer; mode: number }
  | { kind: "link"; target: string }
  | { kind: "dir" }
  | { kind: "none" }
  | { kind: "other" };

/** What is at `path` itself (a link is not followed); a read error other than "not there" is thrown. */
function entry(path: string): Entry {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "none" };
    throw e;
  }
  if (st.isSymbolicLink()) return { kind: "link", target: readlinkSync(path) };
  if (st.isDirectory()) return { kind: "dir" };
  if (st.isFile()) return { kind: "file", data: readFileSync(path), mode: st.mode & 0o777 };
  return { kind: "other" };
}

const same = (a: Entry, b: Entry): boolean =>
  a.kind === b.kind &&
  (a.kind !== "file" || (b.kind === "file" && a.mode === b.mode && a.data.equals(b.data))) &&
  (a.kind !== "link" || (b.kind === "link" && a.target === b.target));

/** The files through which a repository makes git run programs or read other history, as they were before. */
export interface GitSnapshot {
  /** The main checkout: names in the run file are relative to it. */
  top: string;
  /** The common git dir (and where it really is) and its `hooks` dir, whose every entry is kept. */
  common: string;
  commonReal: string;
  hooks: string;
  files: Map<string, Entry>;
  /** The worktree's HEAD: put back only after a session (the runner moves it itself, e.g. to the merged commit). */
  head?: { path: string; entry: Entry };
}

/** The admin dir of a checkout and its common dir, read from the files (no git run in the tree). */
function gitDirs(tree: string): { admin: string; common: string } | null {
  const dotGit = join(tree, ".git");
  const e = entry(dotGit);
  if (e.kind === "dir") return { admin: dotGit, common: dotGit };
  if (e.kind !== "file") return null;
  const m = /^gitdir:\s*(.+)$/m.exec(e.data.toString("utf8"));
  if (!m?.[1]) return null;
  const admin = resolve(tree, m[1].trim());
  const c = entry(join(admin, "commondir"));
  return { admin, common: c.kind === "file" ? resolve(admin, c.data.toString("utf8").trim()) : admin };
}

/**
 * Snapshot of the main checkout's git control files, taken before an untrusted run creates its worktree: the shared
 * config, `info/attributes`, `info/grafts` and every hook. `addWorktree` adds the worktree's own files.
 */
export function snapshotGit(repo: string): GitSnapshot | null {
  const d = gitDirs(repo);
  if (!d) return null;
  const hooks = join(d.common, "hooks");
  const snap: GitSnapshot = {
    top: repo,
    common: d.common,
    commonReal: realpathSync(d.common),
    hooks,
    files: new Map(),
  };
  for (const p of [
    join(d.common, "config"),
    join(d.common, "config.worktree"),
    join(d.common, "info", "attributes"),
    join(d.common, "info", "grafts"),
    hooks,
  ])
    snap.files.set(p, entry(p));
  if (snap.files.get(hooks)?.kind === "dir")
    for (const name of readdirSync(hooks)) snap.files.set(join(hooks, name), entry(join(hooks, name)));
  return snap;
}

/**
 * Add a worktree's own control files once it exists: its `.git` link file and its admin `commondir`, `gitdir`,
 * `config.worktree` and `HEAD` (a session that detaches HEAD would get a different commit gated and decided than the
 * branch the runner pushes).
 */
export function addWorktree(snap: GitSnapshot, tree: string): void {
  const d = gitDirs(tree);
  const paths = [join(tree, ".git")];
  if (d) {
    paths.push(join(d.admin, "commondir"), join(d.admin, "gitdir"), join(d.admin, "config.worktree"));
    snap.head = { path: join(d.admin, "HEAD"), entry: entry(join(d.admin, "HEAD")) };
  }
  for (const p of paths) if (!snap.files.has(p)) snap.files.set(p, entry(p));
}

/**
 * Every dir below `top` down to `dir` is a real dir again (a dir swapped for a link would redirect the writes). False
 * when one is gone: the worktree was removed, nothing to put back there.
 */
function realDirs(top: string, dir: string, changed: Set<string>): boolean {
  const rel = relative(top, dir);
  if (!rel || rel.startsWith("..")) return entry(dir).kind === "dir";
  let at = top;
  for (const part of rel.split(sep)) {
    at = join(at, part);
    const e = entry(at);
    if (e.kind === "dir") continue;
    if (e.kind === "none") return false;
    changed.add(at);
    rmSync(at, { force: true });
    mkdirSync(at);
  }
  return true;
}

/**
 * Put back what changed since the snapshot: files rewritten, swapped for links or removed get their old bytes; entries
 * added in `hooks` are removed; `afterSession` also the worktree's HEAD. Nothing is followed through a link. Returns
 * the changed paths, relative to the main checkout.
 */
export function restoreGit(snap: GitSnapshot, afterSession = false): string[] {
  // the common dir itself swapped for a link or another dir: stop, never sweep or write through it
  if (entry(snap.common).kind !== "dir" || realpathSync(snap.common) !== snap.commonReal)
    throw new Error(`git guard: ${snap.common} is no longer the repository's git dir`);
  const changed = new Set<string>();
  const put = (path: string, before: Entry) => {
    if (!realDirs(path.startsWith(snap.common + sep) ? snap.common : dirname(path), dirname(path), changed)) return;
    const now = entry(path);
    if (same(before, now)) return;
    changed.add(path);
    if (now.kind !== "none") rmSync(path, { force: true, recursive: now.kind === "dir" });
    if (before.kind === "file") {
      writeFileSync(path, before.data, { flag: "wx" });
      chmodSync(path, before.mode);
    } else if (before.kind === "dir") mkdirSync(path);
    else if (before.kind === "link") symlinkSync(before.target, path);
  };
  put(snap.hooks, snap.files.get(snap.hooks) ?? { kind: "none" });
  for (const [path, before] of snap.files) if (path !== snap.hooks) put(path, before);
  if (afterSession && snap.head) put(snap.head.path, snap.head.entry);
  if (entry(snap.hooks).kind === "dir")
    for (const name of readdirSync(snap.hooks)) {
      const path = join(snap.hooks, name);
      if (snap.files.has(path)) continue;
      changed.add(path);
      rmSync(path, { force: true, recursive: true });
    }
  return [...changed].map((p) => relative(snap.top, p)).sort();
}
