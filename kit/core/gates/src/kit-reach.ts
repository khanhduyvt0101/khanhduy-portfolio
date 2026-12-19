import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { matchesAny } from "./files.ts";

/**
 * Which vendored Kit files a gate step reads, derived from what its files reference (per-module pass keys).
 *
 * A step with `inputs` is keyed by its inputs, the product globals and the Kit files it reaches, not by the whole
 * `kit/core`: a Kit change re-runs only the steps that read a changed file. Reach starts at the step's input files,
 * the files its command names and the package scripts it runs, and follows, transitively (product files too):
 * - import/require/`from` specifiers (`./x.js` also as `x.ts`/`x.d.ts`; one that lands in the Kit but resolves to
 *   no file reaches its whole module) and every relative path token (`./x`, `../x`);
 * - every `kit/core/<path>` mention left in the code (comments dropped; scripts, Xcode/Gradle projects, spawn
 *   arguments) and `"kit", "core", "<module>"` path segments (a whole module, or the whole Kit without a module);
 * - `@kit/<package>[/sub]` imports: the `exports` targets and the package.json, else the whole package; a declared
 *   `@kit/*` dependency alone reads only that package.json;
 * - a Kit file with a computed `import(...)`/`require(...)`: its whole module; a product file whose computed import
 *   may leave its directory (`../`, a bare expression) or names the Kit, or an executable source too big to read:
 *   the whole Kit.
 * The key holds every reached Kit code file plus the other files (data, native sources, configs) in or below the
 * directory of a reached file; a reached Kit project file (package.json, a tsconfig not only `extends`-ed,
 * vitest/gradle/swift project) reaches its whole directory, and a file name in a Kit string ("x.json") the module's
 * files of that name. `.kit/manifest.json` keys the step when it runs pinned code (a thin-vendoring stub, the
 * forwarder, the `kit-release` tool: the pinned revision is not in the tree) or when a reached file reads it.
 * Over-approximation is the rule: a mention that is not a read costs a re-run, a missed read is a false cache hit.
 */

const KIT = "kit/core/";
const KEY_EXCLUDE = ["kit/core/docs/**", "kit/core/**/*.md"];
const FORWARDER = "kit/core/config/bin/kit.ts";
// a thin-vendoring stub (host/cli thin.ts) starts with this line: running it runs the pinned revision's file
const STUB_MARK = "// Kit thin vendoring";
const CONFIG_FILES = new Set(["kit.config.ts", "kit.config.js"]);
// prose names paths without reading them
const PROSE = /\.(md|mdx|txt|rst|adoc)$|(^|\/)(LICENSE|NOTICE|CHANGELOG)[^/]*$/i;
const LOCKFILES = new Set(["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"]);
const MANIFEST = ".kit/manifest.json";
// the pin link (host/cli from-pin.ts): what it reaches is the pinned revision, keyed by the manifest
const PIN_LINK = ".kit/pin";
const PIN_PATH = /(?<![\w.-])\.kit\/pin(?![\w.-])/;
const MAX_BYTES = 4 * 1024 * 1024;
const TEXT_SKIP =
  /\.(png|jpe?g|gif|webp|ico|icns|pdf|zip|gz|zst|tar|woff2?|ttf|otf|mp[34]|mov|wav|webm|wasm|car|a|o|so|dylib|jar|keystore|p12)$/i;
const JS = /\.(m?[jt]sx?|cjs|cts|mts)$/;
const SCRIPT = /\.(sh|bash|zsh|py|rb)$|(^|\/)Makefile$/;
const HASH_COMMENTS = /\.(sh|bash|zsh|py|ya?ml|toml|rb|env)$|(^|\/)(Makefile|Dockerfile|Gemfile|Brewfile)$/;

