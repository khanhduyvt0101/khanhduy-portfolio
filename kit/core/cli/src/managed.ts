import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readText, tryReadJson, writeJson, writeText } from "./fsx.ts";
import type { Kit } from "./kitsource.ts";
import { templatesDir } from "./lanes.ts";
import { kitLicense, licenseRuleLines } from "./license.ts";
import type { Manifest } from "./manifest.ts";
import { applyTokens, tokensFor } from "./tokens.ts";

/**
 * Managed content: the parts of scaffold files the kit keeps rewriting.
 *
 * - Text: lines between a line containing `kit:begin <id>` and one containing `kit:end <id>` (any comment syntax,
 *   e.g. `<!-- kit:begin rules -->`). Everything outside the markers belongs to the product.
 * - JSON: dotted key paths listed per file in `.kit/managed.json` (e.g. `scripts.gate:fast`). Other keys belong to
 *   the product.
 * - Seeds: files copied from the template only when the repo has none (e.g. `bunfig.toml`, `renovate.json`); the repo
 *   owns them afterwards.
 * - JSON defaults: dotted key paths set only when the repo's file lacks them; the product's own value is never replaced.
 *   `trustedDependencies` is derived, not copied: the installed packages whose lifecycle scripts bun runs today
 *   (bun's built-in trust list), so writing the key never stops a script the product relies on (a native addon's
 *   build). Without an install (no node_modules) the key is left out and reported `missing`.
 *
 * The list of managed files lives in `host/templates/<kind>/.kit/managed.json`; the content comes from the template file
 * at the same path.
 */
export interface ManagedList {
  blocks: string[];
  json: Record<string, string[]>;
  seed?: string[];
  jsonDefaults?: Record<string, string[]>;
  /** Product-only: `<file>:<block id or key>` entries the kit must leave alone (e.g. `package.json:packageManager`). */
  skip?: string[];
}

export interface ManagedItem {
  file: string;
  kind: "block" | "key";
  id: string;
  /** `missing`: the product file or its markers are gone; an agent decides what to do. */
  state: "updated" | "unchanged" | "missing";
}

const MARKER = /kit:(begin|end) ([A-Za-z0-9._-]+)/;

/** Block id -> the lines between its markers. */
export function extractBlocks(text: string): Map<string, string[]> {
  const blocks = new Map<string, string[]>();
  let open: { id: string; lines: string[] } | null = null;
  for (const line of text.split("\n")) {
    const marker = MARKER.exec(line);
    if (marker?.[1] === "begin" && !open) open = { id: marker[2] ?? "", lines: [] };
    else if (marker?.[1] === "end" && open && marker[2] === open.id) {
      blocks.set(open.id, open.lines);
      open = null;
    } else if (open) open.lines.push(line);
  }
  return blocks;
}

/** Replaces the body of block `id` in `text`. Returns null when the markers are not there. */
export function replaceBlock(text: string, id: string, body: string[]): string | null {
  const lines = text.split("\n");
  const begin = lines.findIndex((line) => MARKER.exec(line)?.[1] === "begin" && MARKER.exec(line)?.[2] === id);
  const end = lines.findIndex(
    (line, i) => i > begin && MARKER.exec(line)?.[1] === "end" && MARKER.exec(line)?.[2] === id,
  );
  if (begin < 0 || end < 0) return null;
  return [...lines.slice(0, begin + 1), ...body, ...lines.slice(end)].join("\n");
}

type Json = Record<string, unknown>;

function getPath(value: Json, path: string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Json)[key];
  }
  return current;
}

function setPath(value: Json, path: string[], next: unknown): void {
  let current = value;
  for (const key of path.slice(0, -1)) {
    if (typeof current[key] !== "object" || current[key] === null) current[key] = {};
    current = current[key] as Json;
  }
  current[path.at(-1) ?? ""] = next;
}

export function templateDir(kit: Kit, manifest: Manifest): string {
  return join(templatesDir(kit.root), manifest.kind === "platform" ? "platform" : "product");
}

