/**
 * Release inputs derived from the import graph (release-contract.md rule 10): what a deployable unit's build reads is
 * the closure of its entry files' imports, mapped to the workspace packages they live in. Hand lists of inputs miss a
 * package the code imports (a Kit module added later), and then a change there never redeploys the unit.
 *
 *   importClosure(["packages/server/lib/worker.ts"], root) -> { files, packages: ["kit/core/security", ...] }
 *
 * Bun's transpiler scans each file (type-only imports are erased, as in the bundle) and Bun's resolver follows
 * workspace links, tsconfig paths and package exports; anything that resolves outside the repo or under
 * node_modules (registry packages: the lockfile covers them) ends the walk. Pure apart from reading the files.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";

const CODE = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

const loaderOf = (file: string): "ts" | "tsx" | "js" | "jsx" => {
  const ext = extname(file);
  return ext === ".tsx"
    ? "tsx"
    : ext === ".jsx"
      ? "jsx"
      : ext === ".js" || ext === ".mjs" || ext === ".cjs"
        ? "js"
        : "ts";
};

/** The repo-relative workspace package dir (nearest package.json) of a repo file, or "" for the root package. */
export function packageOf(file: string, root: string): string {
  for (let dir = dirname(file); dir.startsWith(root); dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return relative(root, dir);
    if (dir === root) break;
  }
  return "";
}

/** Code files under a directory (tests and node_modules left out): an entry dir = every module in it (route files). */
function codeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "test" || e.name.startsWith(".")) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...codeFiles(p));
    else if (CODE.has(extname(e.name)) && !/\.test\.[cm]?[jt]sx?$/.test(e.name)) out.push(p);
  }
  return out;
}

/**
 * Every repo file the entries import (transitively) and the workspace packages those files belong to. An entry is a
 * file or a directory (all its modules: a router whose routes are file names, not imports).
 */
export function importClosure(entries: string[], root: string): { files: string[]; packages: string[] } {
  const top = realpathSync(root);
  const seen = new Set<string>();
  const queue = entries
    .map((e) => join(top, e))
    .filter((f) => existsSync(f))
    .flatMap((f) => (statSync(f).isDirectory() ? codeFiles(f) : [f]));
  const transpilers = new Map<string, InstanceType<typeof Bun.Transpiler>>();
  while (queue.length) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!CODE.has(extname(file))) continue;
    const loader = loaderOf(file);
    let t = transpilers.get(loader);
    if (!t) {
      t = new Bun.Transpiler({ loader });
      transpilers.set(loader, t);
    }
    let imports: { path: string }[] = [];
    try {
      imports = t.scanImports(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    for (const { path } of imports) {
      if (path.startsWith("node:") || path.startsWith("bun:") || path.startsWith("cloudflare:")) continue;
      let to: string;
      try {
        to = realpathSync(Bun.resolveSync(path, dirname(file)));
      } catch {
        continue;
      }
      if (!to.startsWith(`${top}/`) || to.includes("/node_modules/") || !statSync(to).isFile()) continue;
      queue.push(to);
    }
  }
  const files = [...seen].map((f) => relative(top, f)).sort();
  const packages = [...new Set([...seen].map((f) => packageOf(f, top)))].filter(Boolean).sort();
  return { files, packages };
}

const covers = (prefix: string, dir: string) => {
  const p = prefix.replace(/\/+$/, "");
  return dir === p || dir.startsWith(`${p}/`) || p.startsWith(`${dir}/`);
};

/** Workspace packages a unit imports that none of its declared input prefixes covers (pure). */
export function missingInputs(declared: string[], packages: string[]): string[] {
  return packages.filter((dir) => !declared.some((p) => covers(p, dir)));
}

/** Declared inputs plus every imported package the list misses: what the release diffs over. */
export function derivedInputs(declared: string[], entries: string[], root: string): string[] {
  return [...declared, ...missingInputs(declared, importClosure(entries, root).packages)];
}
