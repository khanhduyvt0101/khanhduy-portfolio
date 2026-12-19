import { existsSync } from "node:fs";
import { join } from "node:path";
import { copyFile, hashFile, isEmptyDir, tryReadJson, writeJson } from "./fsx.ts";
import { type Kit, layerTemplate, loadPack, type Pack, packLayers } from "./kitsource.ts";
import { isLinked, packsDir, templatesDir } from "./lanes.ts";
import type { Manifest } from "./manifest.ts";
import { KitError } from "./result.ts";
import { moduleRunnerImports, vendoredFiles } from "./thin.ts";
import { copyTemplate, tokensFor } from "./tokens.ts";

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

/** Installs a pack template into its package directories plus the core modules it requires. */
export function installPack(
  kit: Kit,
  id: string,
  root: string,
  manifest: Manifest,
  overrides: Record<string, string>,
  dryRun: boolean,
): PackInstall {
  const pack = loadPack(kit, id);
  if (manifest.platforms[id])
    throw new KitError(`platform "${id}" is already installed`, 1, { paths: manifest.platforms[id]?.paths });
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
  const paths: Record<string, string> = {};
  for (const [key, spec] of Object.entries(pack.packages)) paths[key] = overrides[key] ?? spec.default;
  const taken = Object.values(paths).filter((path) => !isEmptyDir(join(root, path)));
  if (taken.length)
    throw new KitError(`${taken.join(", ")} already exists; adopt it instead of installing over it`, 1, { taken }, [
      `kit adopt platform ${id} --json`,
    ]);

  const written: string[] = [];
  const packDir = join(packsDir(kit.root), id);
  for (const [key, path] of Object.entries(paths)) {
    // the pack's own template, then its layer fills the rest: a file in both is the pack's (copyTemplate keeps it)
    const copied = copyTemplate(join(packDir, "template", key), join(root, path), tokens, dryRun);
    const layer = layers[key];
    const base = layer ? copyTemplate(layerTemplate(kit, layer), join(root, path), tokens, dryRun).written : [];
    written.push(...[...new Set([...copied.written, ...base])].map((file) => `${path}/${file}`));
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
