#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
/**
 * `bun kit/core/config/bin/kit.ts kit/core/config/bin/contract.ts kit/core/<module>/contract.test.ts [bun test args]`
 *
 * Runs a module's contract test of THIS Kit tree with `bun test` (cwd kept). Through the launcher a thin-vendored
 * product runs its pinned revision's copy (the product keeps none); a vendored product runs its own copy.
 *
 * The pinned test exercises the pin's files, so first every file of the module (a contract may read sources as
 * text) and every other file it can load (static and lazy imports, relative paths, its own package's entry points) that
 * the product holds (`kit/core/<module>/...` in the repo
 * above the cwd) must be byte-equal: a customized module fails here, never passes against pristine code. Files the
 * thin copy leaves out (tests, fixtures, unused entry points) are not the product's code. Exit = bun test's; 1 when
 * the product differs.
 */
import { Glob } from "bun";
import { commandStubText } from "./command-stub.ts";

// this file sits at <tree>/core/config/bin (a Kit revision) or <repo>/kit/core/config/bin (a product's copy)
const tree = resolve(import.meta.dir, "../../..");
const [given, ...args] = process.argv.slice(2);
const m = /^(?:\.\/)?kit\/core\/([a-z0-9][a-z0-9/-]*)\/contract\.test\.ts$/.exec(given ?? "");
if (!m) {
  console.error("usage: contract.ts kit/core/<module>/contract.test.ts [bun test args]");
  process.exit(2);
}
const id = m[1] as string;
const kit = existsSync(join(tree, "kit.json"));
// a Kit revision keeps runner-side modules in host/ (a SHIM.md dir only forwards) and product SDKs in core/
const real = (lane: string) => existsSync(join(tree, lane, id)) && !existsSync(join(tree, lane, id, "SHIM.md"));
const file = kit
  ? [real("host") ? "host" : "core", "core"].map((l) => join(tree, l, id, "contract.test.ts")).find(existsSync)
  : join(tree, "core", id, "contract.test.ts");
if (!file || !existsSync(file)) {
  console.error(`contract.ts: no contract test for ${id} in ${tree}`);
  process.exit(1);
}

/** `@kit/<pkg>[/<sub>]` -> its exports target, for the nearest package.json above `from` that has that name. */
function selfTarget(from: string, spec: string): string | null {
  for (let dir = dirname(from); dir.startsWith(tree + sep); dir = dirname(dir)) {
    const pj = join(dir, "package.json");
    if (!existsSync(pj)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pj, "utf8")) as { name?: string; exports?: Record<string, unknown> };
      if (!pkg.name || !pkg.exports || (spec !== pkg.name && !spec.startsWith(`${pkg.name}/`))) continue;
      const v = pkg.exports[spec === pkg.name ? "." : `./${spec.slice(pkg.name.length + 1)}`];
      const t = typeof v === "string" ? v : (v as Record<string, unknown> | undefined)?.default;
      return typeof t === "string" ? join(dir, t) : null;
    } catch {}
  }
  return null;
}

