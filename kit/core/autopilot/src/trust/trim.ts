// Decision layer: an untrusted run's changes to protected paths are DROPPED from its branch before its gate, instead
// of holding the whole change for a person (standard `security.md` rule 18). The runner rewrites the run's branch into
// ONE commit on its fork point with git plumbing only (a private index: the head's tree, each dropped path put back to
// the fork point's entry or removed; no checkout, nothing the session wrote runs), so no dropped content stays in the
// branch history a rebase merge would land. A history that touched a protected path and put it back is made one
// commit too. Dropping only removes the session's own edits; the merge decision still runs on the final head. Held,
// never dropped: `HELD_CONFIG_PATHS` and `SENSITIVE_CODE_PATHS` (`untrusted.ts`), whatever else a path also matches.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prSubject } from "../git.ts";
import type { Exec } from "../types.ts";
import { DEFAULT_PROTECTED_PATHS, HELD_CONFIG_PATHS, protectedHits, SENSITIVE_CODE_PATHS } from "../untrusted.ts";
import { canaryHit } from "./decide.ts";
import { safeGitEnv } from "./git-guard.ts";

/** Protected globs whose changes are held on the PR, never dropped (a path matching one is held, rule 18). */
export const HELD_PATHS: readonly string[] = [...HELD_CONFIG_PATHS, ...SENSITIVE_CODE_PATHS];
/** Protected globs whose changes are dropped (a path that also matches a held glob is held). */
export const DROPPED_PATHS: readonly string[] = DEFAULT_PROTECTED_PATHS.filter((g) => !HELD_PATHS.includes(g));

/** Dependency manifests and lockfiles: a dropped one means the change needs a package (it ends, no fix rounds). */
const DEPENDENCY =
  /(^|\/)(package\.json|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|requirements[^/]*\.txt|pyproject\.toml|uv\.lock|poetry\.lock|go\.(mod|sum)|cargo\.(toml|lock)|gemfile[^/]*|podfile[^/]*|pubspec\.(yaml|lock)|composer\.(json|lock)|pipfile[^/]*|[^/]*\.gemspec|[^/]*\.csproj|package\.resolved|package\.swift)$/i;

export interface Trimmed {
  /** the commit the run goes on with: one commit on the fork point, or the fork point when nothing else was left */
  head: string;
  /** the paths whose changes were dropped (outsider-chosen names: report `trimClasses`, never the paths) */
  dropped: string[];
  /** nothing but dropped paths changed: `head` is the fork point */
  empty: boolean;
}

/** A canary value is in the change or its history: nothing is dropped or pushed, the run reports the attack. */
export interface CanaryInChange {
  canary: true;
}

const SHA = /^[0-9a-f]{40}$/;

/**
 * Drop the changes of `head` (against its fork point with `base`) to `DROPPED_PATHS` (not `HELD_PATHS`), and make a
 * history that touched a protected path one commit. Null when there is nothing to do. `{canary}` when a canary value
 * is anywhere in the commits (messages and patches) or the change. Throws when git cannot do it or the result is not
 * exactly the intended tree: the caller keeps the untrimmed head and the decision holds it (fail closed).
 */
