import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

export function hasPinnedPackages(root: string): boolean {
  return lstatSync(join(root, ".kit", "pin"), { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

// Bun's isolated linker recopies file: dependencies on every install INTO the existing copy: a read-only copy cannot
// be overwritten as the build user, and a writable one is written over without truncating it, so a pinned file that
// got shorter with the new revision keeps the old file's tail (a package.json then reads "Expected end of file in
// JSON"). Discard only the generated copies of pinned packages before every install and whenever `.kit/pin` moves;
// the next (frozen) install recopies them from the pin, rebuilds their peer links and keeps the rest warm.
export function clearPinnedBunCopies(root: string): void {
  if (!hasPinnedPackages(root)) return;
  const modules = join(root, "node_modules");
  const store = join(modules, ".bun");
  if (!lstatSync(modules, { throwIfNoEntry: false })?.isDirectory()) return;
  if (!lstatSync(store, { throwIfNoEntry: false })?.isDirectory()) return;
  const pinnedEntry = /^@kit\+([a-z0-9][a-z0-9._-]*)@file\+\.kit\+pin\+packages\+@kit\+\1(?:\+[0-9a-f]+)?$/;
  for (const entry of readdirSync(store, { withFileTypes: true })) {
    if (entry.isDirectory() && pinnedEntry.test(entry.name))
      rmSync(join(store, entry.name), { recursive: true, force: true });
  }
}

/**
 * Why this tree's install no longer matches its pin, or null. A linked `@kit/<name>` of a pinned package (in the root
 * `node_modules` or a workspace's) whose copy is gone (`.kit/pin` moved and the copies were dropped, but no install
 * followed) or whose package.json differs from the pin's. The gate's own steps run on this machine's install: an
 * offloaded gate installs only in its job, so a step left here (kit:compat-replay serving the candidate with wrangler)
 * failed `Could not resolve "@kit/watch/worker"` on a tree that passed everywhere else (2026-12-20 fleet sync).
 */
export function pinnedInstallStale(root: string): string | null {
  if (!hasPinnedPackages(root)) return null;
  const pinned = join(root, ".kit", "pin", "packages", "@kit");
  for (const dir of [root, ...workspaceDirs(root)]) {
    const scope = join(dir, "node_modules", "@kit");
    let names: string[];
    try {
      names = readdirSync(scope);
    } catch {
      continue;
    }
    for (const name of names) {
      const want = join(pinned, name, "package.json");
      if (!lstatSync(join(scope, name), { throwIfNoEntry: false })?.isSymbolicLink() || !existsSync(want)) continue;
      const rel = `${dir === root ? "" : `${dir.slice(root.length + 1)}/`}node_modules/@kit/${name}`;
      const have = join(scope, name, "package.json");
      if (!existsSync(have)) return `${rel}: its copy is missing`;
      if (readFileSync(have, "utf8") !== readFileSync(want, "utf8")) return `${rel}: not the pinned revision's copy`;
    }
  }
  return null;
}

/** Workspace dirs of the root package.json (`dir` or `dir/*` entries; other patterns are left out). */
function workspaceDirs(root: string): string[] {
  let spec: unknown;
  try {
    spec = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).workspaces;
  } catch {
    return [];
  }
  const list = Array.isArray(spec) ? spec : ((spec as { packages?: unknown } | undefined)?.packages ?? []);
  const out: string[] = [];
  for (const w of Array.isArray(list) ? list : []) {
    if (typeof w !== "string" || w.startsWith("!")) continue;
    if (w.endsWith("/*") && !w.slice(0, -2).includes("*")) {
      const base = join(root, w.slice(0, -2));
      try {
        for (const e of readdirSync(base, { withFileTypes: true })) if (e.isDirectory()) out.push(join(base, e.name));
      } catch {}
    } else if (!w.includes("*")) out.push(join(root, w));
  }
  return out;
}

export async function installPinnedWorkspace(root: string, quiet: boolean): Promise<number> {
  if (!existsSync(join(root, "package.json"))) return 0;
  if (!quiet) console.error("kit gate: installing workspace dependencies");
  clearPinnedBunCopies(root);
  // umask 022 for the install only: bun chmods the bin targets it hard-links from the host's shared cache to
  // 0777 & ~umask, so a caller under 077 closed them for every other tree (autopilot git.ts sharedUmask)
  const mask = process.umask(0o022);
  let install: ReturnType<typeof Bun.spawn>;
  try {
    install = Bun.spawn(["bun", "install", "--frozen-lockfile"], {
      cwd: root,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
    });
  } finally {
    process.umask(mask);
  }
  const code = await install.exited;
  if (code === 0 && !quiet) console.error("kit gate: starting checks");
  return code;
}
