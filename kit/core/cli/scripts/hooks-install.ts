#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
// Installs the git hooks named in lefthook.yml as small kit stubs (the `prepare` script runs this on `bun install`).
// `lefthook install` writes the absolute lefthook path of the worktree that ran it into the shared hooks dir, so
// hooks break (or pass silently: "Can't find lefthook in PATH" exits 0) once that worktree is gone. The stub finds
// lefthook in the worktree being pushed from and refuses the commit or push when it is not installed there.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { gitEnv } from "../../gates/src/git-env.ts";

export const HOOK_MARKER = "# kit-git-hook v1";
const GIT_HOOKS = new Set([
  "pre-commit",
  "commit-msg",
  "prepare-commit-msg",
  "post-commit",
  "pre-push",
  "post-checkout",
  "post-merge",
  "pre-rebase",
]);

/** Hook names: the top-level keys of lefthook.yml that are git hooks; pre-commit and pre-push at least (kit preset). */
export function hookNames(root: string): string[] {
  const names = new Set(["pre-commit", "pre-push"]);
  const file = join(root, "lefthook.yml");
  if (existsSync(file))
    for (const [, name = ""] of readFileSync(file, "utf8").matchAll(/^([a-z-]+):/gm))
      if (GIT_HOOKS.has(name)) names.add(name);
  return [...names].sort();
}

export function stub(hook: string): string {
  return `#!/bin/sh
${HOOK_MARKER} (kit/core/cli/scripts/hooks-install.ts): runs lefthook of the worktree in use; fails closed.
root="$(git rev-parse --show-toplevel)" || exit 1
bin="$root/node_modules/.bin/lefthook"
if [ ! -e "$bin" ]; then
  echo "kit git hook ${hook}: lefthook is not installed in $root; run \\\`bun install\\\` there" >&2
  exit 1
fi
exec bun "$bin" run --no-auto-install "${hook}" "$@"
`;
}

/** Hooks dir git uses for this checkout (honours core.hooksPath; shared by all worktrees), or null outside git. */
export function hooksDir(root: string): string | null {
  // gitEnv: `bun install` run from inside another repo's hook (a test fixture) must not resolve that repo's hooks dir.
  const r = spawnSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: root, encoding: "utf8", env: gitEnv() });
  if (r.status !== 0) return null;
  const dir = r.stdout.trim();
  return isAbsolute(dir) ? dir : join(root, dir);
}

export function installHooks(root: string): string[] {
  const dir = hooksDir(root);
  if (!dir) return [];
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const hook of hookNames(root)) {
    const path = join(dir, hook);
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      // A hand-written hook is kept beside it (lefthook's own convention); lefthook's and older kit stubs are replaced.
      if (!text.includes(HOOK_MARKER) && !text.includes("lefthook") && !existsSync(`${path}.old`))
        renameSync(path, `${path}.old`);
    }
    writeFileSync(path, stub(hook));
    chmodSync(path, 0o755);
    written.push(path);
  }
  return written;
}

if (import.meta.main) {
  const written = installHooks(process.cwd());
  if (written.length)
    console.log(`kit git hooks: ${written.length} installed (${hookNames(process.cwd()).join(", ")})`);
}
