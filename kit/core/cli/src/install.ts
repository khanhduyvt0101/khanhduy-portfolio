import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import { copyFile, hashFile, isEmptyDir, tryReadJson, writeJson, writeText } from "./fsx.ts";
import { type Kit, layerTemplate, loadPack, type Pack, type PackShape, packLayers } from "./kitsource.ts";
import { isLinked, packsDir, templatesDir } from "./lanes.ts";
import type { Manifest } from "./manifest.ts";
import { KitError } from "./result.ts";
import { moduleRunnerImports, vendoredFiles } from "./thin.ts";
import { applyTokens, copyTemplate, type Tokens, tokensFor } from "./tokens.ts";

/** Copies a core module into the repo and records the hash of every file. Core files are copied byte for byte. */
export function installModule(kit: Kit, id: string, root: string, manifest: Manifest, dryRun: boolean): number {
  if (!kit.modules.includes(id)) throw new KitError(`unknown core module "${id}"`, 1, { available: kit.modules });
  const files: Record<string, string> = {};
  // thin vendoring: a module whose code imports the runner or CLI cannot be installed (they are not in the repo)
  if (manifest.kit.vendor === "sdk" && !isLinked(manifest.kit.vendor, id)) {
    const bad = moduleRunnerImports(kit, id);
    if (bad.length)
      throw new KitError(
        `module "${id}" imports the Kit runner/CLI, which thin vendoring does not copy: ${bad.join(", ")}`,
        1,
      );
  }
  // thin vendoring: a linked module installs only stubs at its entry points (the pinned revision provides the code)
  // every package entry point: templates installed with it may import any (kit update leaves out unused ones later)
  for (const { rel, abs } of vendoredFiles(kit, id, manifest.kit.vendor, undefined, manifest.kit.fromPin)) {
    files[rel] = hashFile(abs) ?? "";
    if (!dryRun) copyFile(abs, join(root, rel));
  }
  manifest.modules[id] = { version: kit.version, files };
  return Object.keys(files).length;
}

/** Copies the files of an installed module's thin copy (all entry points) that are not in the repo, recorded. */
export function restoreEntries(kit: Kit, id: string, root: string, manifest: Manifest, dryRun: boolean): void {
  const files = manifest.modules[id]?.files;
  if (!files) return;
  for (const { rel, abs } of vendoredFiles(kit, id, manifest.kit.vendor, undefined, manifest.kit.fromPin)) {
    if (files[rel] !== undefined || existsSync(join(root, rel))) continue;
    files[rel] = hashFile(abs) ?? "";
    if (!dryRun) copyFile(abs, join(root, rel));
  }
}

/** The copy of pack.json a product keeps so gates and doctor work without the kit checkout. */
export const packCopyPath = (id: string) => `.kit/packs/${id}/pack.json`;

export function installedPacks(root: string, manifest: Manifest): Pack[] {
  return Object.keys(manifest.platforms)
    .sort()
    .flatMap((id) => tryReadJson<Pack>(join(root, packCopyPath(id))) ?? []);
}

export interface PackInstall {
  pack: Pack;
  paths: Record<string, string>;
  written: string[];
  modulesAdded: string[];
}