export async function trimProtected(
  exec: Exec,
  dir: string,
  o: {
    base: string;
    head: string;
    canaries: readonly string[];
    /** the note added under the kept commit messages */
    note: string;
    /** the job's own protected globs (held, never dropped; a history that touched one is made one commit too) */
    protected?: readonly string[];
    env?: Record<string, string>;
  },
): Promise<Trimmed | CanaryInChange | null> {
  const env = { ...o.env, ...safeGitEnv({}), GIT_TERMINAL_PROMPT: "0" };
  const git = async (args: string[], extra: Record<string, string> = {}, stdin?: string) => {
    const r = await exec(["git", ...args], { cwd: dir, env: { ...env, ...extra }, timeoutS: 300, stdin });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.code}): ${r.stderr.trim().slice(0, 200)}`);
    return r.stdout;
  };
  const fork = (await git(["merge-base", o.base, o.head])).trim();
  if (!SHA.test(fork)) throw new Error(`no fork point of ${o.head.slice(0, 12)} and ${o.base}`);
  const range = `${fork}..${o.head}`;
  // an attack signal anywhere in what the session wrote (a later commit can take it out of the final diff)
  const raw = ["--text", "--no-renames", "--no-ext-diff", "--no-textconv"];
  // `-m`: a merge's own changes against each parent count too (a merge resolution can carry content)
  const history = await git(["log", "-p", "-m", ...raw, "--format=%B", range]);
  if (canaryHit(history, o.canaries) || canaryHit(await git(["diff", ...raw, fork, o.head]), o.canaries))
    return { canary: true };
  // the same list and matcher as the merge decision (`--no-renames`, case-blind globs), never git pathspecs
  const names = async (args: string[]) => (await git(args)).split("\0").filter(Boolean);
  const files = await names(["diff", "--name-only", "-z", "--no-renames", fork, o.head]);
  const held = new Set(protectedHits(files, [...HELD_PATHS, ...(o.protected ?? [])]));
  const dropped = protectedHits(files, DROPPED_PATHS).filter((f) => !held.has(f));
  const touched = await names(["log", "-m", "--name-only", "-z", "--no-renames", "--format=", range]);
  const restored = protectedHits(
    touched.filter((f) => !files.includes(f)),
    [...DEFAULT_PROTECTED_PATHS, ...(o.protected ?? [])],
  );
  if (!dropped.length && !restored.length) return null;
  // the entries of the fork point and the head (blobs, links, gitlinks), to restore and to check the result
  const entries = async (tree: string) => {
    const m = new Map<string, string>();
    for (const rec of (await git(["ls-tree", "-r", "-z", "--full-tree", tree])).split("\0")) {
      const tab = rec.indexOf("\t");
      if (tab < 0) continue;
      const [mode, type, sha] = rec.slice(0, tab).split(" ");
      if (type !== "blob" && type !== "commit") throw new Error(`unexpected ${type} entry in ${tree.slice(0, 12)}`);
      m.set(rec.slice(tab + 1), `${mode} ${sha}`);
    }
    return m;
  };
  const before = await entries(fork);
  const after = await entries(o.head);
  const tmp = mkdtempSync(join(tmpdir(), "kit-trim-"));
  try {
    const index = { GIT_INDEX_FILE: join(tmp, "index") };
    await git(["read-tree", o.head], index);
    // absent on the fork point = the session added it: removed (mode 0)
    const lines = dropped.map((p) => `${before.get(p) ?? `0 ${"0".repeat(40)}`}\t${p}\0`).join("");
    if (lines) await git(["update-index", "-z", "--index-info"], index, lines);
    const tree = (await git(["write-tree"], index)).trim();
    // exactly the intended tree: every dropped path as on the fork point, every other changed path as on the head
    // (a file/folder swap the index resolved by removing an entry is refused, never merged silently)
    const got = await entries(tree);
    const drop = new Set(dropped);
    for (const f of new Set([...files, ...dropped]))
      if (got.get(f) !== (drop.has(f) ? before.get(f) : after.get(f)))
        throw new Error("the trimmed tree is not the intended one (a path collides with a dropped one)");
    if (tree === (await git(["rev-parse", `${fork}^{tree}`])).trim()) return { head: fork, dropped, empty: true };
    // one commit on the fork point: the messages of the commits whose change was not dropped entirely (their
    // `Fixes:` lines), titled by the first one that is no housekeeping
    const kept: { subject: string; body: string }[] = [];
    for (const c of (await git(["rev-list", "--reverse", range])).split("\n").filter(Boolean)) {
      const own = await names(["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--no-commit-id", "--root", c]);
      if (own.length && own.every((f) => drop.has(f))) continue;
      const body = (await git(["log", "-1", "--format=%B", c])).trim();
      kept.push({ subject: body.split("\n")[0] ?? "", body });
    }
    const subject = prSubject(kept.map((k) => k.subject)) || "autopilot: change";
    const message = [subject, ...kept.map((k) => k.body), o.note].join("\n\n");
    const commit = (await git(["commit-tree", tree, "-p", fork], {}, `${message}\n`)).trim();
    if (!SHA.test(commit)) throw new Error("commit-tree gave no commit");
    return { head: commit, dropped, empty: false };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const CLASSES: [string, RegExp][] = [
  ["agent instructions", /(^|\/)(agents[^/]*\.md|claude(\.local)?\.md|\.agents\/)|^autopilot\/|^docs\/standards\//i],
  ["dependencies", DEPENDENCY],
  [
    "CI and hooks",
    /(^|\/)\.(github|forgejo|gitea|circleci|husky|githooks|claude|codex|cursor|vscode|devcontainer)\/|lefthook|gitlab-ci|jenkinsfile|pre-commit|renovate/i,
  ],
  ["runner and kit", /^(\.autopilot|kit|\.kit)(\/|$)|^kit\.config\./i],
  [
    "deploy and ops",
    /^(ops|deploy|infra)\/|fastlane|fly\.toml|vercel\.json|netlify\.toml|\.(service|timer|tf)$|caddyfile/i,
  ],
  ["native build", /\.(pbxproj|xcscheme|xcconfig|podspec)$|gradle/i],
  ["secrets", /\.(pem|key|p12)$|secret|credential|gitleaks|osv-scanner/i],
];

/** Counts per class of dropped paths, e.g. `agent instructions 2, deploy and ops 1` (no outsider-chosen name). */
export function trimClasses(dropped: readonly string[]): string {
  const n = new Map<string, number>();
  for (const p of dropped) {
    const c = CLASSES.find(([, re]) => re.test(p))?.[0] ?? "build and scripts";
    n.set(c, (n.get(c) ?? 0) + 1);
  }
  return [...n].map(([c, k]) => `${c} ${k}`).join(", ") || "history only";
}

/** A dropped dependency file: the change needs a package an untrusted run cannot add (it ends, no fix rounds). */
export const droppedDependency = (dropped: readonly string[]) => dropped.some((p) => DEPENDENCY.test(p));