/** Compares (and with `write`, rewrites) every managed block and key against the kit's templates. */
export function syncManaged(kit: Kit, root: string, manifest: Manifest, write: boolean): ManagedItem[] {
  const dir = templateDir(kit, manifest);
  const list = tryReadJson<ManagedList>(join(dir, ".kit", "managed.json")) ?? { blocks: [], json: {} };
  const tokens = tokensFor(manifest.product, manifest.kit.vendor);
  const skip = new Set(tryReadJson<ManagedList>(join(root, ".kit", "managed.json"))?.skip ?? []);
  const items: ManagedItem[] = [];
  // Empty unless the kit configures a licence and the repo holds a licence file.
  const licenseLines = licenseRuleLines(root, kitLicense(kit.root) ?? manifest.kit.license);

  for (const file of list.blocks) {
    const source = readText(join(dir, file));
    if (source === null) continue;
    let target = readText(join(root, file));
    let dirty = false;
    for (const [id, lines] of extractBlocks(applyTokens(source, tokens))) {
      // Filled from the platform repo (company.ts), not from the kit template.
      if (id === "company" || skip.has(`${file}:${id}`)) continue;
      const body = file === "AGENTS.md" && id === "rules" ? [...lines, ...licenseLines] : lines;
      const current = target === null ? undefined : extractBlocks(target).get(id);
      if (target === null || current === undefined) {
        items.push({ file, kind: "block", id, state: "missing" });
        continue;
      }
      const same = current.join("\n") === body.join("\n");
      items.push({ file, kind: "block", id, state: same ? "unchanged" : "updated" });
      if (same) continue;
      target = replaceBlock(target, id, body) ?? target;
      dirty = true;
    }
    if (write && dirty && target !== null) writeText(join(root, file), target);
  }

  for (const [file, keys] of Object.entries(list.json)) {
    const sourceText = readText(join(dir, file));
    if (sourceText === null) continue;
    const source = JSON.parse(applyTokens(sourceText, tokens)) as Json;
    const target = existsSync(join(root, file)) ? tryReadJson<Json>(join(root, file)) : null;
    let dirty = false;
    for (const key of keys) {
      const path = key.split(".");
      const wanted = getPath(source, path);
      if (wanted === undefined || skip.has(`${file}:${key}`)) continue;
      if (!target) {
        items.push({ file, kind: "key", id: key, state: "missing" });
        continue;
      }
      const same = JSON.stringify(getPath(target, path)) === JSON.stringify(wanted);
      items.push({ file, kind: "key", id: key, state: same ? "unchanged" : "updated" });
      if (same) continue;
      setPath(target, path, wanted);
      dirty = true;
    }
    if (write && dirty && target) writeJson(join(root, file), target);
  }

  for (const file of list.seed ?? []) {
    const source = readText(join(dir, file));
    if (source === null || skip.has(`${file}:seed`)) continue;
    const present = existsSync(join(root, file));
    items.push({ file, kind: "block", id: "seed", state: present ? "unchanged" : "updated" });
    if (write && !present) writeText(join(root, file), applyTokens(source, tokens));
  }

  for (const [file, keys] of Object.entries(list.jsonDefaults ?? {})) {
    const sourceText = readText(join(dir, file));
    const target = existsSync(join(root, file)) ? tryReadJson<Json>(join(root, file)) : null;
    if (sourceText === null || !target) continue;
    const source = JSON.parse(applyTokens(sourceText, tokens)) as Json;
    let dirty = false;
    for (const key of keys) {
      const path = key.split(".");
      let wanted = getPath(source, path);
      if (wanted === undefined || skip.has(`${file}:${key}`)) continue;
      const present = getPath(target, path) !== undefined;
      if (!present && file === "package.json" && key === "trustedDependencies") {
        const trusted = trustedToday(root);
        if (trusted === null) {
          items.push({ file, kind: "key", id: key, state: "missing" });
          continue;
        }
        wanted = trusted;
      }
      items.push({ file, kind: "key", id: key, state: present ? "unchanged" : "updated" });
      if (present) continue;
      setPath(target, path, wanted);
      dirty = true;
    }
    if (write && dirty) writeJson(join(root, file), target);
  }
  return items;
}

const LIFECYCLE = ["preinstall", "install", "postinstall", "prepare"];

/** Installed packages (node_modules, nested too) that declare a lifecycle script, by package name. */
export function withScripts(root: string): Set<string> {
  const names = new Set<string>();
  const walk = (dir: string, depth: number) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.startsWith(".")) continue;
      const pkgs = entry.startsWith("@") ? readdirSafe(join(dir, entry)).map((n) => join(entry, n)) : [entry];
      for (const name of pkgs) {
        const pkg = tryReadJson<{ name?: string; scripts?: Record<string, string> }>(join(dir, name, "package.json"));
        if (pkg && LIFECYCLE.some((s) => pkg.scripts?.[s])) names.add(pkg.name ?? name);
        if (depth < 4) walk(join(dir, name, "node_modules"), depth + 1);
      }
    }
  };
  walk(join(root, "node_modules"), 0);
  return names;
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Names from `bun pm untrusted` output (`./node_modules/a/node_modules/@s/b @1.2.3`). Pure. */
export function untrustedNames(out: string): Set<string> {
  const names = new Set<string>();
  for (const line of out.split("\n")) {
    const m = /node_modules\/((?:@[^/\s]+\/)?[^/\s@]+)\s+@/.exec(line.trim());
    if (m?.[1]) names.add(m[1]);
  }
  return names;
}

/**
 * What a new `trustedDependencies` list must hold so bun keeps running every lifecycle script it runs today: the
 * installed packages with a script minus the ones `bun pm untrusted` reports as blocked. null = cannot tell (no
 * node_modules, or bun failed): the caller writes nothing. `run` is injectable for tests.
 */
export function trustedToday(
  root: string,
  run: (root: string) => string | null = (r) => {
    const p = spawnSync("bun", ["pm", "untrusted"], { cwd: r, encoding: "utf8", timeout: 60_000 });
    return p.status === 0 ? `${p.stdout ?? ""}` : null;
  },
): string[] | null {
  if (!existsSync(join(root, "node_modules"))) return null;
  const scripted = withScripts(root);
  if (scripted.size === 0) return [];
  const out = run(root);
  if (out === null) return null;
  const blocked = untrustedNames(out);
  return [...scripted].filter((n) => !blocked.has(n)).sort();
}