/** Installs a pack, or adds explicitly selected packages to an installed pack without reshaping existing packages. */
export function installPack(
  kit: Kit,
  id: string,
  root: string,
  manifest: Manifest,
  overrides: Record<string, string>,
  dryRun: boolean,
  only?: string[],
): PackInstall {
  const pack = loadPack(kit, id);
  const existing = manifest.platforms[id]?.paths;
  if (existing && !only)
    throw new KitError(`platform "${id}" is already installed; use --packages to add missing packages`, 1, {
      paths: existing,
    });
  const unknown = Object.keys(overrides).filter((key) => !pack.packages[key]);
  if (unknown.length)
    throw new KitError(`pack "${id}" has no package "${unknown[0]}"`, 1, { packages: Object.keys(pack.packages) });

  const missingPacks = (pack.requires?.packs ?? []).filter((need) => {
    const [packId = "", key] = need.split(":");
    const installed = manifest.platforms[packId];
    return !installed || (key !== undefined && !installed.paths[key]);
  });
  if (missingPacks.length)
    throw new KitError(`pack "${id}" needs ${missingPacks.join(", ")} installed first`, 1, { missing: missingPacks }, [
      ...new Set(missingPacks.map((need) => `kit add platform ${need.split(":")[0]} --json`)),
    ]);
  const layers = packLayers(pack);
  const unknownLayer = Object.values(layers).find((layer) => !existsSync(layerTemplate(kit, layer)));
  if (unknownLayer) throw new KitError(`pack "${id}" extends unknown layer "${unknownLayer}"`, 1);

  const tokens = tokensFor(manifest.product);
  const keys = selectPackages(pack, only);
  const added: Record<string, string> = {};
  for (const [key, spec] of Object.entries(pack.packages))
    if (keys.includes(key) && !existing?.[key]) added[key] = overrides[key] ?? spec.default;
  const paths = { ...existing, ...added };
  if (existing) {
    if (!Object.keys(added).length)
      throw new KitError(`platform "${id}" already has the selected packages`, 1, { paths: existing });
    for (const key of Object.keys(overrides))
      if (!added[key]) throw new KitError(`--path ${key} can only set the path of a newly added package`, 1);
    const newPaths = Object.values(added).map((path) => join(root, path));
    const installedPaths = Object.values(manifest.platforms).flatMap(({ paths }) =>
      Object.values(paths).map((path) => join(root, path)),
    );
    for (const [i, path] of newPaths.entries())
      if (
        [...installedPaths, ...newPaths.slice(0, i)].some(
          (other) => path === other || path.startsWith(`${other}${sep}`) || other.startsWith(`${path}${sep}`),
        )
      )
        throw new KitError(`new package path ${path} overlaps another package`, 1);
  }
  const taken = Object.values(added).filter((path) => !isEmptyDir(join(root, path)));
  if (taken.length)
    throw new KitError(`${taken.join(", ")} already exists; adopt it instead of installing over it`, 1, { taken }, [
      `kit adopt platform ${id} --json`,
    ]);

  const written: string[] = [];
  const packDir = join(packsDir(kit.root), id);
  // A package left out (`--packages`) may change the others: the pack's shape for it (`without`) lays its own files
  // in first, then copies, drops and edits template files (`changes.json`).
  const shapes = packShapes(kit, pack, paths);
  if (existing) {
    const removed = packShapes(kit, pack, existing).filter(
      (before) => !shapes.some((after) => before.dir === after.dir),
    );
    for (const key of Object.keys(existing))
      if (removed.some((shape) => shape.changes[key] || existsSync(join(shape.dir, key))))
        throw new KitError(`adding packages to "${id}" would change the installed package template for "${key}"`, 1);
  }
  for (const [key, path] of Object.entries(added)) {
    const own = shapes.flatMap((shape) =>
      existsSync(join(shape.dir, key))
        ? copyTemplate(join(shape.dir, key), join(root, path), tokens, dryRun).written
        : [],
    );
    // the pack's own template, then its layer fills the rest: a file in both is the pack's (copyTemplate keeps it)
    const copied = copyTemplate(join(packDir, "template", key), join(root, path), tokens, dryRun);
    const layer = layers[key];
    const base = layer ? copyTemplate(layerTemplate(kit, layer), join(root, path), tokens, dryRun).written : [];
    const files = new Set([...own, ...copied.written, ...base]);
    for (const shape of shapes) shapePackage(packDir, shape, key, join(root, path), tokens, dryRun, files);
    written.push(...[...files].map((file) => `${path}/${file}`));
    const notes = join(packDir, "AGENTS.md");
    if (existsSync(notes) && !copied.written.includes("AGENTS.md")) {
      if (!dryRun) copyFile(notes, join(root, path, "AGENTS.md"));
      written.push(`${path}/AGENTS.md`);
    }
  }

  if (!dryRun) addCatalogEntries(kit, root, written);

  const modulesAdded: string[] = [];
  for (const moduleId of pack.requires?.modules ?? []) {
    if (manifest.modules[moduleId]) {
      // thin vendoring: a module installed before may lack entry points this pack's templates import (left out as
      // unused): every missing one comes back, files already present are never touched
      if (manifest.kit.vendor === "sdk" && kit.modules.includes(moduleId))
        restoreEntries(kit, moduleId, root, manifest, dryRun);
      continue;
    }
    installModule(kit, moduleId, root, manifest, dryRun);
    modulesAdded.push(moduleId);
  }
  if (!dryRun) copyFile(join(packDir, "pack.json"), join(root, packCopyPath(id)));
  manifest.platforms[id] = { version: kit.version, paths };
  return { pack, paths, written, modulesAdded };
}

