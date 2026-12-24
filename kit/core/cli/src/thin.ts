import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { hashFile } from "./fsx.ts";
import { type Kit, moduleFiles } from "./kitsource.ts";
import { isLinked, packsDir } from "./lanes.ts";

/** The stock `prepare` of products made before the launcher; with thin vendoring it names a file the repo lacks. */
export const OLD_PREPARE = "bun kit/core/cli/scripts/hooks-install.ts";
export const THIN_PREPARE = "bun kit/core/config/bin/kit.ts --optional kit/core/cli/scripts/hooks-install.ts";
/** package.json scripts the Kit manages (managed.json): the update rewrites them itself, unless the product skips one. */
const MANAGED = ["kit", "autopilot", "gate:fast", "gate:full", "gate:deploy", "gate:extended"];
/** A direct run of an entry stub (`bun kit/core/cli/src/main.ts`, quoted or not): the stub is there and runs it. */
const RUN_ENTRY =
  /(^|[\s;&|(`"'])(?<!(?:^|\s)-[A-Za-z0-9-]*[=\s]|(?:^|\s)-[A-Za-z0-9-]*\s+)((?:(?:"(?:[A-Za-z0-9_.\/-]*\/)?bun"|(?:[A-Za-z0-9_.\/-]*\/)?bun|"\$\{?BUN\}?"|\$\{?BUN\}?)(?:\s+run)?|bash|sh|exec)\s+)\\?(["'`]?)(?:\.\/|(?:\.\.\/)+|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?\/|\$\([^()"'`]*\)\/)?(kit\/core\/(?:autopilot|cli)\/[A-Za-z0-9_./@-]+)\\?\3(?=$|[\s;&|)`"':\\])/g;
/**
 * A git pathspec or tool ignore glob excluding a removed directory (`':(exclude)kit/core/cli'`, `:!kit/core/cli`,
 * `"!kit/core"` in biome.json): names nothing to read.
 */
const EXCLUDE_SPEC =
  /:(?:\((?:[a-z]+,)*exclude(?:,[a-z]+)*\)|[!^])kit\/core\/(?:autopilot|cli|docs|skills)(?=["'\s]|$)|(["'])!(?:\.\/)?kit\/(?:core(?:\/(?:autopilot|cli|docs|skills))?|packs(?:\/channels)?)(?:\/\*\*)?\/?\1/g;
/** The one file operand of a launcher call: run from the pinned revision. */
const LAUNCH =
  /(^|[\s;&|(`"'])(?<!(?:^|\s)-[A-Za-z0-9-]*[=\s]|(?:^|\s)-[A-Za-z0-9-]*\s+)bun\s+(?:\.\/)?kit\/core\/config\/bin\/kit\.ts\s+(?:--optional\s+)?(["'`]?)(?:\.\/)?kit\/core\/(?:autopilot|cli)\/[A-Za-z0-9_./@-]+\2(?=$|[\s;&|)`"'])/g;
/** A launcher call as an argv array (`["bun", "kit/core/config/bin/kit.ts", "kit/core/cli/..."]`): its file operand. */
const LAUNCH_ARGV =
  /(["'`])bun\1\s*,\s*(["'`])(?:\.\/)?kit\/core\/config\/bin\/kit\.ts\2\s*,\s*(?:(["'`])--optional\3\s*,\s*)?(["'`])(?:\.\/)?kit\/core\/(?:autopilot|cli)\/[A-Za-z0-9_./@-]+\4/g;
/** Anything thin vendoring removes: runner, CLI, Kit docs and skills (directories and computed names included). */
const GONE_REF = /(?:kit\/core\/(?:autopilot|cli|docs|skills)|\.agents\/skills)(?![A-Za-z0-9_-])[^\s"'`;|&()<>,]*/g;
/**
 * A computed path into kit/core (`"kit/core/" + name`, `` `kit/core/${m}` ``, join pieces) or a shell `cd` into kit/ or
 * kit/core (later relative paths are not resolved): may reach any removed file.
 */
const COMPUTED =
  /kit\/core\/?(?=["'`]\s*[+,)]|\$\{|\$[A-Za-z_(])|(?:^|["'`/])kit["'`]\s*,\s*["'`]core\b|\b(?:cd|pushd)\s+["']?(?:\.\/)?kit(?:\/core)?\/?["']?(?=$|[\s;&|)])|kit\/packs(?:\/(?:channels\/?)?)?(?=["'`]\s*[+,)]|\$\{|\$[A-Za-z_(])|(?:^|["'`/])kit["'`]\s*,\s*["'`]packs\b|\b(?:cd|pushd)\s+["']?(?:\.\/)?kit\/packs(?:\/channels)?\/?["']?(?=$|[\s;&|)])/g;
/**
 * `<file> (names <path>)` for each reference in this text to a file thin vendoring removes, except direct runs of an
 * entry stub (also as a `Bash(...:*)` permission or under `$KIT_REPO_DIR/`), the operand of a launcher call and git
 * pathspecs excluding a removed directory. Product skills under .agents/skills stay (`kitSkills`: the Kit's
 * own skill names; null = every skill reference counts). A false hit only refuses: the product moves it first.
 */
export function goneRefs(
  f: string,
  text: string,
  entries: ReadonlySet<string>,
  kitSkills: ReadonlySet<string> | null = null,
): string[] {
  const own = text
    .replace(LAUNCH_ARGV, "")
    .replace(LAUNCH, "$1")
    .replace(EXCLUDE_SPEC, "")
    .replace(RUN_ENTRY, (m, pre: string, _run, _q, p: string) => (entries.has(p) ? pre : m));
  const bad = [...(own.match(GONE_REF) ?? []), ...(own.match(COMPUTED) ?? [])].filter((r) => {
    const skill = /^\.agents\/skills\/([^/]+)/.exec(r);
    // a product skill only when its name is static (no `$`, glob or brace that could select a Kit skill)
    return !(skill && kitSkills && !/[$*?[{]/.test(skill[1] as string) && !kitSkills.has(skill[1] as string));
  });
  return [...new Set(bad)].map((p) => `${f} (names ${p})`);
}
/** An import specifier naming a runner/CLI file from product code (`./kit/core/cli/...`). */
const SPEC = /(^|\/)kit\/core\/(autopilot|cli)\//;
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const transpilers = new Map<string, Bun.Transpiler>();
/** Bun's scanner for the file's own loader (tsx syntax rejects valid .ts generics); a leading shebang is blanked. */
/** A TypeScript declaration file (`.d.ts`, `.d.mts`, `.d.cts`): ambient declarations Bun's parser refuses; types only. */
const DECLARATION = /\.d\.[mc]?ts$/;
/** Comments dropped outside strings and template literals. */
function stripComments(text: string): string {
  return text.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (m, str) => (str ? m : ""),
  );
}
function scan(f: string, text: string): { path: string }[] {
  // nothing in a declaration file runs: its specifiers come from the from/import( pass in importsOf
  if (DECLARATION.test(f)) return [];
  const ext = /\.(tsx|jsx|mjs|cjs|js)$/.exec(f)?.[1];
  const loader = ext === "tsx" ? "tsx" : ext === "jsx" ? "jsx" : ext ? "js" : "ts";
  const t = transpilers.get(loader) ?? new Bun.Transpiler({ loader });
  transpilers.set(loader, t);
  return t.scanImports(text.replace(/^#![^\n]*/, ""));
}
/**
 * `<file> (import <path>)` for each import, re-export, `require` or dynamic import of a runner/CLI file in this source
 * (Bun's own scanner: comments, strings and regex literals are told apart). A source it cannot scan is reported too.
 */
export function importsOf(f: string, text: string): string[] {
  let found: { path: string }[];
  try {
    found = scan(f, text);
  } catch {
    return [`${f} (cannot scan its imports)`];
  }
  // type-only imports and re-exports (`import type`, `export type ... from`, `import("...")` types) are not in the
  // runtime scan: every quoted module specifier after from/import( counts too (a comment hit only refuses, never passes)
  // (comments dropped first, outside strings; runtime imports come from Bun's scan above either way)
  const code = text.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (m, str) => (str ? m : ""),
  );
  const typed = [...code.matchAll(/(?:\bfrom|\bimport\s*\(|\brequire\s*\()\s*["'`]([^"'`\n]+)["'`]/g)].map((m) => ({
    path: m[1] as string,
  }));
  const specs = [...new Set([...found, ...typed].map((m) => m.path))];
  // a relative specifier resolved against the importing file: any destination in a linked module counts
  const into = (p: string) =>
    SPEC.test(p) ||
    (p.startsWith(".") && /^kit\/core\/(autopilot|cli)(\/|$)/.test(posix.normalize(posix.join(posix.dirname(f), p))));
  return specs.filter(into).map((p) => `${f} (import ${p})`);
}

/**
 * Product tsconfig files (any `*tsconfig*.json` git knows) whose `paths` name kit/core: an alias can reach the runner
 * or CLI under any name, so thin vendoring is refused until it goes (raw text: JSONC, comments and order never matter).
 */
/** A package.json whose `imports` map has a target path into kit/ (`"#k/*": "./kit/core/*"`). Unreadable = yes. */
export function packageImportsIntoKit(text: string): boolean {
  let imports: unknown;
  try {
    imports = (JSON.parse(text) as { imports?: unknown }).imports;
  } catch {
    return true;
  }
  return imports !== undefined && /"(?:\.\/)?kit\//.test(JSON.stringify(imports));
}

export function kitAliases(root: string): string[] {
  const r = spawnSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      // every JSON file: a tsconfig may extend any local base that declares the alias
      "*.json",
    ],
    {
      cwd: root,
      encoding: "utf8",
    },
  );
  if (r.status !== 0)
    throw new Error(`cannot list the tsconfig files of ${root} (git ls-files): thin vendoring refused`);
  return (
    r.stdout
      .split("\0")
      // .kit/ is the Kit's own state (manifest hashes, platform paths), never a product alias
      .filter(
        (f) =>
          f &&
          !f.startsWith("kit/") &&
          !f.startsWith(".kit/") &&
          !f.includes("node_modules/") &&
          existsSync(join(root, f)) &&
          // a JSON file too large to scan is a dataset (refused elsewhere when it is a package.json)
          statSync(join(root, f)).size <= 8_000_000,
      )
      .filter((f) => {
        // a path alias (`paths`, baseUrl into kit/) or a package `imports` map that could reach the vendored Kit
        const text = readFileSync(join(root, f), "utf8");
        // (only a target path counts: a package name such as "@dnd-kit/core" is no alias)
        return /package\.json$/.test(f)
          ? packageImportsIntoKit(text)
          : /"baseUrl"\s*:\s*"[^"]*kit/.test(text) ||
              // `extends` of the Kit base config is fine; any other path target reaching kit/ is not (`./kit/*` covers
              // kit/core through its wildcard)
              // a list under "paths" is some other config: tsconfig `paths` is always a map
              (/"paths"\s*:(?!\s*\[)/.test(text) &&
                /["'/.]kit(\/|\*|["'])/.test(text.replace(/"extends"\s*:\s*("[^"]*"|\[[^\]]*\])/g, "")));
      })
  );
}

/**
 * A product source's references to removed files: its code with comments removed by Bun's own transpiler (strings,
 * template literals, private fields, code after a block comment all kept), plus every import/require/from specifier
 * into a linked module in the raw text (type-only imports included; an entry stub exports nothing). A source Bun
 * cannot transpile is reported.
 */
export function namesLinked(
  f: string,
  raw: string,
  entries: ReadonlySet<string>,
  kitSkills: ReadonlySet<string> | null = null,
): string[] {
  const ext = /\.(tsx|jsx|mjs|cjs|js)$/.exec(f)?.[1];
  const loader = ext === "tsx" ? "tsx" : ext === "jsx" ? "jsx" : ext ? "js" : "ts";
  let code: string;
  try {
    code = DECLARATION.test(f)
      ? stripComments(raw)
      : new Bun.Transpiler({ loader, trimUnusedImports: false }).transformSync(raw.replace(/^#![^\n]*/, ""));
  } catch {
    return [`${f} (cannot scan it)`];
  }
  const imported = [
    ...raw.matchAll(
      /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`]([^"'`\n]*kit\/core\/(?:autopilot|cli)(?:\/[^"'`\n]*)?)["'`]/g,
    ),
  ].map((m) => `${f} (import ${m[1]})`);
  return [...goneRefs(f, code, entries, kitSkills), ...imported];
}

/** Imports of runner/CLI files in the code of module `id` (a module that cannot be installed with thin vendoring). */
export function moduleRunnerImports(kit: Kit, id: string): string[] {
  return moduleFiles(kit, id).flatMap((f) =>
    SOURCE.test(f.rel) && !/\.test\.|\/test\//.test(f.rel) ? importsOf(f.rel, readFileSync(f.abs, "utf8")) : [],
  );
}

/** Every TS/JS source git knows (tracked, or untracked and not ignored) (the product's and its vendored Kit modules'). No git = refused (fail closed). */
function sources(root: string): string[] {
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`cannot list the sources of ${root} (git ls-files): thin vendoring refused`);
  return r.stdout
    .split("\0")
    .filter((f) => f && SOURCE.test(f) && !f.includes("node_modules/") && existsSync(join(root, f)));
}

/** Files where a line starting with `#` is a comment (shell, YAML, TOML, env, Make, Docker...). */
const HASH_COMMENTS =
  /(\.(sh|bash|zsh|ya?ml|toml|env|conf|ini|cfg|service|timer)|(^|\/)(Makefile|justfile|Dockerfile|\.[a-z]+rc)|(^|\/)[^./]+)$/;
/** JSON with comments (wrangler.jsonc, tsconfig.json...): comments are documentation. */
const JSONC = /\.jsonc$|(^|\/)(tsconfig|jsconfig)[^/]*\.json$/;
/** JSONC text with its comments blanked (strings kept, newlines kept so line numbers stay). */
export function stripJsonComments(text: string): string {
  return text.replace(/("(?:\\.|[^"\\\n])*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, str) =>
    str ? m : m.replace(/[^\n]/g, ""),
  );
}
/** Data formats a large file may be skipped in (it runs nothing); any other large text is refused. */
const DATA_FILE = /\.(json|jsonl|ndjson|geojson|csv|tsv|txt|xml|svg|map)$/;
/** package.json fields that resolve modules: any target into kit/ there is refused (wildcards reach linked modules). */
const RESOLVE_FIELDS = ["exports", "main", "module", "browser", "bin", "types", "typings", "imports"];
const isLink = (p: string) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
/** Product files outside kit/ that git knows (tracked or untracked, not ignored), except the root package.json. */
function productFiles(root: string): string[] {
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`cannot list the files of ${root} (git ls-files): thin vendoring refused`);
  return r.stdout.split("\0").filter(
    (f) =>
      f &&
      f !== "package.json" &&
      !f.startsWith("kit/") &&
      !f.startsWith(".kit/") &&
      !f.includes("node_modules/") &&
      // change notes (`notes/<id>.json`) are prose like markdown
      // content exclusions apply to regular files; a symlink is always judged by its target
      (isLink(join(root, f)) ||
        !/(^|\/)notes\/[^/]+\.json$|\.(md|mdx|lock|lockb)$|(^|\/)(bun\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(
          f,
        )) &&
      // present (a symlink counts even when its target is not)
      // a submodule (gitlink) is a directory: its own repo, not a product file
      (isLink(join(root, f)) || (existsSync(join(root, f)) && !statSync(join(root, f)).isDirectory())),
  );
}

/**
 * Where the product itself runs a host-lane Kit file directly (`bun kit/core/cli/...`): with thin vendoring there is
 * no such file. Each must go through `bun kit/core/config/bin/kit.ts kit/core/...` first. The stock old `prepare` is
 * not listed (thinPrepare migrates it).
 */
export function thinBlockers(
  root: string,
  entries: ReadonlySet<string> = new Set(),
  kitSkills: ReadonlySet<string> | null = null,
): string[] {
  const found: string[] = [];
  const skipped = new Set(
    (() => {
      try {
        return (JSON.parse(readFileSync(join(root, ".kit", "managed.json"), "utf8")) as { skip?: string[] }).skip ?? [];
      } catch {
        return [];
      }
    })(),
  );
  const managed = new Set(MANAGED.filter((k) => !skipped.has(`package.json:scripts.${k}`)));
  const files = productFiles(root);
  // every package.json: scripts name nothing removed (the root's Kit-managed scripts and stock prepare are rewritten
  // by the update itself); module resolution fields point nowhere into kit/
  for (const f of ["package.json", ...files.filter((p) => /(^|\/)package\.json$/.test(p))]) {
    if (!existsSync(join(root, f))) continue;
    if (statSync(join(root, f)).size > 8_000_000) {
      found.push(`${f} (too big to scan)`);
      continue;
    }
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(readFileSync(join(root, f), "utf8")) as Record<string, unknown>;
    } catch {
      found.push(`${f} (cannot read it)`);
      continue;
    }
    for (const [name, cmd] of Object.entries((pkg.scripts ?? {}) as Record<string, string>)) {
      if (f === "package.json" && (managed.has(name) || (name === "prepare" && cmd === OLD_PREPARE))) continue;
      if (goneRefs(f, String(cmd), entries, kitSkills).length) found.push(`${f} scripts.${name}`);
    }
    // every other value (config, files, workspaces aside): no removed path
    for (const [field, value] of Object.entries(pkg)) {
      if (field === "scripts" || field === "workspaces" || RESOLVE_FIELDS.includes(field)) continue;
      if (goneRefs(f, JSON.stringify(value), entries, kitSkills).length) found.push(`${f} (package ${field})`);
    }
    for (const field of RESOLVE_FIELDS) {
      const hit = JSON.stringify(pkg[field] ?? null).match(/(?:^|[^A-Za-z0-9_-])(kit\/[A-Za-z0-9_./@*-]*)/);
      if (hit) found.push(`${f} (package ${field} names ${hit[1]})`);
    }
  }
  // every other product file git knows (CI, shell, Make, YAML, config...): markdown, lockfiles and binaries aside
  for (const f of files) {
    if (/(^|\/)package\.json$/.test(f)) continue;
    // a symlink is judged by where it points (removed or stubbed Kit file = refused), never followed
    const st = lstatSync(join(root, f));
    if (st.isSymbolicLink()) {
      const to = posix.normalize(posix.join(posix.dirname(f), readlinkSync(join(root, f))));
      if (goneRefs(f, to, new Set(), kitSkills).length || /^kit\/core\/?$|^kit\/?$/.test(to))
        found.push(`${f} (symlink to ${to})`);
      continue;
    }
    const buf = readFileSync(join(root, f));
    if (buf.includes(0)) continue;
    // text too big to scan: refused (scanning it would be slow, skipping it unsafe)
    // a large data file (JSON, CSV, text...) runs nothing: skipped; any other text that large is refused
    if (buf.length > 8_000_000) {
      if (!DATA_FILE.test(f)) found.push(`${f} (too big to scan)`);
      continue;
    }
    const text = buf.toString("utf8");
    // TS triple-slash path references (`/// <reference path="..." />`), relative to the file
    for (const m of text.matchAll(/^\s*\/\/\/\s*<reference\s+path\s*=\s*["']([^"']+)["']/gm))
      if (goneRefs(f, posix.normalize(posix.join(posix.dirname(f), m[1] as string)), new Set(), kitSkills).length)
        found.push(`${f} (reference ${m[1]})`);
    if (SOURCE.test(f)) {
      found.push(...importsOf(f, text), ...namesLinked(f, text, entries, kitSkills));
      continue;
    }
    const hash = HASH_COMMENTS.test(f);
    (JSONC.test(f) ? stripJsonComments(text) : text).split("\n").forEach((line, i) => {
      if (!(hash && /^\s*#/.test(line)) && goneRefs(f, line, entries, kitSkills).length) found.push(`${f}:${i + 1}`);
    });
  }
  // path aliases that could reach the vendored Kit
  found.push(...kitAliases(root).map((f) => `${f} (a path alias into kit/)`));
  // vendored Kit modules that stay: none may import the runner or CLI (a service or SDK importing them cannot go thin)
  const linkedDir = /^kit\/core\/(autopilot|cli)\//;
  for (const f of sources(root)) {
    if (!f.startsWith("kit/") || linkedDir.test(f)) continue;
    found.push(...importsOf(f, readFileSync(join(root, f), "utf8")));
  }
  return [...new Set(found)];
}

/** The stock old `prepare` becomes the launcher's optional hook install; a custom one is left alone. */
export function thinPrepare(root: string, write: boolean): boolean {
  const file = join(root, "package.json");
  if (!existsSync(file)) return false;
  const text = readFileSync(file, "utf8");
  const pkg = JSON.parse(text) as { scripts?: Record<string, string> };
  if (!pkg.scripts || pkg.scripts.prepare !== OLD_PREPARE) return false;
  if (write) {
    pkg.scripts.prepare = THIN_PREPARE;
    // the file's own indent (tabs or N spaces) is kept; key order is kept by JSON.parse/stringify
    const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? "  ";
    writeFileSync(file, `${JSON.stringify(pkg, null, indent)}\n`);
  }
  return true;
}

/**
 * A Kit entry point (a file something runs by its path, not one only imported): scripts, bins, `main.ts`, shell
 * scripts, agent drivers, files with `import.meta.main`. Thin vendoring keeps a stub at each one.
 */
export function isEntry(rel: string, text: string): boolean {
  const r = rel.replace(/^kit\/core\/[a-z0-9-]+\//, "");
  if (!/\.(ts|sh)$/.test(r) || /\.test\.ts$|(^|\/)test\//.test(r)) return false;
  return (
    /^(scripts|bin|schedulers)\//.test(r) ||
    /(^|\/)main\.ts$/.test(r) ||
    r.endsWith(".sh") ||
    /^agent-hosts\/[^/]+\/driver\.ts$/.test(r) ||
    text.includes("import.meta.main")
  );
}

/** The stub kept at an entry point: runs that file of the product's pinned revision (kit/core/config/bin/kit.ts). */
export function stubText(rel: string): string {
  const launcher = posix.relative(posix.dirname(rel), "kit/core/config/bin/kit.ts");
  const what = `Kit thin vendoring (kit.vendor "sdk"): runs this file of the product's pinned Kit revision.`;
  if (rel.endsWith(".sh"))
    return `#!/bin/sh\n# ${what}\nexec bun "$(dirname "$0")/${launcher}" --pin-only ${rel} "$@"\n`;
  return `#!/usr/bin/env bun\n// ${what}\nimport { forward } from "${launcher}";\n\nforward("${rel}", process.argv.slice(2), false, true);\n`;
}

/**
 * The stub kept at a command the thin copy leaves out (RUN_CLI): a rollout command runs the pinned revision's file, a
 * channel adapter runs `kit channel <id>` of the pinned CLI. Any way a product reaches the path still runs it.
 */
export function commandStubText(rel: string): string {
  const ch = /^kit\/packs\/channels\/([a-z0-9][a-z0-9-]*)\/adapter\.ts$/.exec(rel)?.[1];
  const launcher = posix.relative(posix.dirname(rel), "kit/core/config/bin/kit.ts");
  const what = ch
    ? `runs \`kit channel ${ch}\` of the product's pinned Kit revision`
    : "runs this command of the product's pinned Kit revision";
  const call = ch
    ? `forward("kit/core/cli/src/main.ts", ["channel", "${ch}", ...process.argv.slice(2)], false, true);`
    : `forward("${rel}", process.argv.slice(2), false, true);`;
  // imported instead of run: fail loudly (a product that imports it names its path, which keeps the real file)
  return `#!/usr/bin/env bun\n// Kit thin vendoring (kit.vendor "sdk"): ${what}.\nimport { forward } from "${launcher}";\n\nif (!import.meta.main) throw new Error("${rel} is a Kit thin-vendoring command stub: run it, or name its path so the copy keeps it");\n${call}\n`;
}
const commandStubs = new Map<string, string>();
/** `out` plus a stub for every command of `all` it leaves out. */
function withCommandStubs(
  all: { rel: string; abs: string }[],
  out: { rel: string; abs: string }[],
): { rel: string; abs: string }[] {
  const have = new Set(out.map((f) => f.rel));
  const stubs = all
    .filter((f) => RUN_CLI.test(f.rel) && !have.has(f.rel))
    .map((f) => {
      let abs = commandStubs.get(f.rel);
      if (!abs) {
        abs = join(mkdtempSync(join(tmpdir(), "kit-cmd-stub-")), posix.basename(f.rel));
        writeFileSync(abs, commandStubText(f.rel));
        chmodSync(abs, statSync(f.abs).mode & 0o777);
        commandStubs.set(f.rel, abs);
      }
      return { rel: f.rel, abs };
    });
  return [...out, ...stubs];
}

const stubCache = new Map<string, { rel: string; abs: string }[]>();
/**
 * What a linked module (lanes.ts LINKED_MODULES) installs with thin vendoring: a stub at each entry point, nothing
 * else (the pinned revision provides the code). Stub files are written to a temp dir; `abs` is copied like any file.
 */
export function linkedFiles(kit: Kit, id: string): { rel: string; abs: string }[] {
  const key = `${kit.root}\0${id}`;
  const hit = stubCache.get(key);
  if (hit) return hit;
  const dir = mkdtempSync(join(tmpdir(), "kit-stubs-"));
  const out: { rel: string; abs: string }[] = [];
  for (const f of moduleFiles(kit, id)) {
    if (!f.rel.startsWith("kit/core/") || !isEntry(f.rel, readFileSync(f.abs, "utf8"))) continue;
    const abs = join(dir, f.rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, stubText(f.rel));
    chmodSync(abs, statSync(f.abs).mode & 0o777);
    out.push({ rel: f.rel, abs });
  }
  stubCache.set(key, out);
  return out;
}

/**
 * What a retained module's thin copy leaves out: the Kit's own tests (a pack gate step runs only `contract.test.ts`),
 * fixtures, Markdown docs (`$KIT_HOME` has them at the pinned revision) and SDK vendoring records. A left-out file that
 * a kept file imports stays.
 */
const TRIMMED = /\.test\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$|\.fixture\.(ts|tsx|js|json)$|\.md$|(^|\/)UPSTREAM\.json$/;
export const trimmedPath = (rel: string): boolean =>
  TRIMMED.test(rel) &&
  // license texts travel with the code they cover
  !/(^|\/)[^/]*(LICENSE|LICENCE|NOTICE|COPYING|THIRD[_-]PARTY)[^/]*$/i.test(rel);

/**
 * A module's contract test (`kit/core/<module>/contract.test.ts`): under thin vendoring the gate runs the pinned
 * revision's copy (`bun test <path>` steps, gates run.ts `pinnedContract`), so the product keeps none.
 */
export const CONTRACT_TEST = /^kit\/core\/[a-z0-9][a-z0-9/-]*\/contract\.test\.ts$/;

/**
 * Native modules a product reaches only by a path in its own build files (Swift package path, Gradle projectDir,
 * xcodegen `path:`): a thin copy carries one only when a product file names `kit/core/<module>`.
 */
export const PATH_MODULE =
  /^(feedback-native\/(ios|android|macos)|watch\/(swift|kotlin|jvm|python)|mobile\/(ios|android))$/;

/**
 * A module's top-level command (`kit/core/rollout/slots-cli.ts`, `kit/core/<m>/cli.ts`): run, never imported. Under
 * thin vendoring the product runs it through the launcher (`bun kit/core/config/bin/kit.ts kit/core/rollout/...`,
 * the pinned revision's copy), so the thin copy keeps one only when the product names it by a direct path or a kept
 * file imports it.
 */
export const RUN_CLI =
  /^kit\/core\/[a-z0-9][a-z0-9-]*\/(?:[a-z0-9-]+-)?cli\.ts$|^kit\/packs\/channels\/[a-z0-9][a-z0-9-]*\/adapter\.ts$/;
/** The group a command goes or stays with: a channel adapter's own directory, else its module. */
const cliGroup = (rel: string): string =>
  /^kit\/packs\/channels\/[^/]+\//.exec(rel)?.[0] ?? (/^kit\/core\/[^/]+\//.exec(rel)?.[0] as string);
/**
 * A launcher call's file operand, any module (text form or argv array), or a `kit-release exec --kit-path` operand:
 * run from the pin, not a use of the copy.
 */
const OPERAND = String.raw`["'\x60]?(?:\.\/)?kit\/core\/[a-z0-9][a-z0-9-]*\/[A-Za-z0-9_.\/@-]+`;
/** The argument text of each `import(...)` / `require(...)` whose argument is not one plain string literal. */
function computedImports(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/\b(?:import|require)\s*\(/g)) {
    let depth = 1;
    let k = (m.index ?? 0) + m[0].length;
    const start = k;
    for (; k < code.length && depth > 0; k++) {
      if (code[k] === "(") depth++;
      else if (code[k] === ")") depth--;
    }
    const arg = code.slice(start, k - 1).trim();
    if (!/^(["'`])[^"'`$]*\1$/.test(arg)) out.push(arg);
  }
  return out;
}
/** A launcher call with its file operand swapped for the launcher itself (delimiters and quotes kept). */
const launchedOnly = (m: string): string =>
  m.replace(/(?:\.\/)?kit\/core\/[a-z0-9][a-z0-9-]*\/[A-Za-z0-9_./@-]+$/, "kit/core/config/bin/kit.ts");
const LAUNCH_ANY = new RegExp(
  [
    // kit-release exec ... --kit-path <file> (the flag is kit-release's own; shell, continued line or argv array)
    String.raw`--kit-path["'\x60]?(?:\s*[=,]\s*|\s+)${OPERAND}`,
    // a shell run: bun|$BUN|/path/bun [kit dir]kit/core/config/bin/kit.ts [--optional|--pin-only] <file>
    String.raw`(?:(?:^|[\s;&|(\x60"'])(?:[A-Za-z0-9_.\/-]*\/)?bun|\$\{?BUN\}?"?)\s+["']?(?:\$\{?[A-Za-z_]+\}?\/|\.\/)?kit\/core\/config\/bin\/kit\.ts["']?\s+(?:--(?:optional|pin-only)\s+)*${OPERAND}`,
    // an argv array: "bun", ["kit/core/config/bin/kit.ts", "<file>"] or ["bun", "kit/core/config/bin/kit.ts", ...]
    String.raw`["'\x60]bun["'\x60]\s*,\s*\[?\s*(?:join\([^()"'\x60]*,\s*)?["'\x60](?:\.\/)?kit\/core\/config\/bin\/kit\.ts["'\x60]\)?\s*,\s*(?:["'\x60]--(?:optional|pin-only)["'\x60]\s*,\s*)*${OPERAND}`,
  ].join("|"),
  "gm",
);

/** Text with every launcher operand replaced by the launcher itself (a launcher run reads the pinned revision). */
export const stripLaunches = (text: string): string => text.replace(LAUNCH_ANY, launchedOnly);

/**
 * A product file's text without its documentation: TS/JS comments (Bun's transpiler), `#` comment lines of shell,
 * YAML, TOML... and JSONC comments; Markdown is all prose (empty). Line structure is not kept for TS/JS.
 */
export function withoutComments(f: string, raw: string): string {
  if (/\.(md|mdx)$/.test(f)) return "";
  if (SOURCE.test(f)) return codeWithoutComments(f, raw);
  if (JSONC.test(f)) return stripJsonComments(raw);
  if (HASH_COMMENTS.test(f)) return raw.replace(/^\s*#[^\n]*/gm, "");
  return raw;
}

/** Every kit/core path a pack names (gate steps, wire checks, inputs): never left out of a thin copy. */
function packPaths(kit: Kit): Set<string> {
  const out = new Set<string>();
  const dir = packsDir(kit.root);
  for (const p of existsSync(dir) ? readdirSync(dir) : []) {
    const f = join(dir, p, "pack.json");
    if (!existsSync(f)) continue;
    for (const m of readFileSync(f, "utf8").matchAll(/kit\/core\/[A-Za-z0-9_./@-]+/g)) out.add(m[0]);
  }
  return out;
}

/** Relative specifiers of a kept file (declaration files by their from/import( specifiers: Bun cannot parse them). */
function relativeSpecs(rel: string, abs: string): string[] {
  if (!SOURCE.test(rel)) return [];
  const text = readFileSync(abs, "utf8");
  if (DECLARATION.test(rel))
    return [...stripComments(text).matchAll(/(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*["'`]([^"'`\n]+)["'`]/g)]
      .map((m) => m[1] as string)
      .filter((p) => p.startsWith("."));
  // Bun's scan has the runtime imports; type-only ones (`import type`, `import("./x").T`) come from the text
  const typed = [...stripComments(text).matchAll(/(?:\bfrom|\bimport\s*\(?)\s*["'`](\.[^"'`\n]*)["'`]/g)].map(
    (m) => m[1] as string,
  );
  try {
    return [
      ...scan(rel, text)
        .map((x) => x.path)
        .filter((p) => p.startsWith(".")),
      ...typed,
    ];
  } catch {
    return typed;
  }
}

/**
 * `<file> (import <path>)` for each relative import of these Kit files that lands in one of `dirs` (`kit/core/<id>/`):
 * a module from the pin has no copy, so such an import would break.
 */
export function relativeImportsInto(files: { rel: string; abs: string }[], dirs: readonly string[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (!existsSync(f.abs)) continue;
    for (const spec of relativeSpecs(f.rel, f.abs)) {
      const to = posix.normalize(posix.join(posix.dirname(f.rel), spec));
      if (dirs.some((d) => `${to}/`.startsWith(d) || to.startsWith(d))) out.push(`${f.rel} (import ${spec})`);
    }
  }
  return [...new Set(out)];
}

/** Files of `byRel` reached from `roots` through relative imports (`.js` specifiers also reach `.ts` and `.d.ts`). */
function closure(roots: Iterable<string>, byRel: Map<string, { rel: string; abs: string }>): Set<string> {
  const seen = new Set(roots);
  const queue = [...seen];
  while (queue.length) {
    const rel = queue.pop() as string;
    const f = byRel.get(rel);
    if (!f) continue;
    for (const path of relativeSpecs(rel, f.abs)) {
      const base = posix.normalize(posix.join(posix.dirname(rel), path));
      const stem = base.replace(/\.(m|c)?js$/, "");
      for (const cand of [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.js`,
        `${base}/index.ts`,
        `${base}/index.js`,
        `${stem}.ts`,
        `${stem}.tsx`,
        `${stem}.d.ts`,
        `${base}.d.ts`,
        `${base}/index.d.ts`,
      ])
        if (byRel.has(cand) && !seen.has(cand)) {
          seen.add(cand);
          queue.push(cand);
        }
    }
  }
  return seen;
}

/** The files an `exports` target names (a string, or every string of a conditions object). */
function exportTargets(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (v && typeof v === "object") return Object.values(v).flatMap(exportTargets);
  return [];
}

/**
 * Entry points of a retained module's packages no one uses: an `exports` subpath (never ".", never a wildcard map) whose
 * specifier (`<package name>/<subpath>`) neither the product nor any Kit module it vendors imports. Their files go
 * unless something kept imports them. Without `uses` (no product to read) every entry point stays.
 */
function unusedEntries(
  all: { rel: string; abs: string }[],
  uses: ReadonlySet<string> | undefined,
  pinned: ReadonlySet<string>,
): { unused: Set<string>; used: Set<string> } {
  const out = new Set<string>();
  const used = new Set<string>();
  if (!uses) return { unused: out, used };
  for (const f of all) {
    if (!/(^|\/)package\.json$/.test(f.rel)) continue;
    let pkg: { name?: unknown; exports?: unknown };
    try {
      pkg = JSON.parse(readFileSync(f.abs, "utf8"));
    } catch {
      continue;
    }
    const ex = pkg.exports;
    if (typeof pkg.name !== "string" || !ex || typeof ex !== "object" || Array.isArray(ex)) continue;
    const keys = Object.keys(ex);
    if (!keys.every((k) => k.startsWith("./") || k === ".") || keys.some((k) => k.includes("*"))) continue;
    const dir = posix.dirname(f.rel);
    for (const [k, v] of Object.entries(ex as Record<string, unknown>)) {
      const spec = `${pkg.name}/${k.slice(2)}`;
      // a specifier with or without a file extension (`@kit/watch/electron/preload.cjs`) counts as a use
      const inUse = k === "." || uses.has(spec) || [...uses].some((u) => u.startsWith(`${spec}.`));
      for (const t of exportTargets(v)) {
        const rel = posix.normalize(posix.join(dir, t));
        if (inUse || pinned.has(rel)) used.add(rel);
        else out.add(rel);
      }
    }
  }
  // a file one entry point in use names stays, even if an unused one names it too
  for (const rel of used) out.delete(rel);
  return { unused: out, used };
}

/** `@kit/<pkg>[/<sub>]` of a package in this module -> its exports target (default condition), absolute. */
function selfTargets(all: { rel: string; abs: string }[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of all) {
    if (!/(^|\/)package\.json$/.test(f.rel)) continue;
    let pkg: { name?: unknown; exports?: unknown };
    try {
      pkg = JSON.parse(readFileSync(f.abs, "utf8"));
    } catch {
      continue;
    }
    if (typeof pkg.name !== "string" || !pkg.exports || typeof pkg.exports !== "object") continue;
    for (const [k, v] of Object.entries(pkg.exports as Record<string, unknown>)) {
      const target =
        typeof v === "string"
          ? v
          : v && typeof v === "object"
            ? ((v as Record<string, unknown>).default ?? (v as Record<string, unknown>).import)
            : undefined;
      if (typeof target === "string")
        out.set(k === "." ? pkg.name : `${pkg.name}/${k.slice(2)}`, join(dirname(f.abs), target));
    }
  }
  return out;
}

/**
 * A contract test the pinned revision can run as it is (a release has no installed dependencies): every import it
 * loads (static imports and requires, followed; lazy `import()` and type-only imports do not load) is a Node/Bun
 * built-in, a relative file of the Kit tree or an entry point of its own module's package (followed). One that needs anything else (an SDK from node_modules) stays in the thin copy.
 */
function pinRunnable(abs: string, self: Map<string, string>): boolean {
  const seen = new Set<string>();
  const queue = [abs];
  while (queue.length) {
    const f = queue.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f)) continue;
    let text: string;
    let specs: string[];
    try {
      text = readFileSync(f, "utf8");
      // what loads with the test: static imports and requires (a lazy `import()` runs only when called; types vanish)
      specs = DECLARATION.test(f)
        ? []
        : scan(f, text)
            .filter((x) => (x as { kind?: string }).kind !== "dynamic-import")
            .map((x) => x.path);
    } catch {
      return false;
    }

    for (const s of specs) {
      if (s.startsWith(".")) {
        const base = resolve(dirname(f), s);
        const stem = base.replace(/\.(m|c)?js$/, "");
        const hit = [base, `${base}.ts`, `${base}.tsx`, `${stem}.ts`, `${stem}.tsx`, join(base, "index.ts")].find(
          (c) => existsSync(c) && statSync(c).isFile(),
        );
        if (!hit) return false;
        queue.push(hit);
        continue;
      }
      if (/^(node|bun):/.test(s) || s === "bun" || BUILTINS.has(s)) continue;
      const own = self.get(s);
      if (!own) return false;
      queue.push(own);
    }
  }
  return true;
}

const BUILTINS = new Set(builtinModules);

/** A module.json declaring gate steps of its own. */
function ownGates(abs: string): boolean {
  try {
    const gates = (JSON.parse(readFileSync(abs, "utf8")) as { gates?: Record<string, unknown[]> }).gates;
    return Boolean(gates && Object.values(gates).some((steps) => Array.isArray(steps) && steps.length > 0));
  } catch {
    return false;
  }
}

const trimCache = new Map<string, { rel: string; abs: string }[]>();
/**
 * A retained module's files under thin vendoring: moduleFiles minus trimmedPath and minus unused package entry points
 * (see unusedEntries), plus what kept files import.
 */
export function trimmedFiles(kit: Kit, id: string, uses?: ReadonlySet<string>): { rel: string; abs: string }[] {
  const key = `${kit.root}\0${id}\0${uses ? [...uses].sort().join("\n") : "*"}`;
  const hit = trimCache.get(key);
  if (hit) return hit;
  const all = moduleFiles(kit, id);
  const byRel = new Map(all.map((f) => [f.rel, f]));
  // contract tests a pack runs come from the pin; every other path a pack names stays
  const named = new Set([...packPaths(kit)].filter((p) => !CONTRACT_TEST.test(p)));
  // a native module the product's build never names by path is not copied at all
  if (uses && PATH_MODULE.test(id) && !uses.has(`kit/core/${id}`)) {
    trimCache.set(key, []);
    return [];
  }
  // a module with its own gate steps (an installable service's module.json `gates`) runs its own tests and reads its
  // own docs and fixtures: its thin copy is the whole module
  if (all.some((f) => /(^|\/)module\.json$/.test(f.rel) && ownGates(f.abs))) {
    trimCache.set(key, all);
    return all;
  }
  // a contract test the pin cannot run without installed dependencies stays (the gate then runs the product's copy)
  const self = selfTargets(all);
  // files the product names by path, or another kept module imports by a relative path, stay with their imports
  if (uses)
    for (const f of all)
      if (uses.has(f.rel) || (/\.(m|c)?tsx?$/.test(f.rel) && uses.has(f.rel.replace(/\.(m|c)?tsx?$/, ".$1js"))))
        named.add(f.rel);
  for (const f of all) if (CONTRACT_TEST.test(f.rel) && !pinRunnable(f.abs, self)) named.add(f.rel);
  // store channel adapters (kit/packs/channels) run through `kit channel` from the pin: the copy holds only what the
  // product names (an adapter run directly keeps its whole directory) or imports, with their imports
  if (uses && all.length && all.every((f) => f.rel.startsWith("kit/packs/channels/"))) {
    // a mention the scan does not understand keeps the whole copy
    if (uses.has("kit/packs/channels/*")) {
      const whole = all.filter((f) => !trimmedPath(f.rel));
      trimCache.set(key, whole);
      return whole;
    }
    const dirs = new Set([...named].filter((p) => RUN_CLI.test(p)).map(cliGroup));
    // library files (common.ts, sparkle/feed.ts, ...) always stay: only adapters become stubs
    const roots = all
      .filter((f) => named.has(f.rel) || dirs.has(cliGroup(f.rel) as string) || !RUN_CLI.test(f.rel))
      .map((f) => f.rel);
    const keep = closure(roots, byRel);
    const out = withCommandStubs(
      all,
      all.filter((f) => keep.has(f.rel) && (!trimmedPath(f.rel) || named.has(f.rel))),
    );
    trimCache.set(key, out);
    return out;
  }
  const { unused, used } = unusedEntries(all, uses, named);
  // a command the product runs through the launcher (or not at all) comes from the pin
  // (all or none per module: a kept command spawns its siblings by path, `join(HERE, "slots-cli.ts")`); a package
  // `bin` target of a package the product names (a workspace dependency runs it by its bin name) keeps them all
  for (const f of all) {
    if (!/(^|\/)package\.json$/.test(f.rel)) continue;
    try {
      const pkg = JSON.parse(readFileSync(f.abs, "utf8")) as { name?: unknown; bin?: unknown };
      if (typeof pkg.name !== "string" || !pkg.bin || !uses?.has(pkg.name)) continue;
      const bins = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin as Record<string, unknown>);
      for (const b of bins) if (typeof b === "string") named.add(posix.normalize(posix.join(posix.dirname(f.rel), b)));
    } catch {}
  }
  const stubbed = new Set<string>();
  if (uses) {
    const keep = new Set(
      all
        .filter(
          (f) =>
            RUN_CLI.test(f.rel) &&
            (named.has(f.rel) ||
              uses.has(`${cliGroup(f.rel)}*`) ||
              uses.has("*/*-cli.ts") ||
              uses.has(`*/${posix.basename(f.rel)}`)),
        )
        .map((f) => cliGroup(f.rel)),
    );
    // the commands stay in the closure (their library imports stay); only the command files become stubs below
    for (const f of all) if (RUN_CLI.test(f.rel) && !keep.has(cliGroup(f.rel))) stubbed.add(f.rel);
  }
  // every file an unused entry point reaches goes, unless a kept file (an entry point in use first) reaches it too
  const dropped = closure(unused, byRel);
  const roots = [
    ...used,
    ...all
      .filter((f) => (!trimmedPath(f.rel) || named.has(f.rel)) && (!dropped.has(f.rel) || named.has(f.rel)))
      .map((f) => f.rel),
  ];
  const kept = closure(roots, byRel);
  for (const rel of unused) if (!named.has(rel)) kept.delete(rel);
  // a kept file importing an unused entry point keeps it after all
  const again = closure(kept, byRel);
  // a command a kept non-command file imports stays real
  const needReal = closure(
    [...again].filter((r) => !stubbed.has(r)),
    byRel,
  );
  const out = withCommandStubs(
    all,
    all.filter((f) => again.has(f.rel) && (!stubbed.has(f.rel) || needReal.has(f.rel))),
  );
  trimCache.set(key, out);
  return out;
}

/** packageUses for a thin product (`kit.vendor` sdk) over its vendored modules plus `extra`; undefined otherwise. */
export function thinUses(
  kit: Kit,
  root: string,
  manifest: { kit: { vendor?: string }; modules: Record<string, unknown> },
  extra: readonly string[],
): Set<string> | undefined {
  if (manifest.kit.vendor !== "sdk") return undefined;
  const ids = [...new Set([...Object.keys(manifest.modules), ...extra])].filter(
    (m) => kit.modules.includes(m) && !isLinked(manifest.kit.vendor, m),
  );
  return packageUses(kit, root, ids);
}

/**
 * Bare module specifiers (`@kit/watch/browser`) the product's own files and every Kit module it vendors import, read
 * from the source text (type-only imports included). Undefined when the product cannot be listed (no git): then
 * nothing is left out for being unused.
 */
export function packageUses(kit: Kit, root: string, modules: readonly string[]): Set<string> | undefined {
  let out: Set<string> | undefined = new Set<string>();
  const add = (rel: string, text: string) => {
    const code = DECLARATION.test(rel) ? stripComments(text) : codeWithoutComments(rel, text);
    for (const m of code.matchAll(
      /(?:\bfrom|\bimport\s*\(?|\brequire\s*\(|\bimport)\s*["'`]([^"'`\n.][^"'`\n]*)["'`]/g,
    ))
      out?.add(m[1] as string);
    // build and config files name entry points as plain strings (`"@kit/watch/vite"` in a plugin list)
    for (const m of text.matchAll(/["'`](@kit\/[A-Za-z0-9_./-]+)["'`]/g)) out?.add(m[1] as string);
  };
  // product build files reach native modules by path (`../../kit/core/watch/kotlin/watch-android`)
  const paths = (raw: string, file = "") => {
    // a launcher operand runs the pinned revision's file: not a use of the product's copy
    const text = raw.replace(LAUNCH_ANY, launchedOnly);
    for (const m of text.matchAll(/kit\/core\/([a-z0-9-]+\/[a-z0-9-]+)/g))
      if (PATH_MODULE.test(m[1] as string)) out?.add(`kit/core/${m[1]}`);
    // a Kit file the product names by path (copied, compared, run) stays in the copy with what it imports
    for (const m of text.matchAll(/kit\/(?:core|services|packs)\/[A-Za-z0-9_@-][A-Za-z0-9_./@-]*\.[A-Za-z0-9]+/g))
      out?.add(m[0]);
    // Commands come from the pin only when every mention is understood: a launcher run (stripped above), a whole
    // literal file path (kept above) or a glob. Anything else naming the module directory (a join, a variable, a `cd`,
    // a bare directory token) or a command's bare file name keeps all of the module's commands (`<dir>*`).
    // Tests run in the gate (a file they need and lose fails it there); data files and comments build no path.
    const data = /\.(json|jsonc|ya?ml|toml|md|mdx|txt|lock|conf)$|(^|\/)\.[a-z]*ignore$/.test(file);
    const test = /(^|\/)(tests?|__tests__)\/|[._-]test\.[a-z]+$|(^|\/)test_[^/]*\.py$/.test(file);
    const code = SOURCE.test(file)
      ? codeWithoutComments(file, text)
      : text.replace(/(^|[ \t])#(?![!{]).*$/gm, "$1").replace(/^\s*"""[\s\S]*?"""/gm, "");
    // (mentions: comment-stripped; a test's mention is checked by the gate run itself)
    const said = test ? "" : code;
    for (const m of said.matchAll(/kit\/core\/([a-z0-9][a-z0-9-]*)(\/[A-Za-z0-9_.@-]+)*\/?/g)) {
      const id = m[1] as string;
      const whole = m[0];
      if (/\.[A-Za-z0-9]+$/.test(whole) || said.startsWith("**", (m.index ?? 0) + whole.length)) continue;
      out?.add(`kit/core/${id}/*`);
    }
    for (const m of said.matchAll(/(?:^|[^A-Za-z0-9_./-])([a-z0-9-]+-cli\.ts)\b/g)) out?.add(`*/${m[1]}`);
    // channels likewise: any mention of kit/packs/channels that is not a whole file path keeps the whole copy
    for (const m of said.matchAll(/kit\/packs\/channels(\/[A-Za-z0-9_.@-]+)*\/?/g))
      if (!/\.[A-Za-z0-9]+$/.test(m[0])) out?.add("kit/packs/channels/*");
    // a path built from the Kit root (`CORE=kit/core`, `KIT=./kit`, `join(root, "kit")`, `cd kit/core`) may reach any
    // command or adapter: nothing is left out for being unnamed
    // (data and ignore files list paths, they build none: `kit/core` in .rgignore or a tsconfig exclude is no use)
    const rootPath =
      /\b(?:cd|pushd)\s+["']?(?:\.\/)?kit(?:\/(?:core|packs)[^\s;&|)"']*)?["']?(?=$|[\s;&|)])/m.test(code) ||
      /(?:^|[\s"'`=(,:}/])(?:\.{1,2}\/kit|kit\/(?:core|packs)(?:\/channels)?)\/?(?=["'`\s;)|&]|$)/m.test(code) ||
      /\b(?:join|resolve)\s*\((?:[^()]|\([^()]*\))*(?<!\.config["'`]\s*,\s*)["'`](?:[^"'`\n]*\/)?kit\/?["'`]\s*[,)]/.test(
        code,
      );
    // JS/TS can import a command or adapter (a stub throws when imported): any string or template literal that is or
    // ends in a Kit root (`${cwd}/kit`, "../kit", "kit/packs") keeps the real files. A shell run reaches a stub fine.
    const sourceRoot =
      SOURCE.test(file) &&
      (/["'`](?:[^"'`\n]*\/kit|kit\/(?:core|packs)(?:\/channels)?)\/?["'`]/.test(
        code.replace(/(?<!\w)import\s[^;]*?from\s*["'`][^"'`]*["'`]/g, ""),
      ) ||
        // a computed dynamic import or require (its argument holds no whole literal Kit file path) in a file that
        // names "kit" at all
        (computedImports(code).some(
          (arg) => !/["'`](?:\.{0,2}\/)*kit\/(?:core|packs|services)\/[^"'`$\s]+\.[a-z]+["'`]/.test(arg),
        ) &&
          /(?:^|[^\w.@-])kit(?:\/|["'`])/.test(code)));
    if (!data && !test && (rootPath || sourceRoot)) {
      out?.add("kit/packs/channels/*");
      out?.add("*/*-cli.ts");
    }
  };
  // a kept module file reaching into another module by a relative path (a whole service module's tests importing
  // kit/core/<other>/src/fakes.ts) keeps that file there
  const crossModule = (rel: string, text: string, moduleDir: string) => {
    let specs: string[] = [];
    try {
      specs = DECLARATION.test(rel) ? [] : scan(rel, text).map((x) => x.path);
    } catch {}
    for (const m of stripComments(text).matchAll(/(?:\bfrom|\bimport\s*\(?)\s*["'`](\.[^"'`\n]*)["'`]/g))
      specs.push(m[1] as string);
    for (const s of specs) {
      if (!s.startsWith(".")) continue;
      const base = posix.normalize(posix.join(posix.dirname(rel), s));
      // inside its own module the copy's import closure decides (a pinned contract test's imports are not uses)
      if (base.startsWith(moduleDir)) continue;
      const stem = base.replace(/\.(m|c)?js$/, "");
      for (const c of [base, `${base}.ts`, `${base}.tsx`, `${stem}.ts`, `${stem}.tsx`, `${base}/index.ts`]) out?.add(c);
    }
  };
  try {
    // productFiles leaves out the root package.json (its `imports` map can alias an entry point) and Markdown/MDX
    // (MDX imports): both count here
    const md = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.mdx"], {
      cwd: root,
      encoding: "utf8",
    })
      .stdout.split("\0")
      .filter((f) => f && !f.startsWith("kit/") && !f.includes("node_modules/"));
    for (const f of ["package.json", ...md, ...productFiles(root)]) {
      if (isLink(join(root, f)) || !existsSync(join(root, f))) continue;
      const buf = readFileSync(join(root, f));
      if (buf.includes(0) || buf.length > 8_000_000) continue;
      add(f, buf.toString("utf8"));
      paths(buf.toString("utf8"), f);
    }
  } catch {
    out = undefined;
  }
  let installedHashes: Record<string, string> = {};
  try {
    const m = JSON.parse(readFileSync(join(root, ".kit", "manifest.json"), "utf8")) as {
      modules?: Record<string, { files?: Record<string, string> }>;
    };
    installedHashes = Object.assign({}, ...Object.values(m.modules ?? {}).map((x) => x.files ?? {}));
  } catch {}
  if (out)
    for (const id of modules) {
      const files = moduleFiles(kit, id);
      // a product copy of a command or adapter module the product changed: its imports are not the pristine ones,
      // so nothing of it is left out for being unnamed
      // (customized = differs from the hash the manifest recorded at install and imports something the pristine
      // file does not)
      if (id === "channels" || files.some((f) => RUN_CLI.test(f.rel)))
        for (const f of files) {
          const local = join(root, f.rel);
          const installed = installedHashes[f.rel];
          // (a change that adds no relative import, e.g. the product formatter's, leaves the closure as it is)
          if (
            SOURCE.test(f.rel) &&
            existsSync(local) &&
            !readFileSync(local, "utf8").includes("Kit thin vendoring") &&
            (!installed || hashFile(local) !== installed) &&
            (() => {
              const pristine = new Set(relativeSpecs(f.rel, f.abs));
              return relativeSpecs(f.rel, local).some((s) => !pristine.has(s));
            })()
          ) {
            out.add(id === "channels" ? "kit/packs/channels/*" : "*/*-cli.ts");
            break;
          }
        }
      // a module with its own gate steps is copied whole: its tests and fixtures import too
      const whole = files.some((f) => /(^|\/)module\.json$/.test(f.rel) && ownGates(f.abs));
      for (const f of files) {
        if (!whole && trimmedPath(f.rel) && !/(^|\/)contract\.test\.ts$/.test(f.rel)) continue;
        // the product's own copy when it has one (a customized file's imports are what will run)
        const local = join(root, f.rel);
        const own = existsSync(local) && !isLink(local) && !readFileSync(local, "utf8").includes("Kit thin vendoring");
        const buf = readFileSync(own ? local : f.abs);
        if (buf.includes(0)) continue;
        // a Kit package's own `"name"` is not a use of it (its bin targets stay only for a product that names it)
        const kitText = buf.toString("utf8");
        add(f.rel, /(^|\/)package\.json$/.test(f.rel) ? kitText.replace(/"name"\s*:\s*"[^"]*"/, "") : kitText);
        if (SOURCE.test(f.rel))
          crossModule(
            f.rel,
            buf.toString("utf8"),
            /^kit\/packs\/channels\//.test(f.rel) ? "kit/packs/channels/" : `kit/core/${id}/`,
          );
      }
    }
  return out;
}

/**
 * The files a module vendors into a product: stubs (linked), none (a module from the pin, from-pin.ts), the trimmed
 * copy (other modules, thin), or all.
 */
export function vendoredFiles(
  kit: Kit,
  id: string,
  vendor: string | undefined,
  uses?: ReadonlySet<string>,
  fromPin: readonly string[] = [],
): { rel: string; abs: string }[] {
  if (isLinked(vendor, id)) return linkedFiles(kit, id);
  if (vendor === "sdk" && fromPin.includes(id)) return [];
  return vendor === "sdk" ? trimmedFiles(kit, id, uses) : moduleFiles(kit, id);
}

function codeWithoutComments(f: string, raw: string): string {
  const ext = /\.(tsx|jsx|mjs|cjs|js)$/.exec(f)?.[1];
  const loader = ext === "tsx" ? "tsx" : ext === "jsx" ? "jsx" : ext ? "js" : "ts";
  try {
    const code = new Bun.Transpiler({ loader, trimUnusedImports: false }).transformSync(raw.replace(/^#![^\n]*/, ""));
    // type-only imports vanish in the transform: their specifiers count too
    const specs = [...raw.matchAll(/(?:\bfrom|\bimport\s*\(|\brequire\s*\()\s*["'`]([^"'`\n]+)["'`]/g)].map(
      (m) => m[1],
    );
    return `${code}\n${specs.join("\n")}`;
  } catch {
    return raw;
  }
}

/**
 * Product files (outside kit/ and .kit/) naming a file the thin copy of a retained module leaves out
 * (`<file> (names <path>)`): it would be gone after the update.
 */
export function trimmedRefs(root: string, removed: string[]): string[] {
  if (!removed.length) return [];
  const found: string[] = [];
  // an import may leave out the extension (`./kit/core/x/y.fixture` for y.fixture.ts)
  const bare = removed.map((p) => p.replace(/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, ""));
  for (const f of ["package.json", ...productFiles(root)]) {
    if (isLink(join(root, f))) {
      // a symlink is judged by where it points, never followed
      const to = posix.normalize(posix.join(posix.dirname(f), readlinkSync(join(root, f))));
      if (removed.includes(to)) found.push(`${f} (symlink to ${to})`);
      continue;
    }
    if (!existsSync(join(root, f))) continue;
    const buf = readFileSync(join(root, f));
    if (buf.includes(0) || buf.length > 8_000_000) continue;
    // TS/JS: comments are documentation (Bun's transpiler drops them; strings and imports stay)
    // a gate step of kit.config that is exactly `bun test kit/core/<module>/contract.test.ts` runs the pinned
    // revision's test (gates run.ts pinnedContract): not a reference. Anywhere else it still is.
    const raw = /^kit\.config\.(ts|mts|js|mjs)$/.test(f)
      ? buf
          .toString("utf8")
          .replace(/(["'`])bun test (?:\.\/)?kit\/core\/[a-z0-9][a-z0-9/-]*\/contract\.test\.ts\1/g, '""')
      : buf.toString("utf8");
    // a launcher operand runs the pinned revision's file, so naming a left-out file there is fine; so is a path through
    // the pin link (`.kit/pin/core/...`, from-pin.ts): the host's install of the revision, not the product's copy
    const text = (SOURCE.test(f) ? codeWithoutComments(f, raw) : raw)
      .replace(LAUNCH_ANY, launchedOnly)
      .replace(/\.kit\/pin\/[A-Za-z0-9_.\/@-]*/g, ".kit/pin");
    removed.forEach((p, i) => {
      const b = bare[i] as string;
      const named =
        text.includes(p) ||
        text.includes(p.replace(/^kit\//, "")) ||
        (b !== p && new RegExp(`${b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'\`]`).test(text));
      if (named) found.push(`${f} (names ${p})`);
    });
  }
  return found;
}