/** Bare package specifiers (not built-ins, not this tree's own `@kit/*` entries) the loadable files import. */
const needs = new Set<string>();
/** Every file of this tree the test can load (static and lazy imports, relative and own-package entries). */
function loadable(start: string): string[] {
  const seen = new Set<string>();
  const queue = [start];
  const scanners = new Map<string, Bun.Transpiler>();
  while (queue.length) {
    const f = queue.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    const ext = /\.(tsx|jsx|mjs|cjs|js|ts|mts|cts)$/.exec(f)?.[1];
    if (!ext || /\.d\.[mc]?ts$/.test(f)) continue;
    const loader = ext === "tsx" ? "tsx" : ext === "jsx" ? "jsx" : /^(js|mjs|cjs)$/.test(ext) ? "js" : "ts";
    const t = scanners.get(loader) ?? new Bun.Transpiler({ loader });
    scanners.set(loader, t);
    let specs: string[] = [];
    try {
      specs = t.scanImports(readFileSync(f, "utf8").replace(/^#![^\n]*/, "")).map((x) => x.path);
    } catch {
      // an unscannable file still counts itself (compared below)
    }
    for (const s of specs) {
      let hit: string | null | undefined;
      if (s.startsWith(".")) {
        const base = resolve(dirname(f), s);
        const stem = base.replace(/\.(m|c)?js$/, "");
        hit = [base, `${base}.ts`, `${base}.tsx`, `${stem}.ts`, `${stem}.tsx`, join(base, "index.ts")].find(
          (c) => existsSync(c) && statSync(c).isFile(),
        );
      } else if (s.startsWith("@kit/")) hit = selfTarget(f, s);
      else if (!/^(node|bun):|^bun$/.test(s) && !isBuiltin(s)) needs.add(s);
      if (s.startsWith("@kit/") && !hit) needs.add(s);
      if (hit?.startsWith(tree + sep)) queue.push(hit);
    }
  }
  return [...seen];
}

const COMMAND =
  /^kit\/core\/[a-z0-9][a-z0-9-]*\/(?:[a-z0-9-]+-)?cli\.ts$|^kit\/packs\/channels\/[a-z0-9][a-z0-9-]*\/adapter\.ts$/;

// a Kit revision run for a product: the product's copy of everything the test loads must be the pin's bytes
if (kit) {
  let repo = process.cwd();
  while (!existsSync(join(repo, ".kit", "manifest.json")) && dirname(repo) !== repo) repo = dirname(repo);
  if (existsSync(join(repo, ".kit", "manifest.json"))) {
    const differ: string[] = [];
    // the whole module (a contract may read its sources as text) plus everything else the test loads
    const own = new Glob("**/*").scanSync({ cwd: dirname(file), absolute: true, onlyFiles: true });
    for (const f of new Set([...own, ...loadable(file)])) {
      const lane = /^(core|host)\/(.+)$/.exec(relative(tree, f).split(sep).join("/"));
      if (!lane || f === file) continue;
      const mine = join(repo, "kit", "core", lane[2] as string);
      const rel = `kit/core/${lane[2]}`;
      const stubbed = () => COMMAND.test(rel) && readFileSync(mine, "utf8") === commandStubText(rel);
      if (existsSync(mine) && !readFileSync(mine).equals(readFileSync(f)) && !stubbed()) differ.push(rel);
    }
    // a source the product added to the module (no pin counterpart) is product code the pinned test never sees
    const pinDir = dirname(file);
    const modRel = relative(tree, pinDir)
      .split(sep)
      .join("/")
      .replace(/^(core|host)\//, "");
    const mineDir = join(repo, "kit", "core", modRel);
    if (existsSync(mineDir))
      for (const rel of new Glob("**/*").scanSync({ cwd: mineDir, onlyFiles: true, dot: true })) {
        if (rel.split("/").some((p) => p === "node_modules" || p === "dist" || p === ".turbo")) continue;
        if (!existsSync(join(pinDir, rel))) differ.push(`kit/core/${modRel}/${rel} (not in the pinned Kit)`);
      }
    // a module the product takes from the pin (`kit.fromPin`, host/cli from-pin.ts) has no copy and no installed
    // dependencies next to the revision: a test that needs packages cannot run here. The Kit's own check:full ran it on
    // this revision (every Kit commit passes it before merge); say so instead of failing on a missing package.
    const fromPin = (() => {
      try {
        const k = JSON.parse(readFileSync(join(repo, ".kit", "manifest.json"), "utf8")).kit ?? {};
        return k.vendor === "sdk" && Array.isArray(k.fromPin) ? (k.fromPin as string[]) : [];
      } catch {
        return [];
      }
    })();
    if (fromPin.includes(modRel) && needs.size) {
      console.log(
        `contract.ts: ${modRel} comes from the pinned Kit and its contract test needs installed packages (${[...needs].sort().join(", ")}); the Kit's check:full ran it on this revision`,
      );
      process.exit(0);
    }
    if (differ.length) {
      console.error(
        `contract.ts: the product's copy differs from the pinned Kit (${differ.join(", ")}): its contract test must run on the product's code. Copy ${given} from $KIT_HOME into the product, or run kit update --apply-pristine --vendor full.`,
      );
      process.exit(1);
    }
  }
}

const r = spawnSync(process.execPath, ["test", file, ...args], { stdio: "inherit", cwd: process.cwd() });
if (r.signal) process.kill(process.pid, r.signal);
process.exit(r.status ?? 1);
