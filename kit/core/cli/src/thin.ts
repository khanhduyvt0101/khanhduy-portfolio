import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { type Kit, moduleFiles } from "./kitsource.ts";

/** The stock `prepare` of products made before the launcher; with thin vendoring it names a file the repo lacks. */
export const OLD_PREPARE = "bun kit/core/cli/scripts/hooks-install.ts";
export const THIN_PREPARE = "bun kit/core/config/bin/kit.ts --optional kit/core/cli/scripts/hooks-install.ts";
/** package.json scripts the Kit manages (managed.json): the update rewrites them itself, unless the product skips one. */
const MANAGED = ["kit", "autopilot", "gate:fast", "gate:full", "gate:deploy", "gate:extended"];
/** A direct run of an entry stub (`bun kit/core/cli/src/main.ts`, quoted or not): the stub is there and runs it. */
const RUN_ENTRY =
  /(^|[\s;&|(`"'])(?<!-[A-Za-z0-9-]*[=\s]|-[A-Za-z0-9-]*\s+)((?:bun(?:\s+run)?|bash|sh|exec)\s+)\\?(["'`]?)(?:\.\/|\$\{?KIT_REPO_DIR\}?\/)?(kit\/core\/(?:autopilot|cli)\/[A-Za-z0-9_./@-]+)\\?\3(?=$|[\s;&|)`"':\\])/g;
/**
 * A git pathspec or tool ignore glob excluding a removed directory (`':(exclude)kit/core/cli'`, `:!kit/core/cli`,
 * `"!kit/core"` in biome.json): names nothing to read.
 */
const EXCLUDE_SPEC =
  /:(?:\((?:[a-z]+,)*exclude(?:,[a-z]+)*\)|[!^])kit\/core\/(?:autopilot|cli|docs|skills)(?=["'\s]|$)|(["'])!(?:\.\/)?kit\/core(?:\/(?:autopilot|cli|docs|skills))?(?:\/\*\*)?\/?\1/g;
/** The one file operand of a launcher call: run from the pinned revision. */
const LAUNCH =
  /(^|[\s;&|(`"'])(?<!-[A-Za-z0-9-]*[=\s]|-[A-Za-z0-9-]*\s+)bun\s+(?:\.\/)?kit\/core\/config\/bin\/kit\.ts\s+(?:--optional\s+)?(["'`]?)(?:\.\/)?kit\/core\/(?:autopilot|cli)\/[A-Za-z0-9_./@-]+\2(?=$|[\s;&|)`"'])/g;
/** Anything thin vendoring removes: runner, CLI, Kit docs and skills (directories and computed names included). */
const GONE_REF = /(?:kit\/core\/(?:autopilot|cli|docs|skills)|\.agents\/skills)(?![A-Za-z0-9_-])[^\s"'`;|&()<>,]*/g;
/**
 * A computed path into kit/core (`"kit/core/" + name`, `` `kit/core/${m}` ``, join pieces) or a shell `cd` into kit/ or
 * kit/core (later relative paths are not resolved): may reach any removed file.
 */
const COMPUTED =
  /kit\/core\/?(?=["'`]\s*[+,)]|\$\{|\$[A-Za-z_(])|(?:^|["'`/])kit["'`]\s*,\s*["'`]core\b|\b(?:cd|pushd)\s+["']?(?:\.\/)?kit(?:\/core)?\/?["']?(?=$|[\s;&|)])/g;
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
function scan(f: string, text: string): { path: string }[] {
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
          existsSync(join(root, f)),
      )
      .filter((f) => {
        // a path alias (`paths`, baseUrl into kit/) or a package `imports` map that could reach the vendored Kit
        const text = readFileSync(join(root, f), "utf8");
        return /package\.json$/.test(f)
          ? text.includes('"imports"') && text.includes("kit/")
          : /"baseUrl"\s*:\s*"[^"]*kit/.test(text) ||
              // `extends` of the Kit base config is fine; any other path target reaching kit/ is not (`./kit/*` covers
              // kit/core through its wildcard)
              (text.includes('"paths"') &&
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
    code = new Bun.Transpiler({ loader, trimUnusedImports: false }).transformSync(raw.replace(/^#![^\n]*/, ""));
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
      // content exclusions apply to regular files; a symlink is always judged by its target
      (isLink(join(root, f)) ||
        !/\.(md|mdx|lock|lockb)$|(^|\/)(bun\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(f)) &&
      // present (a symlink counts even when its target is not)
      (existsSync(join(root, f)) || isLink(join(root, f))),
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
    if (buf.length > 8_000_000) {
      found.push(`${f} (too big to scan)`);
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
    text.split("\n").forEach((line, i) => {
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
