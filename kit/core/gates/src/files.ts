import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { gitEnv } from "./git-env.ts";

const SKIP_DIRS = new Set([".git", "node_modules", ".kit/cache"]);

function git(root: string, args: string[]): string | null {
  const run = Bun.spawnSync(["git", ...args], { cwd: root, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
  return run.exitCode === 0 ? run.stdout.toString() : null;
}

function walk(root: string, dir: string, out: string[]): void {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !SKIP_DIRS.has(rel)) walk(root, rel, out);
    } else if (entry.isFile()) out.push(rel);
  }
}

/** Every file of the working tree that is not ignored (tracked + untracked), repo-relative, sorted. */
export function listFiles(root: string): string[] {
  const listed = git(root, ["ls-files", "-co", "--exclude-standard", "-z"]);
  let files: string[];
  if (listed === null) {
    files = [];
    walk(root, "", files);
  } else files = listed.split("\0").filter(Boolean);
  // a symlink counts even when its target is missing here (the pin link of a host without that Kit revision)
  return files.filter((f) => !f.startsWith(".kit/cache/") && present(join(root, f))).sort();
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Files changed since the merge-base with the default branch (the remote's HEAD, else main, else master), plus
 * uncommitted and untracked ones. Returns null when there is no usable base: not a git repo, no default branch, or a
 * clean tree whose HEAD is already in the base (a build-queue clone that checked the head out as `main`, or a gate
 * on the default branch itself): nothing tells what the change was, so the caller checks everything. A repo on
 * `master` with a stale `main` once diffed against the wrong branch and ran no step for a native change.
 */
export function changedFiles(root: string, baseRef?: string): string[] | null {
  const head = git(root, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"])?.trim();
  const candidates = baseRef ? [baseRef] : [...(head ? [head] : []), "origin/main", "origin/master", "main", "master"];
  let base: string | null = null;
  for (const ref of candidates) {
    const found = git(root, ["merge-base", "HEAD", ref]);
    if (found) {
      base = found.trim();
      break;
    }
  }
  if (!base) return null;
  // both sides of a rename: moving a file out of a step's inputs changes that step too
  const diff = git(root, ["diff", "--no-renames", "--name-only", "-z", base]);
  const untracked = git(root, ["ls-files", "-o", "--exclude-standard", "-z"]);
  // a list that could not be read is no evidence that a step is unaffected: the caller checks everything
  if (diff === null || untracked === null) return null;
  const headSha = git(root, ["rev-parse", "HEAD"])?.trim();
  if (!baseRef && base === headSha && !diff.replaceAll("\0", "") && !untracked.replaceAll("\0", "")) return null;
  const all = new Set([...diff.split("\0"), ...untracked.split("\0")].filter(Boolean));
  return [...all].filter((f) => !f.startsWith(".kit/cache/")).sort();
}

/** True when `path` matches the glob list. A pattern starting with `!` removes matches. */
export function matchesAny(path: string, patterns: string[]): boolean {
  let hit = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    const glob = new Bun.Glob(negated ? pattern.slice(1) : pattern);
    if (glob.match(path)) hit = !negated;
  }
  return hit;
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

const hashMemo = new Map<string, string>();

/**
 * Content hash of a file, memoised by size and mtime within one process. A git submodule is listed as one path that
 * is a directory: it is keyed by the commit checked out there (empty when not initialised), never read as a file.
 */
export function fileHash(root: string, rel: string): string {
  const full = join(root, rel);
  // a symlink is keyed by where it points (git stores it so), never by the tree it reaches: the Kit pin link moves
  // with the pin and the release behind it is the same everywhere
  // (a link to a file also by that file's content, as before)
  if (lstatSync(full).isSymbolicLink()) {
    let target = "";
    try {
      if (statSync(full).isFile()) target = sha256(readFileSync(full));
    } catch {}
    return sha256(`symlink\0${readlinkSync(full)}\0${target}`);
  }
  const stat = statSync(full);
  if (stat.isDirectory()) {
    // not initialised: no .git inside, and rev-parse would answer the parent repo's HEAD
    const head = existsSync(join(full, ".git")) ? git(full, ["rev-parse", "HEAD"])?.trim() : "";
    return sha256(`gitlink\0${head ?? ""}`);
  }
  const memoKey = `${full}:${stat.size}:${stat.mtimeMs}`;
  let hash = hashMemo.get(memoKey);
  if (!hash) {
    hash = sha256(readFileSync(full));
    hashMemo.set(memoKey, hash);
  }
  return hash;
}
