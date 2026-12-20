import { join, posix } from "node:path";
import { listFiles, matchesAny } from "../../gates/src/index.ts";
import { tryReadJson } from "./fsx.ts";

type PackageJson = {
  name?: string;
  workspaces?: string[] | { packages?: string[] };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

/**
 * Workspace packages of a product: package name -> repo-relative directory, from the root package.json `workspaces`
 * globs (array or `{ packages }`) over the files of the tree (ignored files such as node_modules never count).
 */
export function workspacePackages(root: string, files: string[] = listFiles(root)): Map<string, string> {
  const pkg = tryReadJson<PackageJson>(join(root, "package.json"));
  const globs = Array.isArray(pkg?.workspaces) ? pkg.workspaces : (pkg?.workspaces?.packages ?? []);
  const out = new Map<string, string>();
  if (!globs.length) return out;
  const dirGlobs = globs.map((g) => {
    const negated = g.startsWith("!");
    const body = (negated ? g.slice(1) : g).replace(/^\.\//, "").replace(/\/+$/, "");
    return `${negated ? "!" : ""}${body}`;
  });
  for (const f of files) {
    if (posix.basename(f) !== "package.json" || f === "package.json") continue;
    const dir = posix.dirname(f);
    if (!matchesAny(dir, dirGlobs)) continue;
    const name = tryReadJson<PackageJson>(join(root, f))?.name;
    if (name && !out.has(name)) out.set(name, dir);
  }
  return out;
}

/**
 * Directories of the workspace packages the package in `dir` depends on through the `workspace:` protocol, followed
 * transitively (a client that imports a contract package that imports a util package reads all three). The package
 * itself and Kit modules (`kit/...`, keyed by what a step reaches, kit-reach.ts) are left out. Sorted.
 */
export function workspaceDeps(root: string, dir: string, packages: Map<string, string>): string[] {
  const seen = new Set<string>([dir]);
  const out: string[] = [];
  const queue = [dir];
  while (queue.length) {
    const at = queue.shift() as string;
    const pkg = tryReadJson<PackageJson>(join(root, at, "package.json"));
    if (!pkg) continue;
    for (const field of DEP_FIELDS)
      for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
        if (typeof spec !== "string" || !spec.startsWith("workspace:")) continue;
        const depDir = packages.get(name);
        if (!depDir || seen.has(depDir)) continue;
        seen.add(depDir);
        if (depDir === "kit" || depDir.startsWith("kit/")) continue;
        out.push(depDir);
        queue.push(depDir);
      }
  }
  return out.sort();
}
