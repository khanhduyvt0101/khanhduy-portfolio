import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { listFiles, matchesAny } from "../../../gates/src/index.ts";
import { pairs, str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { copyFile, hashFile, readText, tryReadJson, walk, writeText } from "../fsx.ts";
import { packCopyPath } from "../install.ts";
import { type Kit, loadPack, moduleFiles, type Pack, PSEUDO_MODULES, resolveKit } from "../kitsource.ts";
import { packsDir } from "../lanes.ts";
import { findRoot, ID_PATTERN, loadManifest, MANIFEST_PATH, type Manifest, saveManifest } from "../manifest.ts";
import { KitError, ok, type Result } from "../result.ts";
import {
  type Deviation,
  deployWithoutRollout,
  hasWorkerConfig,
  healthWithoutVersion,
  repoDeviations,
} from "./adopt-checks.ts";
import { newManifest, productFromFlags } from "./init.ts";

/** Where a pack package lives in this repo: the default path, else a directory with the package's name (or its plural). */
function locate(root: string, key: string, fallback: string): string | null {
  const candidates = [fallback, `packages/${key}`, `apps/${key}`, key, `packages/${key}s`, `apps/${key}s`];
  return candidates.find((dir) => existsSync(join(root, dir))) ?? null;
}

function adoptPack(root: string, pack: Pack, overrides: Record<string, string>, deviations: Deviation[]) {
  const paths: Record<string, string> = {};
  for (const [key, spec] of Object.entries(pack.packages)) {
    const path = overrides[`${pack.id}.${key}`] ?? locate(root, key, spec.default);
    if (!path) {
      deviations.push({
        kind: "unmapped-package",
        detail: `${pack.id}.${key}: no directory found (kit default ${spec.default}); pass --map ${pack.id}.${key}=<dir>`,
      });
      continue;
    }
    paths[key] = path;
    if (path !== spec.default)
      deviations.push({
        kind: "package-path",
        path,
        detail: `${pack.id}.${key} lives in ${path} (kit default ${spec.default})`,
      });
  }
  return paths;
}

/**
 * Pack gate steps this repo cannot run as they are: the package script or file the step calls does not exist, or the
 * step falls back to a `tsc` command in a package without a `tsconfig.json`. Steps of an unmapped package are left to
 * the `unmapped-package` deviation.
 */
export function stepDeviations(root: string, pack: Pack, paths: Record<string, string>, deviations: Deviation[]): void {
  const fill = (text: string) => text.replace(/\{([A-Za-z0-9_-]+)\}/g, (whole, key: string) => paths[key] ?? whole);
  const broken = new Set<string>();
  const contract = new Set<string>();
  const fallback = new Set<string>();
  for (const step of Object.values(pack.gates).flat()) {
    const cwd = fill(step.cwd ?? ".");
    // a step of the pack's shape without some packages (`without`) never runs while one of them is mapped
    if (/\{[A-Za-z0-9_-]+\}/.test(cwd) || (step.without ?? []).some((key) => paths[key])) continue;
    const [, script, bunFile] = /^bun (?:run ([\w:.-]+)|(\S+\.ts))/.exec(step.run) ?? [];
    // A step that runs a script file directly (`scripts/unit.sh --contract`): native packs use shell scripts.
    const file = bunFile ?? /^((?:\.\/)?[\w{}.-]+\/\S+\.(?:sh|py|ts|mjs|js))(?:\s|$)/.exec(step.run)?.[1];
    const scripts = tryReadJson<{ scripts?: Record<string, string> }>(join(root, cwd, "package.json"))?.scripts ?? {};
    // A fallback runs where its own needs are there: a tsconfig.json for `tsc`, the file for `bun <file>.ts`.
    const fallbackFile = step.fallback ? /^bun (\S+\.ts)(?:\s|$)/.exec(step.fallback)?.[1] : undefined;
    const fallbackRuns =
      step.fallback &&
      (!/\btsc\b/.test(step.fallback) || existsSync(join(root, cwd, "tsconfig.json"))) &&
      (!fallbackFile || existsSync(join(root, cwd, fill(fallbackFile))));
    if (script && !scripts[script] && fallbackRuns)
      fallback.add(`${cwd} (no \`${script}\`: runs \`${step.fallback}\`)`);
    else if ((script && !scripts[script]) || (file && !existsSync(join(root, cwd, fill(file)))))
      broken.add(`${pack.id}:${step.id} (\`${step.run}\` in ${cwd})`);
    else if (file) {
      // The product's own script with another contract (`release.sh <version> <build>` read `--dry-run` as a version).
      const text = readText(join(root, cwd, fill(file))) ?? "";
      const unhandled = [...step.run.matchAll(/\s(--[\w-]+)/g)].map((m) => m[1] ?? "").filter((f) => !text.includes(f));
      if (unhandled.length)
        contract.add(`${pack.id}:${step.id} (${fill(file)} in ${cwd} never reads ${unhandled.join(", ")})`);
    }
  }
  if (fallback.size)
    deviations.push({
      kind: "pack-step-fallback",
      detail: `${[...fallback].join(", ")}: the pack step uses its fallback; add the script to the package to run your own`,
    });
  if (broken.size)
    deviations.push({
      kind: "pack-step-unrunnable",
      detail: `${[...broken].join(", ")}: add the script, or list the step in gates.disable of kit.config.ts and declare your own`,
    });
  if (contract.size)
    deviations.push({
      kind: "pack-step-unrunnable",
      detail: `${[...contract].join(", ")}: the pack step passes that mode; give the script that mode as the pack README describes (do not disable the step)`,
    });
}

/** Records the core modules already present, with the kit's hashes as the baseline. */
function adoptModules(kit: Kit, root: string, manifest: Manifest, deviations: Deviation[]): void {
  for (const id of kit.modules) {
    const files = moduleFiles(kit, id);
    if (!files.some((file) => existsSync(join(root, file.rel)))) continue;
    const hashes: Record<string, string> = {};
    for (const file of files) {
      const expected = hashFile(file.abs) ?? "";
      hashes[file.rel] = expected;
      const current = hashFile(join(root, file.rel));
      if (current === null)
        deviations.push({ kind: "core-deleted", path: file.rel, detail: "kit file is missing here" });
      else if (current !== expected)
        deviations.push({ kind: "core-customized", path: file.rel, detail: "differs from the kit" });
    }
    if (!PSEUDO_MODULES[id] && !kit.installable[id]) {
      const known = new Set(files.map((file) => file.rel));
      for (const extra of walk(join(root, "kit/core", id))
        .map((f) => `kit/core/${id}/${f}`)
        // A nested module (`watch/js` inside `watch`) owns its own files: they are not extras of the parent.
        .filter(
          (f) => !known.has(f) && !kit.modules.some((m) => m.startsWith(`${id}/`) && f.startsWith(`kit/core/${m}/`)),
        ))
        deviations.push({ kind: "core-extra", path: extra, detail: "not part of the kit module" });
    }
    manifest.modules[id] = { version: kit.version, files: hashes };
  }
}

export function rootDeviations(root: string, deviations: Deviation[]): void {
  for (const file of ["AGENTS.md", "kit.config.ts", ".rgignore"])
    if (!existsSync(join(root, file)))
      deviations.push({ kind: "missing-file", path: file, detail: "expected by the kit" });
  const agents = readText(join(root, "AGENTS.md"));
  if (agents !== null && !agents.includes("kit:begin rules"))
    deviations.push({ kind: "missing-block", path: "AGENTS.md", detail: "no managed block `rules`" });
}

/** `kit adopt [platform <id>]`: write the manifest for a repo that already exists. Never edits existing files. */
export async function adopt(ctx: Ctx): Promise<Result> {
  const root = findRoot(ctx.args, false);
  const onlyPack = ctx.args.positionals[0] === "platform" ? ctx.args.positionals[1] : undefined;
  if (ctx.args.positionals.length && !onlyPack) throw new KitError("usage: kit adopt [platform <id>]");
  const existing = existsSync(join(root, MANIFEST_PATH)) ? loadManifest(root) : null;
  if (existing && !onlyPack)
    throw new KitError("this repo already has a manifest", 1, {}, [
      "kit doctor --json",
      "kit adopt platform <id> --json",
    ]);

  const kit = resolveKit(ctx.args, root, existing, existing?.kit.version);
  const packageName = tryReadJson<{ name?: string }>(join(root, "package.json"))?.name?.replace(/^@[^/]+\//, "");
  const id = str(ctx.args, "id") ?? existing?.product.id ?? packageName ?? basename(root);
  if (!ID_PATTERN.test(id))
    throw new KitError(`"${id}" is not a valid id; pass --id (lowercase letters, digits, dashes)`);
  const manifest = existing ?? newManifest(ctx, kit, productFromFlags(ctx, id), "product");

  const deviations: Deviation[] = [];
  const files = listFiles(root);
  const overrides = pairs(str(ctx.args, "map"));
  // A pack is present when a file matches its `detect.files` (and holds `detect.contains`, when given).
  const present = ({ detect }: Pack) =>
    files.some(
      (file) =>
        matchesAny(file, detect?.files ?? []) &&
        (!detect?.contains || (readText(join(root, file)) ?? "").includes(detect.contains)),
    );
  const found = onlyPack ? [onlyPack] : kit.packs.filter((packId) => present(loadPack(kit, packId)));
  // A pack detected only by a shared file (e.g. `deploy/**/compose.yaml`) with none of its packages in the repo is
  // not recorded: a platform without paths would give pack steps an unresolved `{key}` cwd. `kit adopt platform
  // <id> --map ...` records it when the package lives elsewhere.
  const detected: string[] = [];
  for (const packId of found) {
    const pack = loadPack(kit, packId);
    const paths = adoptPack(root, pack, overrides, deviations);
    if (!onlyPack && Object.keys(pack.packages).length && !Object.keys(paths).length) {
      deviations.push({
        kind: "pack-unmapped",
        detail: `${packId}: detected, but none of its packages exists; not recorded (if one lives elsewhere: kit adopt platform ${packId} --map ${packId}.<key>=<dir>)`,
      });
      continue;
    }
    detected.push(packId);
    manifest.platforms[packId] = { version: kit.version, paths };
    if (!ctx.dryRun) copyFile(join(packsDir(kit.root), packId, "pack.json"), join(root, packCopyPath(packId)));
    stepDeviations(root, pack, manifest.platforms[packId]?.paths ?? {}, deviations);
  }
  // Workspace packages no pack covers stay the product's own: their checks go into kit.config.ts gates.
  const mapped = new Set(Object.values(manifest.platforms).flatMap((platform) => Object.values(platform.paths)));
  // A SwiftPM package of its own (Package.swift, no Xcode app project): no pack's app steps (archive, sign,
  // release) fit it, so it gets its own build and test steps.
  const swiftPackages = files
    .flatMap((file) => /^((?:packages|apps|services)\/[^/]+)\/Package\.swift$/.exec(file)?.[1] ?? [])
    .filter((dir) => !mapped.has(dir) && !onlyPack);
  for (const dir of swiftPackages)
    deviations.push({
      kind: "swift-package",
      path: dir,
      detail: `Swift package (SwiftPM, not an Xcode app): the mac pack's app steps (scripts/archive.sh, release) do not apply; add gate steps in kit.config.ts with cwd "${dir}" and host "macos": \`swift build\` (fast) and \`swift test\` (full)`,
    });
  const own = files
    .flatMap((file) => /^((?:packages|apps|services)\/[^/]+)\/package\.json$/.exec(file)?.[1] ?? [])
    .filter((dir) => !mapped.has(dir) && !swiftPackages.includes(dir));
  if (own.length && !onlyPack)
    deviations.push({
      kind: "no-pack",
      detail: `${own.join(", ")}: covered by no pack; add their checks to gates in kit.config.ts (example for an SPA client: kit/core/gates/README.md)`,
    });
  adoptModules(kit, root, manifest, deviations);
  for (const packId of detected) {
    const missing = (loadPack(kit, packId).requires?.modules ?? []).filter((moduleId) => !manifest.modules[moduleId]);
    if (missing.length)
      deviations.push({ kind: "missing-module", detail: `${packId} expects under kit/core: ${missing.join(", ")}` });
  }
  // The kit's gradual rollout and its health contract: warnings, never blockers.
  // Also for a Worker no pack covers (e.g. services/<name>/wrangler.jsonc): its deploy is still a production deploy.
  if (detected.includes("web") || hasWorkerConfig(files))
    deviations.push(...deployWithoutRollout(root, files), ...healthWithoutVersion(root, files));
  else if (detected.includes("discord")) deviations.push(...deployWithoutRollout(root, files));
  if (!existing) rootDeviations(root, deviations);
  const facts = existing ? {} : repoDeviations(root, files, deviations);

  const notes = join(root, ".kit", "customizations.md");
  if (!ctx.dryRun) {
    saveManifest(root, manifest);
    if (!existsSync(notes)) {
      const lines = deviations.map(
        (d) => `- ${d.kind}${d.path ? ` \`${d.path}\`` : ""}: ${d.detail} (recorded by kit adopt)`,
      );
      writeText(
        notes,
        `# Customizations\n\nOne line per deviation from the kit: what differs and why.\n\n${lines.join("\n")}\n`,
      );
    }
  }
  return ok(
    {
      dir: root,
      product: manifest.product,
      kit: manifest.kit.version,
      platforms: manifest.platforms,
      detected,
      swiftPackages,
      modules: Object.keys(manifest.modules).sort(),
      deviations,
      facts,
      dryRun: ctx.dryRun,
    },
    `adopted ${id}: ${detected.length} platforms (${detected.join(", ") || "none detected"}), ${Object.keys(manifest.modules).length} core modules, ${deviations.length} deviations`,
    ["kit add modules --dry-run --json", "kit doctor --json", "kit map"],
  );
}