const SPEC =
  /(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*["'`]([^"'`\n]+)["'`]|<reference\s+path\s*=\s*["']([^"']+)["']/g;
const KIT_PATH = /kit\/core\/[A-Za-z0-9_.\-/]+/g;
const KIT_PKG = /@kit\/[a-z0-9][a-z0-9._-]*(?:\/[A-Za-z0-9_.\-/]+)?/g;
const REL = /(?<![A-Za-z0-9_@])\.\.?\/[A-Za-z0-9_.\-/]*/g;
// a computed import: not a plain literal (a template literal with ${...}, a literal joined with `+`)
const DYNAMIC = /(?<![.\w$])(?:import|require)\s*\(\s*(?:(?!["'`])[^)\s]|`[^`]*\$\{|(["'`])[^"'`]*\1\s*\+)/g;
// `kit/core` named as a root (a variable a script joins later): the whole Kit
const KIT_ROOT = /(?<![\w/.-])(?:\.\/)?kit\/core(?![\w/.-])/;

// a file a script or command runs or sources (`source scripts/common.sh`, `bun tools/x.ts`): resolved against the
// file's directory, the step's directory and the repo root
const WORD =
  /(?:^|[\s;&|(])(?:source|\.|sh|bash|zsh|bun|bunx|node|python3?|exec|tsx)(?:\s+-[\w-]+)*\s+["']?([\w.-]+(?:\/[\w.-]+)*)/gm;
// path segments joined at run time: join(root, "kit", "core", "security") / resolve("kit").resolve("core")
const SEGMENTS =
  /["'`]kit["'`]\s*\)?\s*[,.]\s*(?:resolve\s*\(\s*)?["'`]core["'`](?:\s*\)?\s*[,.]\s*(?:resolve\s*\(\s*)?["'`]([\w-]+)["'`])?/g;
const MANIFEST_READ = /\.kit\/manifest\.json|["'`]\.kit["'`]\s*,\s*["'`]manifest\.json["'`]/;
// a project file reached in the Kit stands for its whole directory (tsc/vitest/swift/gradle read what it includes)
const PROJECT =
  /(^|\/)(tsconfig[\w.-]*\.json|package\.json|(vitest|vite|bunfig)\.config\.\w+|bunfig\.toml|Package\.swift|(build|settings)\.gradle(\.kts)?|pyproject\.toml|project\.yml)$/;
// a file name in a string ("x.json", "y.ts"): a path built with join() reaches a same-named file of the module
const BASENAME = /["'`]([\w.-]+\.[A-Za-z]{1,5})["'`]/g;
const FLAGS = String.raw`(?:\s+--?[\w-]+(?:[= ][\w./-]+)?)*`;
// `bun run build`, `bun --cwd x run build`, `bun run --cwd x build`, `npm run -w x build`, `yarn build`
const RUN_SCRIPT = new RegExp(
  String.raw`(?:^|[\s;&|(])(?:bun|npm|pnpm|yarn)${FLAGS}\s+(?:run${FLAGS}\s+)?([\w:.@/][\w:.@/-]*)`,
  "g",
);
const CWD_ARG = /(?:--cwd[= ]|(?:^|[\s;&|(])cd\s+)([\w./-]+)/g;

interface Refs {
  paths: string[];
  /** relative import specifiers (a Kit one that resolves to nothing reaches its whole module) */
  specs: string[];
  /** files read alone (a tsconfig `extends` target): no project expansion */
  solo: string[];
  /** `@kit/*` packages declared as dependencies: only their package.json is read */
  deps: string[];
  names: string[];
  pkgs: string[];
  /** Kit module directories (or `kit/core` itself) named by joined path segments */
  dirs: string[];
  dynamic: boolean;
  /** a computed import that may leave the file's directory, or a source too big to read: the whole Kit */
  everything: boolean;
  /** reads .kit/manifest.json */
  manifest: boolean;
  /** runs pinned code: a stub, the forwarder named outside the Kit, or the host `kit-release` tool */
  pin: boolean;
  /** a thin-vendoring stub: running it (not reading it) runs the pinned revision's file */
  stub: boolean;
  /** imports a package from outside the tree (node_modules: the product's lockfile decides what it is) */
  bare: boolean;
  /** text that must not be in a shared test (cwd, environment, file system, processes) */
  impure: boolean;
  /** path-like words of a script or command (resolved against the file's and the step's directory) */
  words: string[];
  /** names `kit/core` itself (a root a script joins later): the whole Kit */
  root: boolean;
}

const NONE: Refs = {
  paths: [],
  specs: [],
  solo: [],
  deps: [],
  names: [],
  pkgs: [],
  dirs: [],
  dynamic: false,
  everything: false,
  manifest: false,
  pin: false,
  bare: false,
  stub: false,
  impure: false,
  words: [],
  root: false,
};

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts", trimUnusedImports: false }),
  tsx: new Bun.Transpiler({ loader: "tsx", trimUnusedImports: false }),
};

/**
 * Text without comments (JS/TS: also without types; strings kept): a path in a comment is no read. Shell-like files
 * lose their `#` comment lines (not the shebang); other files stay as they are.
 */
function codeOf(file: string, text: string): string {
  if (JS.test(file))
    try {
      return (/\.[jt]sx$/.test(file) ? transpilers.tsx : transpilers.ts).transformSync(text);
    } catch {
      return text;
    }
  if (HASH_COMMENTS.test(file)) return text.replace(/^[ \t]*#(?!!).*$/gm, "");
  return text;
}

export interface KitReach {
  /** Kit module directories the step reaches (`kit/core/<id>`). */
  modules: string[];
  /** Kit files the step reaches. */
  files: string[];
  /** The step runs code of the pinned Kit revision (thin vendoring). */
  pin: boolean;
  /** A reached file reads .kit/manifest.json. */
  manifest: boolean;
  /** Why: module (or `pin`) -> first file reached in it and the file that referenced it. */
  via: Record<string, string>;
  /** A reached file imports a package from outside the tree. */
  bare: boolean;
  /** A reached file reads the working directory or the environment. */
  impure: boolean;
}

interface Tree {
  root: string;
  files: Set<string>;
  sorted: string[];
  moduleDirs: string[];
  pkgDirs: Map<string, string>;
  /** modules come from the pin (manifest `kit.fromPin`, or the `.kit/pin` link is listed) */
  fromPin: boolean;
  /** per file: its refs and the size:mtime they were read at (a step that rewrites a file mid-run is seen) */
  refs: Map<string, { sig: string; r: Refs }>;
}

// one per file list (a gate run lists the tree once): module layout and file reads are shared by every step
const trees = new WeakMap<string[], Tree>();

function tree(root: string, files: string[]): Tree {
  let t = trees.get(files);
  if (t && t.root === root) return t;
  const sorted = [...files].sort();
  const dirs = new Set<string>();
  let fromPin = false;
  try {
    const manifest = JSON.parse(readFileSync(join(root, MANIFEST), "utf8")) as {
      modules?: Record<string, unknown>;
      kit?: { fromPin?: unknown };
    };
    for (const m of Object.keys(manifest.modules ?? {})) dirs.add(`${KIT}${m}`);
    fromPin = Array.isArray(manifest.kit?.fromPin) && manifest.kit.fromPin.length > 0;
  } catch {}
  for (const f of sorted) if (f.startsWith(KIT)) dirs.add(f.split("/").slice(0, 3).join("/"));
  const pkgDirs = new Map<string, string>();
  for (const f of sorted)
    if (f.startsWith(KIT) && f.endsWith("/package.json"))
      try {
        const name = (JSON.parse(readFileSync(join(root, f), "utf8")) as { name?: string }).name;
        if (name?.startsWith("@kit/")) pkgDirs.set(name, dirname(f));
      } catch {}
  t = {
    root,
    files: new Set(sorted),
    sorted,
    moduleDirs: [...dirs].sort((a, b) => b.length - a.length),
    pkgDirs,
    fromPin: fromPin || sorted.includes(PIN_LINK),
    refs: new Map(),
  };
  trees.set(files, t);
  return t;
}

/** Module directory of a Kit file: the longest manifest module that holds it. */
function moduleOf(t: Tree, file: string): string | null {
  if (!file.startsWith(KIT)) return null;
  for (const dir of t.moduleDirs) if (file.startsWith(`${dir}/`)) return dir;
  return file.split("/").slice(0, 3).join("/");
}

/** Tree files a path names: the file (with JS/TS extension and declaration variants), or all under a directory. */
function resolvePath(t: Tree, path: string, mention = false): string[] {
  const p = posix.normalize(path).replace(/\/+$/, "");
  if (!p || p === "." || p.startsWith("../")) return [];
  // a mentioned directory (a path alias `dir/*`, a script argument) is the whole directory, not its index file
  if (mention && !t.files.has(p) && (path.endsWith("/") || under(t, p).length)) return under(t, p);
  const stem = p.replace(/\.(m|c)?jsx?$/, "");
  const cands = [p, `${p}.ts`, `${p}.tsx`, `${p}.d.ts`, `${p}.js`, `${p}.mjs`, `${p}.json`, `${p}/index.ts`]
    .concat([`${p}/index.tsx`, `${p}/index.d.ts`, `${p}/index.js`])
    .concat(stem !== p ? [`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${stem}.d.ts`] : []);
  // `./x.js` in TypeScript names x.ts and its declarations: every candidate that exists counts
  const hit = cands.filter((c) => t.files.has(c));
  return hit.length ? hit : under(t, p);
}

function under(t: Tree, dir: string): string[] {
  const prefix = `${dir}/`;
  let lo = 0;
  let hi = t.sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((t.sorted[mid] ?? "") < prefix) lo = mid + 1;
    else hi = mid;
  }
  const out: string[] = [];
  for (let i = lo; i < t.sorted.length && (t.sorted[i] ?? "").startsWith(prefix); i++) out.push(t.sorted[i] as string);
  return out;
}

const TOO_BIG = "\0too-big";

function readText(t: Tree, file: string): string | null {
  if (TEXT_SKIP.test(file)) return null;
  const full = join(t.root, file);
  try {
    const st = lstatSync(full);
    if (st.isSymbolicLink()) return `"${readlinkSync(full)}"`;
    if (!st.isFile()) return null;
    if (st.size > MAX_BYTES) return TOO_BIG;
    const buf = readFileSync(full);
    if (buf.includes(0)) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

/** Scripts of a package.json a command runs, with their pre/post scripts and the scripts they run in turn. */
function scriptsRun(pkg: { scripts?: Record<string, string> }, command: string): string[] {
  const scripts = pkg.scripts ?? {};
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (text: string) => {
    for (const m of text.matchAll(RUN_SCRIPT)) {
      const name = m[1] as string;
      for (const n of [`pre${name}`, name, `post${name}`])
        if (scripts[n] !== undefined && !seen.has(n)) {
          seen.add(n);
          out.push(scripts[n] as string);
          visit(scripts[n] as string);
        }
    }
  };
  visit(command);
  return out;
}

function scan(file: string, text: string, base: string): Refs {
  const paths: string[] = [];
  const specs: string[] = [];
  const pkgs: string[] = [];
  let bare = false;
  // specifiers from the source as written (type-only imports included: typecheck steps read them)
  for (const m of text.matchAll(SPEC)) {
    const spec = (m[1] ?? m[2]) as string;
    if (spec.startsWith("@kit/")) pkgs.push(spec);
    else if (spec.startsWith(".")) specs.push(posix.join(base, spec));
    else if (!/^(node|bun):|^\//.test(spec)) bare = true;
  }
  // mentions: only those left in the code (comments dropped)
  const kitFile = file.startsWith(KIT);
  const code = file ? codeOf(file, text) : text;
  for (const m of code.matchAll(KIT_PATH)) paths.push(m[0]);
  for (const m of code.matchAll(KIT_PKG)) pkgs.push(m[0]);
  for (const m of code.matchAll(REL)) paths.push(posix.join(base, m[0]));
  const dirs = [...code.matchAll(SEGMENTS)].map((m) => (m[1] ? `${KIT}${m[1]}` : "kit/core"));
  const names = kitFile && JS.test(file) ? [...code.matchAll(BASENAME)].map((m) => m[1] as string) : [];
  // a computed import: in the Kit its module; in a product file the whole Kit when it may leave the directory
  const computed = JS.test(file)
    ? [...code.matchAll(DYNAMIC)].map((m) => code.slice((m.index ?? 0) + m[0].indexOf("("), (m.index ?? 0) + 120))
    : [];
  // (a product file that names the Kit nowhere in its strings imports product code, whatever it computes)
  const namesKit = /["'`][^"'`\n]*\bkit\b[^"'`\n]*["'`]|@kit\//.test(code);
  const escapes =
    !kitFile && namesKit && computed.some((c) => !/^\(\s*`\.\/[^`]*\$\{/.test(c) || /kit/.test(c.split(")")[0] ?? ""));
  // a tsconfig `extends` target is read as one file, not as a project over its directory
  // (string or array form; an extensionless target is the .json file)
  const solo = /\.json$/.test(file)
    ? [...text.matchAll(/"extends"\s*:\s*(\[[^\]]*\]|"[^"]+")/g)]
        .flatMap((m) => [...(m[1] as string).matchAll(/"([^"]+)"/g)].map((x) => x[1] as string))
        .flatMap((e) => {
          const p = posix.join(base, e);
          return p.endsWith(".json") ? [p] : [p, `${p}.json`];
        })
    : [];
  const stub = text.split("\n", 3).some((l) => l.startsWith(STUB_MARK));
  // the host tool that runs a pinned file: a command word in scripts, a spawned program name in JS/TS
  const release = JS.test(file)
    ? /["'`]kit-release["'`]|\bkit-release\s+(exec|run)\b/.test(code)
    : /\bkit-release\b/.test(code);
  return {
    paths: paths.filter((p) => !solo.includes(posix.normalize(p))),
    specs,
    solo,
    deps: [],
    names,
    pkgs,
    dirs,
    dynamic: kitFile && computed.length > 0,
    everything: escapes,
    manifest: MANIFEST_READ.test(code),
    // the forwarder itself only runs pinned code for a caller: a stub (marked) or a product file naming it
    // so does a path through the pin link (host/cli from-pin.ts: a module from the pin, native code by path or the
    // `file:` package a package.json names)
    pin: (release && file !== FORWARDER) || (!kitFile && code.includes(FORWARDER)) || PIN_PATH.test(code),
    stub,
    bare,
    impure:
      /\bprocess\.(cwd|env|chdir)\b|\bBun\.(env|file|spawn|\$)\b|\bimport\.meta\.env\b|child_process|node:fs|["']fs["']/.test(
        code,
      ),
    words: SCRIPT.test(file) || !file ? [...code.matchAll(WORD)].map((m) => m[1] as string) : [],
    root: KIT_ROOT.test(code),
  };
}

function refsOf(t: Tree, file: string): Refs {
  let sig = "";
  try {
    const st = lstatSync(join(t.root, file));
    sig = `${st.size}:${st.mtimeMs}`;
  } catch {}
  const known = t.refs.get(file);
  if (known && known.sig === sig) return known.r;
  const text = readText(t, file);
  let r: Refs;
  if (text === TOO_BIG) r = JS.test(file) || HASH_COMMENTS.test(file) ? { ...NONE, everything: true } : NONE;
  else if (text === null || LOCKFILES.has(posix.basename(file)) || PROSE.test(file))
    r = NONE; // a lockfile is keyed by content, its list is no read; prose names paths without reading them
  else if (CONFIG_FILES.has(file)) {
    // the gate's own config: what it imports counts, the commands it names belong to their own steps
    const imports = [...text.matchAll(SPEC)].map((m) => (m[1] ?? m[2]) as string);
    r = scan(file, imports.map((i) => `import "${i}";`).join("\n"), ".");
  } else if (file.endsWith("package.json") && !file.startsWith(KIT)) {
    // a product package: a declared @kit dependency reads that package's package.json (resolution); code is read
    // through imports. Its scripts count only when a step runs them.
    try {
      const pkg = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
      const deps: string[] = [];
      for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"])
        deps.push(...Object.keys(pkg[field] ?? {}).filter((d) => d.startsWith("@kit/")));
      // its import/export maps (`#shared/*` -> ./kit/core/x/src/*) are paths it resolves to
      const maps = JSON.stringify([pkg.imports ?? {}, pkg.exports ?? {}, pkg.main ?? "", pkg.module ?? ""]);
      const scanned = scan(file.replace(/\.json$/, ".map"), maps, posix.dirname(file));
      // a dependency installed through the pin link (`file:../../.kit/pin/packages/@kit/x`) is the pinned revision
      const values = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((f) =>
        Object.values(pkg[f] ?? {}),
      );
      r = { ...scanned, deps, pin: scanned.pin || values.some((v) => typeof v === "string" && PIN_PATH.test(v)) };
    } catch {
      r = scan(file, text, posix.dirname(file));
    }
  } else r = scan(file, text, posix.dirname(file));
  t.refs.set(file, { sig, r });
  return r;
}

function packageDir(t: Tree, spec: string): string {
  const [scope, name] = spec.split("/");
  return t.pkgDirs.get(`${scope}/${name}`) ?? `${KIT}${name}`;
}

/** Files an `@kit/<name>[/sub]` import loads: the `exports` (or main/module/types) targets, else the whole package. */
function packageFiles(t: Tree, spec: string): string[] {
  const rest = spec.split("/").slice(2);
  const dir = packageDir(t, spec);
  const all = under(t, dir);
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(join(t.root, dir, "package.json"), "utf8"));
  } catch {
    return all;
  }
  const sub = rest.length ? `./${rest.join("/")}` : ".";
  const exp = manifest.exports as unknown;
  let entry: unknown =
    typeof exp === "string" || Array.isArray(exp)
      ? sub === "."
        ? exp
        : undefined
      : exp && typeof exp === "object"
        ? Object.keys(exp).some((k) => k.startsWith("."))
          ? (exp as Record<string, unknown>)[sub]
          : sub === "."
            ? exp
            : undefined
        : undefined;
  if (entry === undefined && sub === "." && !exp)
    entry = [manifest.main, manifest.module, manifest.types].filter(Boolean);
  if (entry === undefined) return all; // a pattern export ("./*") or an unknown subpath: the whole package
  const leaves: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") leaves.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(entry);
  const out = leaves.flatMap((l) => resolvePath(t, posix.join(dir, l)));
  return out.length ? out : all;
}

function mentionsConfig(t: Tree, file: string): boolean {
  if (LOCKFILES.has(posix.basename(file)) || PROSE.test(file)) return false;
  const text = readText(t, file);
  return text !== null && text !== TOO_BIG && codeOf(file, text).includes("kit.config");
}

export interface ReachStep {
  run: string;
  cwd: string;
  inputs?: string[];
}

/** Kit files and modules a step reaches, and whether it runs pinned Kit code or reads the manifest. */
export function kitReach(root: string, step: ReachStep, files: string[]): KitReach {
  const t = tree(root, files);
  const cwd = posix.normalize(step.cwd || ".");
  const reached = new Set<string>();
  const queue: string[] = [];
  const modules = new Set<string>();
  const whole = new Set<string>();
  const solo = new Set<string>();
  let pin = false;
  let manifest = false;
  let bare = false;
  let impure = false;
  const via: Record<string, string> = {};
  let from = "(step)";
  const reachedFrom = new Map<string, string>();
  // product files are followed for the Kit references they hold (scripts that source other scripts); only Kit
  // files are keyed here, product files are keyed by the step's own inputs
  // files named one by one (a command, a script word, a path to the file): a stub reached so runs; a stub reached
  // only as part of a directory (a module, a project, an alias) is read, not run (stubs refuse to be imported)
  const named = new Set<string>();
  const add = (f: string, alone = false, name = false) => {
    if (name) named.add(f);
    if (reached.has(f)) return;
    reached.add(f);
    // the pin link or a path under it: the pinned revision (git lists the link only, never what it reaches)
    if ((f === PIN_LINK || f.startsWith(`${PIN_LINK}/`)) && !pin) {
      pin = true;
      via.pin = `${f} <- ${from}`;
    }
    if (alone) solo.add(f);
    reachedFrom.set(f, from);
    queue.push(f);
    const m = moduleOf(t, f);
    if (m && !modules.has(m)) {
      modules.add(m);
      via[m.slice(KIT.length)] = `${f} <- ${from}`;
    }
  };
  const addAll = (dir: string) => {
    for (const g of under(t, dir)) add(g);
  };
  const addRefs = (r: Refs) => {
    // another product file is followed only from code or a script (a script that sources another); a product
    // config file (tsconfig references, workspace lists) names files it does not run
    const follow = from === "(step)" || from.startsWith(KIT) || JS.test(from) || SCRIPT.test(from);
    for (const p of r.paths) {
      const hit = resolvePath(t, p, true);
      for (const f of hit)
        if (follow || f.startsWith(KIT)) add(f, false, hit.length === 1 && !under(t, posix.normalize(p)).length);
    }
    for (const p of r.specs) {
      const hit = resolvePath(t, p);
      for (const f of hit) add(f);
      const m = hit.length ? null : moduleOf(t, posix.normalize(p));
      if (m) addAll(m); // a Kit import that names no file: its whole module
    }
    for (const p of r.solo) if (t.files.has(p)) add(p, !reached.has(p));
    // a package the tree has no copy of, in a product taking modules from the pin: it comes from the pinned revision
    const fromRevision = (name: string) => {
      if (t.fromPin && !t.pkgDirs.has(name.split("/").slice(0, 2).join("/")) && !pin) {
        pin = true;
        via.pin = `${name} <- ${from}`;
      }
    };
    for (const d of r.deps) {
      fromRevision(d);
      const pj = `${packageDir(t, d)}/package.json`;
      if (t.files.has(pj)) add(pj, !reached.has(pj));
    }
    for (const name of r.pkgs) {
      fromRevision(name);
      for (const f of packageFiles(t, name)) add(f);
      const pj = `${packageDir(t, name)}/package.json`;
      if (t.files.has(pj)) add(pj, !reached.has(pj));
    }
    for (const d of r.dirs) addAll(d);
    for (const w of r.words)
      for (const base of new Set([posix.dirname(from.startsWith("(") ? `${cwd}/x` : from), cwd, "."])) {
        const f = posix.join(base, w);
        if (t.files.has(f) && (follow || f.startsWith(KIT))) add(f, false, true);
      }
    if (r.root) addAll("kit/core");
    if (r.manifest) manifest = true;
    if (r.bare) bare = true;
    if (r.impure) impure = true;
    if (r.everything) {
      addAll("kit/core");
      if (!pin) via.pin = `everything <- ${from}`;
      pin = true;
    }
    if (r.pin && !pin) {
      pin = true;
      via.pin = `${from}`;
    }
  };
  // seeds: the command (paths relative to the step's directory), the package scripts it runs, the input files
  const commandFiles = (text: string, dir: string) => {
    const r = scan("", text, dir);
    addRefs(r);
    // a Kit file the command runs that this tree does not hold runs from the pin (a thin copy's contract test)
    if (r.paths.some((p) => p.startsWith(KIT) && !resolvePath(t, p).length) && !pin) {
      pin = true;
      via.pin = `missing ${text.slice(0, 60)}`;
    }
    for (const tok of text.split(/[\s"'`;&|()=]+/)) {
      const p = posix.join(dir, tok);
      if (tok && t.files.has(p)) add(p, false, true);
    }
  };
  // a step that runs inside the pinned revision, or names the link (or a path under it) as an input
  if (
    (cwd === PIN_LINK ||
      cwd.startsWith(`${PIN_LINK}/`) ||
      (step.inputs ?? []).some((g) => g === PIN_LINK || g.startsWith(`${PIN_LINK}/`))) &&
    !pin
  ) {
    pin = true;
    via.pin = "(step: .kit/pin)";
  }
  commandFiles(step.run, cwd);
  const dirs = new Set([cwd, ...[...step.run.matchAll(CWD_ARG)].map((m) => posix.join(cwd, m[1] as string))]);
  // package scripts a command or a reached script runs (`bun run build` -> `sh build.sh` -> `bun run generate`)
  const seenScripts = new Set<string>();
  const packageScripts = (text: string, where: Iterable<string>) => {
    for (const dir of where) {
      const pkgFile = posix.join(dir, "package.json");
      if (!t.files.has(pkgFile)) continue;
      try {
        const pkg = JSON.parse(readFileSync(join(root, pkgFile), "utf8"));
        for (const s of scriptsRun(pkg, text))
          if (!seenScripts.has(`${dir}\0${s}`)) {
            seenScripts.add(`${dir}\0${s}`);
            commandFiles(s, dir);
            // a script that runs another package's scripts (`bun run --cwd apps/web build`)
            const sub = [...s.matchAll(CWD_ARG)].map((m) => posix.join(dir, m[1] as string));
            if (sub.length) packageScripts(s, sub);
          }
      } catch {}
    }
  };
  packageScripts(step.run, dirs);
  // kit.config.ts as an input re-keys the step (it holds the step) but is no read; its imports count only when a
  // file the step reads names it
  let config = /kit\.config/.test(step.run);
  for (const f of t.sorted)
    if (!CONFIG_FILES.has(f) && matchesAny(f, step.inputs ?? [])) {
      from = f;
      add(f);
    }
  for (;;) {
    while (queue.length) {
      const f = queue.pop() as string;
      from = f;
      const r = refsOf(t, f);
      if (r.bare) bare = true;
      if (r.impure) impure = true;
      if (r.manifest) manifest = true;
      if ((r.pin || (r.stub && named.has(f))) && !pin) {
        pin = true;
        via.pin = `${f} <- ${reachedFrom.get(f) ?? "?"}`;
      }
      // a package.json read alone (a declared dependency) is resolution data, not a list of files the step reads;
      // a tsconfig read alone (`extends`) still brings its own paths and aliases
      addRefs(solo.has(f) && f.endsWith("package.json") ? NONE : r);
      if (!config && !f.startsWith(KIT) && mentionsConfig(t, f)) config = true;
      const text = SCRIPT.test(f) ? readText(t, f) : null;
      if (text && text !== TOO_BIG && text.match(RUN_SCRIPT)) {
        const code = codeOf(f, text);
        const sub = [...code.matchAll(CWD_ARG)].flatMap((m) =>
          [cwd, posix.dirname(f), "."].map((b) => posix.join(b, m[1] as string)),
        );
        packageScripts(code, [cwd, posix.dirname(f), ".", ...sub]);
        from = f;
      }
      const m = moduleOf(t, f);
      if (m) {
        if (PROJECT.test(f) && !solo.has(f)) addAll(posix.dirname(f));
        for (const name of r.names) for (const g of under(t, m)) if (posix.basename(g) === name) add(g);
        if (r.dynamic && !whole.has(m)) {
          whole.add(m);
          addAll(m);
        }
      }
    }
    const cfg = [...CONFIG_FILES].find((f) => t.files.has(f) && !reached.has(f));
    if (!config || !cfg) break;
    from = cfg;
    add(cfg);
  }
  return {
    modules: [...modules].sort(),
    files: [...reached].filter((f) => f.startsWith(KIT)).sort(),
    pin,
    manifest,
    via,
    bare,
    impure,
  };
}

/** Kit files (and the manifest for pinned code or a manifest read) that key a step, besides its own inputs. */
export function kitKeyFiles(root: string, step: ReachStep, files: string[]): string[] {
  const t = tree(root, files);
  const reach = kitReach(root, step, files);
  const dirs = new Set(reach.modules);
  const hit = new Set(reach.files);
  // code files count when reached; any other file (data, native sources, configs) when it sits in or below the
  // directory of a reached file
  const hitDirs = new Set([...hit].map((f) => posix.dirname(f)));
  const inHitDir = (f: string) => {
    for (let d = posix.dirname(f); d.length >= KIT.length; d = posix.dirname(d)) if (hitDirs.has(d)) return true;
    return false;
  };
  const out = t.sorted.filter((f) => {
    if (!f.startsWith(KIT) || matchesAny(f, KEY_EXCLUDE)) return false;
    if (hit.has(f)) return true;
    const m = moduleOf(t, f);
    return m !== null && dirs.has(m) && !JS.test(f) && inHitDir(f);
  });
  if ((reach.pin || reach.manifest) && t.files.has(MANIFEST)) out.push(MANIFEST);
  return out;
}

/** Module directory (`kit/core/<id>`, nested modules on their own) a Kit path belongs to, present or not. */
export function kitModuleOf(root: string, files: string[], path: string): string | null {
  return moduleOf(tree(root, files), path);
}

/** True when a file of the tree is inside the vendored Kit or is the manifest (the part reach decides about). */
export function isKitFile(f: string): boolean {
  return f.startsWith(KIT) || f === MANIFEST;
}

const PURE_RUN = /^bun test(?: --[\w-]+(?:[= ]\d+)?)* (?:\.\/)?kit\/core\/[\w./-]+$/;

/**
 * Key parts under which a pure Kit module test may be shared between products (KIT_GATE_SHARED_PASSES), or null.
 * Pure: run from the repo root as `bun test <one Kit file>`, every input inside `kit/core`, no pinned code, no
 * manifest read, nothing imported from outside the tree (no product lockfile decides what runs), no read of the
 * working directory or the environment, no outputs, no root `bunfig.toml` (a preload would run product code). The
 * key holds the command, the bun version and platform and the content of every Kit file it reaches: a product whose
 * module files differ by one byte gets another key.
 */
export function sharedKeyParts(
  root: string,
  step: ReachStep & { outputs?: string[] },
  files: string[],
): string[] | null {
  if ((step.cwd || ".") !== "." || step.outputs?.length || !PURE_RUN.test(step.run.trim())) return null;
  if (!step.inputs?.length || !step.inputs.every((p) => p.replace(/^!/, "").startsWith(KIT))) return null;
  if (tree(root, files).files.has("bunfig.toml")) return null;
  const reach = kitReach(root, step, files);
  if (reach.pin || reach.manifest || reach.bare || reach.impure || !reach.modules.length) return null;
  return kitKeyFiles(root, step, files);
}