/**
 * The package keys to install: all of the pack's, or `only` plus every key those need (`packages.<key>.needs`).
 * An unknown key fails; the pack's order is kept.
 */
export function selectPackages(pack: Pack, only?: string[]): string[] {
  const all = Object.keys(pack.packages);
  if (!only) return all;
  const unknown = only.filter((key) => !pack.packages[key]);
  if (unknown.length) throw new KitError(`pack "${pack.id}" has no package "${unknown[0]}"`, 1, { packages: all });
  const wanted = new Set<string>();
  const add = (key: string) => {
    if (wanted.has(key)) return;
    wanted.add(key);
    for (const need of pack.packages[key]?.needs ?? []) add(need);
  };
  for (const key of only) add(key);
  return all.filter((key) => wanted.has(key));
}

/** True when an item (gate step, human step) applies: every key of `packages` is installed and none of `without`. */
export function appliesTo(item: { packages?: string[]; without?: string[] }, paths: Record<string, string>): boolean {
  return (item.packages ?? []).every((key) => paths[key]) && !(item.without ?? []).some((key) => paths[key]);
}

/** The human steps of a pack that apply to the installed packages (without the `packages` / `without` conditions). */
export const packHuman = (pack: Pack, paths: Record<string, string>) =>
  (pack.human ?? []).filter((item) => appliesTo(item, paths)).map(({ packages: _p, without: _w, ...item }) => item);

interface Shape {
  dir: string;
  changes: Record<string, PackShape>;
}

/** The shapes (`without.<key>`) of the packages this install leaves out. */
function packShapes(kit: Kit, pack: Pack, paths: Record<string, string>): Shape[] {
  return Object.entries(pack.without ?? {})
    .filter(([key]) => pack.packages[key] && !paths[key])
    .map(([, name]) => {
      const dir = join(packsDir(kit.root), pack.id, name);
      if (!existsSync(dir)) throw new KitError(`pack "${pack.id}": shape directory ${name} is missing`, 1);
      return { dir, changes: tryReadJson<Record<string, PackShape>>(join(dir, "changes.json")) ?? {} };
    });
}

/**
 * Applies a shape's `changes.json` to one package: `from` copies another package's template directory in (files
 * already there are kept), `drop` removes template files, `edit` replaces text in template files (every `find` must
 * match: a template change that breaks an edit fails the install, never ships a half-changed file), `merge` merges
 * objects into JSON template files (`null` removes a key; dependency maps stay sorted).
 */
