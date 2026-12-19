/**
 * Files of a Kit package as installed from a pinned revision (Kit "modules from the pin"): the package's own non-test
 * files plus what they reach through relative imports, at their tree paths, and the other Kit packages they import by
 * name (peers). Shared by the CLI (`kit update --from-pin` checks peers) and kit-release's package build
 * (host/host-tools/kit-release/packages.ts); lives here so a platform install, which has no host tools, loads it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";

export const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const DECLARATION = /\.d\.[mc]?ts$/;
const TEST = /\.test\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$|(^|\/)(__tests__|tests?|fixtures)\//;
const SKIP_DIRS = new Set(["node_modules", ".git", ".build", "build", ".gradle"]);

export const slash = (p: string) => p.split(sep).join("/");

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(name)) walk(p, out);
    } else if (st.isFile()) out.push(p);
  }
  return out;
}

/** Every `@kit/*` package of the tree: [package dir relative to the tree, its package.json]. */
export function kitPackages(tree: string): [string, Record<string, unknown>][] {
  const out: [string, Record<string, unknown>][] = [];
  for (const f of walk(join(tree, "core"))) {
    if (!f.endsWith(`${sep}package.json`)) continue;
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(readFileSync(f, "utf8"));
    } catch {
      continue;
    }
    if (typeof pkg.name === "string" && /^@kit\/[a-z0-9][a-z0-9._-]*$/.test(pkg.name))
      out.push([slash(relative(tree, dirname(f))), pkg]);
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

const transpilers = new Map<string, Bun.Transpiler>();
/** Specifiers of one source file: runtime imports (Bun's scanner) plus type-only and declaration ones. */
function specsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const code = text.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (m, str) => (str ? m : ""),
  );
  const typed = [
    ...code.matchAll(/(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*["'`]([.@][^"'`\n]*)["'`]/g),
    ...text.matchAll(/<reference\s+path\s*=\s*["'](\.[^"']*)["']/g),
  ].map((m) => m[1] as string);
  if (DECLARATION.test(file)) return typed;
  const ext = /\.(tsx|jsx|mjs|cjs|js)$/.exec(file)?.[1];
  const loader = ext === "tsx" ? "tsx" : ext === "jsx" ? "jsx" : ext ? "js" : "ts";
  const t = transpilers.get(loader) ?? new Bun.Transpiler({ loader });
  transpilers.set(loader, t);
  try {
    return [
      ...t
        .scanImports(text.replace(/^#![^\n]*/, ""))
        .map((x) => x.path)
        .filter((p) => p.startsWith(".") || p.startsWith("@kit/")),
      ...typed,
    ];
  } catch {
    return typed;
  }
}

/**
 * The tree files a relative specifier names: every runtime and declaration file the import can load
 * (`./x.js` -> x.js, x.ts, x.tsx, x.d.ts; `./x.mjs` -> x.mts, x.d.mts; a directory -> its index files).
 */
function resolveSpec(tree: string, fromRel: string, spec: string): string[] {
  const base = posix.normalize(posix.join(posix.dirname(fromRel), spec.replace(/[?#].*$/, "")));
  if (base.startsWith("../")) return [];
  const m = /^(.*)\.(m|c)?js$/.exec(base);
  const cands = m
    ? [base, `${m[1]}.${m[2] ?? ""}ts`, `${m[1]}.tsx`, `${m[1]}.d.${m[2] ?? ""}ts`]
    : [base, ...["ts", "tsx", "js", "mjs", "cjs", "mts", "cts", "d.ts", "json"].map((e) => `${base}.${e}`)];
  const files = cands.filter((c) => {
    const p = join(tree, c);
    return existsSync(p) && statSync(p).isFile();
  });
  if (files.length) return files;
  return ["index.ts", "index.tsx", "index.js", "index.d.ts"]
    .map((i) => `${base}/${i}`)
    .filter((c) => existsSync(join(tree, c)) && statSync(join(tree, c)).isFile());
}

/** `@kit/<name>` of a bare specifier (`@kit/watch/node` -> `@kit/watch`), else null. */
const kitName = (spec: string) => /^(@kit\/[a-z0-9][a-z0-9._-]*)(?:\/|$)/.exec(spec)?.[1] ?? null;

/**
 * Tree files of one package: its own non-test files, then what they reach through relative imports; and the other Kit
 * packages they import by name (`@kit/watch/node` from a copied file: a peer dependency, so the product's one copy
 * of that package is used). A static relative import that names no file fails the build (the package would break).
 */
export function packageClosure(tree: string, dir: string, self: string): { files: string[]; peers: string[] } {
  const own = walk(join(tree, dir))
    .map((f) => slash(relative(tree, f)))
    .filter((f) => !TEST.test(f.slice(dir.length + 1)) && !/\.md$/.test(f));
  const seen = new Set(own);
  const peers = new Set<string>();
  const missing: string[] = [];
  const queue = own.filter((f) => SOURCE.test(f));
  while (queue.length) {
    const f = queue.pop() as string;
    for (const spec of specsOf(join(tree, f))) {
      if (!spec.startsWith(".")) {
        const name = kitName(spec);
        if (name && name !== self) peers.add(name);
        continue;
      }
      const hits = resolveSpec(tree, f, spec);
      if (!hits.length) missing.push(`${f} -> ${spec}`);
      for (const hit of hits) {
        if (seen.has(hit)) continue;
        seen.add(hit);
        if (SOURCE.test(hit)) queue.push(hit);
      }
    }
  }
  if (missing.length) throw new Error(`${self}: relative imports that name no file: ${missing.sort().join(", ")}`);
  return { files: [...seen].sort(), peers: [...peers].sort() };
}

/** Tree files of one package (packageClosure). */
export function packageFiles(tree: string, dir: string, self = ""): string[] {
  return packageClosure(tree, dir, self).files;
}
