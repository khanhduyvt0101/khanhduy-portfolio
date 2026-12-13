import { existsSync } from "node:fs";
import { join } from "node:path";
import { copyFile, hashFile, isEmptyDir, tryReadJson } from "./fsx.ts";
import { type Kit, loadPack, moduleFiles, type Pack } from "./kitsource.ts";
import type { Manifest } from "./manifest.ts";
import { KitError } from "./result.ts";
import { copyTemplate, tokensFor } from "./tokens.ts";

/** Copies a core module into the repo and records the hash of every file. Core files are copied byte for byte. */
export function installModule(kit: Kit, id: string, root: string, manifest: Manifest, dryRun: boolean): number {
  if (!kit.modules.includes(id)) throw new KitError(`unknown core module "${id}"`, 1, { available: kit.modules });
  const files: Record<string, string> = {};
  for (const { rel, abs } of moduleFiles(kit, id)) {
    files[rel] = hashFile(abs) ?? "";
    if (!dryRun) copyFile(abs, join(root, rel));
  }
  manifest.modules[id] = { version: kit.version, files };
  return Object.keys(files).length;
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

  const tokens = tokensFor(manifest.product);
  const paths: Record<string, string> = {};
  for (const [key, spec] of Object.entries(pack.packages)) paths[key] = overrides[key] ?? spec.default;
  const taken = Object.values(paths).filter((path) => !isEmptyDir(join(root, path)));
  if (taken.length)
    throw new KitError(`${taken.join(", ")} already exists; adopt it instead of installing over it`, 1, { taken }, [
      `kit adopt platform ${id} --json`,
    ]);

  const written: string[] = [];
  const packDir = join(kit.root, "platforms", id);
  for (const [key, path] of Object.entries(paths)) {
    const copied = copyTemplate(join(packDir, "template", key), join(root, path), tokens, dryRun);
    written.push(...copied.written.map((file) => `${path}/${file}`));
    const notes = join(packDir, "AGENTS.md");
    if (existsSync(notes) && !copied.written.includes("AGENTS.md")) {
      if (!dryRun) copyFile(notes, join(root, path, "AGENTS.md"));
      written.push(`${path}/AGENTS.md`);
    }
  }

  const modulesAdded: string[] = [];
  for (const moduleId of pack.requires?.modules ?? []) {
    if (manifest.modules[moduleId]) continue;
    installModule(kit, moduleId, root, manifest, dryRun);
    modulesAdded.push(moduleId);
  }
  if (!dryRun) copyFile(join(packDir, "pack.json"), join(root, packCopyPath(id)));
  manifest.platforms[id] = { version: pack.version, paths };
  return { pack, paths, written, modulesAdded };
}