function shapePackage(
  packDir: string,
  shape: Shape,
  key: string,
  dest: string,
  tokens: Tokens,
  dryRun: boolean,
  files: Set<string>,
): void {
  const change = shape.changes[key];
  if (!change) return;
  for (const [to, from] of Object.entries(change.from ?? {}))
    for (const file of copyTemplate(join(packDir, "template", from), join(dest, to), tokens, dryRun).written)
      files.add(`${to}/${file}`);
  for (const file of change.drop ?? []) {
    if (!files.delete(file))
      throw new KitError(`pack shape ${shape.dir}: drop ${key}/${file} is not a template file`, 1);
    if (!dryRun) rmSync(join(dest, file), { force: true });
  }
  for (const [file, edits] of Object.entries(change.edit ?? {})) {
    const source = join(packDir, "template", key, file);
    if (!files.has(file) || !existsSync(source))
      throw new KitError(`pack shape ${shape.dir}: edit ${key}/${file} is not a template file`, 1);
    let text = applyTokens(readFileSync(source, "utf8"), tokens, file);
    for (const { find, replace } of edits) {
      const wanted = applyTokens(find, tokens, file);
      if (!text.includes(wanted))
        throw new KitError(`pack shape ${shape.dir}: ${key}/${file} no longer contains ${JSON.stringify(find)}`, 1);
      text = text.replace(wanted, applyTokens(replace, tokens, file));
    }
    if (!dryRun) writeText(join(dest, file), text);
  }
  for (const [file, patch] of Object.entries(change.merge ?? {})) {
    if (!files.has(file)) throw new KitError(`pack shape ${shape.dir}: merge ${key}/${file} is not a template file`, 1);
    if (dryRun) continue;
    const tokened = JSON.parse(applyTokens(JSON.stringify(patch), tokens, file)) as Record<string, unknown>;
    const merged = mergeJson(tryReadJson<Record<string, unknown>>(join(dest, file)) ?? {}, tokened);
    for (const field of ["dependencies", "devDependencies"]) {
      const deps = merged[field] as Record<string, unknown> | undefined;
      if (deps) merged[field] = Object.fromEntries(Object.entries(deps).sort(([a], [b]) => (a < b ? -1 : 1)));
    }
    // the template's layout (two spaces, expanded): the nearest biome.json of a package only extends the root's
    writeText(join(dest, file), `${JSON.stringify(merged, null, 2)}\n`);
  }
}

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `patch` merged into `base`: nested objects merge, `null` removes the key, anything else replaces. */
export function mergeJson(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else if (isPlain(value) && isPlain(out[key])) out[key] = mergeJson(out[key] as Record<string, unknown>, value);
    else out[key] = value;
  }
  return out;
}

/**
 * Pack package.json files take shared tool versions from the root Bun catalog (`"wrangler": "catalog:"`;
 * engineering.md 2.2): a template that names a catalog tool by range is rewritten to `catalog:` at install, and a
 * root that does not list a name yet gets it from the product template's catalog, so adding a pack to an older
 * product still installs. Existing catalog values are kept.
 */
function addCatalogEntries(kit: Kit, root: string, written: string[]): void {
  const rootPkgPath = join(root, "package.json");
  const rootPkg = tryReadJson<{ catalog?: Record<string, string> }>(rootPkgPath);
  const template = tryReadJson<{ catalog?: Record<string, string> }>(
    join(templatesDir(kit.root), "product", "package.json"),
  );
  if (!rootPkg || !template?.catalog) return;
  const wanted = new Set<string>();
  for (const file of written.filter((f) => f.endsWith("/package.json"))) {
    const pkg = tryReadJson<Record<string, Record<string, string> | undefined>>(join(root, file));
    if (!pkg) continue;
    let changed = false;
    for (const field of ["dependencies", "devDependencies"])
      for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
        // a shared tool the template names by range joins the root catalog: one version per product
        if (spec !== "catalog:" && template.catalog[name]) {
          (pkg[field] as Record<string, string>)[name] = "catalog:";
          changed = true;
        }
        if (spec === "catalog:" || template.catalog[name]) wanted.add(name);
      }
    if (changed) writeJson(join(root, file), pkg);
  }
  const missing = [...wanted].filter((name) => !rootPkg.catalog?.[name] && template.catalog?.[name]);
  if (!missing.length) return;
  rootPkg.catalog = {
    ...rootPkg.catalog,
    ...Object.fromEntries(missing.map((n) => [n, template.catalog?.[n] as string])),
  };
  writeJson(rootPkgPath, rootPkg);
}
