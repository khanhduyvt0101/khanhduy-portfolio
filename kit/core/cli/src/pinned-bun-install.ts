import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export function hasPinnedPackages(root: string): boolean {
  return lstatSync(join(root, ".kit", "pin"), { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

// Bun's isolated linker recopies file: dependencies on every install. Its first copy preserves the pin's
// read-only file modes; the second install cannot overwrite those copies as the build user. Discard only the
// generated copies of pinned packages. The frozen install rebuilds their peer links and keeps the rest warm.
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

export async function installPinnedWorkspace(root: string, quiet: boolean): Promise<number> {
  if (!existsSync(join(root, "package.json"))) return 0;
  if (!quiet) console.error("kit gate: installing workspace dependencies");
  clearPinnedBunCopies(root);
  const install = Bun.spawn(["bun", "install", "--frozen-lockfile"], {
    cwd: root,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  });
  const code = await install.exited;
  if (code === 0 && !quiet) console.error("kit gate: starting checks");
  return code;
}
