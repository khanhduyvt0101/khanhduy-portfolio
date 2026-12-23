import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pairs, str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { kitFeedback } from "../feedback.ts";
import { copyFile, isEmptyDir, tryReadJson, writeText } from "../fsx.ts";
import { git, isRepo } from "../git.ts";
import { installModule, installPack, packHuman } from "../install.ts";
import { type Kit, loadPack, moduleFiles, resolveKit, SOURCE_NOTE, selfKitRoot, serviceModule } from "../kitsource.ts";
import { isLinked, templatesDir } from "../lanes.ts";
import { kitLatestReleaseUrl, kitUpstream } from "../latest-release.ts";
import { rememberLicenceOrigin } from "../licence-trust.ts";
import { kitLicense, LICENSE_FILE, requireLicense } from "../license.ts";
import { syncManaged } from "../managed.ts";
import { findRoot, ID_PATTERN, loadManifest, type Manifest, type ProductInfo, saveManifest } from "../manifest.ts";
import { KitError, ok, type Result } from "../result.ts";
import { writeSeedLock } from "../seed-lock.ts";
import { errorCode, kitTelemetry, sendTelemetry } from "../telemetry.ts";
import { moduleRunnerImports } from "../thin.ts";
import { copyTemplate, tokensFor } from "../tokens.ts";
import { kitIncludedToolKeys } from "../tools/keys.ts";
import { askOnInstall } from "./telemetry.ts";

/** Where updates come from: `--upstream`, else kit.json `upstream`, else the kit checkout's origin, else the checkout. */
export function upstreamOf(ctx: Ctx, kit: Kit): string {
  const named = str(ctx.args, "upstream") ?? kitUpstream(kit.root);
  if (named) return named;
  const origin = git(["remote", "get-url", "origin"], kit.root);
  return origin.ok && origin.out ? origin.out : kit.root;
}

/**
 * `--company` may be the display name ("Acme Labs"): ids (fleet.json `company`, kit.company.ts `id`, the platform
 * repo id) take its slug, which the fleet schema requires; the name stays in `--name` (default: the given text).
 */
export const companySlug = (value: string | undefined) =>
  value
    ?.toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || undefined;

/** `--bundle-id`, checked: reverse-DNS with at least two parts; case is kept (App Store ids are case-sensitive). */
function bundleIdFlag(ctx: Ctx): string | undefined {
  const value = str(ctx.args, "bundle-id");
  if (value !== undefined && !/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(value))
    throw new KitError(`--bundle-id ${value}: expected a reverse-DNS id such as com.example.MyApp`);
  return value;
}

export function productFromFlags(ctx: Ctx, id: string): ProductInfo {
  const product: ProductInfo = { id, name: str(ctx.args, "name") ?? id };
  const domain = str(ctx.args, "domain");
  const bundlePrefix = str(ctx.args, "bundle-prefix");
  const company = companySlug(str(ctx.args, "company"));
  if (domain) product.domain = domain;
  if (bundlePrefix) product.bundlePrefix = bundlePrefix;
  const bundleId = bundleIdFlag(ctx);
  if (bundleId) product.bundleId = bundleId;
  if (company) product.company = company;
  return product;
}

export function newManifest(ctx: Ctx, kit: Kit, product: ProductInfo, kind: "product" | "platform"): Manifest {
  const license = kitLicense(kit.root);
  const latestReleaseUrl = kitLatestReleaseUrl(kit.root);
  const feedback = kitFeedback(kit.root);
  const includedToolKeys = kitIncludedToolKeys(kit.root);
  const telemetry = kitTelemetry(kit.root);
  return {
    schema: 1,
    kind,
    kit: {
      version: kit.version,
      upstream: upstreamOf(ctx, kit),
      // An address chosen by the owner is kept when a later kit names another default (update.ts, apply).
      ...(str(ctx.args, "upstream") ? { upstreamChosen: true as const } : {}),
      tagPrefix: kit.tagPrefix,
      commit: kit.commit,
      ...(license ? { license } : {}),
      ...(latestReleaseUrl ? { latestReleaseUrl } : {}),
      ...(feedback ? { feedback } : {}),
      ...(includedToolKeys ? { includedToolKeys } : {}),
      ...(telemetry ? { telemetry } : {}),
    },
    product,
    modules: {},
    platforms: {},
    changes: { applied: [], skipped: {} },
  };
}

export async function init(ctx: Ctx): Promise<Result> {
  const kind = ctx.args.positionals[0];
  if (kind !== "product" && kind !== "platform")
    throw new KitError("usage: kit init product|platform --id <id> --dir <dir>");
  // A target given as a positional was silently ignored and the repo landed in ./<id> of the current directory.
  if (ctx.args.positionals.length > 1)
    throw new KitError(`unexpected argument "${ctx.args.positionals[1]}": pass the target as --dir <dir>`);
  if (ctx.args.flags.paths === true && !ctx.dryRun) throw new KitError("--paths requires --dry-run");
  const company = companySlug(str(ctx.args, "company"));
  const id = str(ctx.args, "id") ?? (kind === "platform" && company ? `${company}-platform` : undefined);
  if (!id || !ID_PATTERN.test(id)) throw new KitError("--id is required: lowercase letters, digits and dashes");
  const root = resolve(str(ctx.args, "dir") ?? id);
  if (!isEmptyDir(root))
    throw new KitError(`${root} is not empty; adopt an existing repo instead`, 1, {}, [
      `kit adopt --dir ${root} --json`,
    ]);

  const kit = resolveKit(ctx.args, root, null);
  // The one question about opt-in usage events (telemetry.ts), before any work, so a failed install can be reported.
  const asked = askOnInstall(ctx, kitTelemetry(kit.root), kit.root);
  const at: InstallStep = { step: "licence", startedAt: Date.now() };
  try {
    const result = await install(ctx, kind, id, root, kit, at);
    const platforms = Object.keys((result.data.platforms as Record<string, unknown> | undefined) ?? {}).join(",");
    if (!ctx.dryRun)
      sendTelemetry("kit_installed", { kind, platforms, duration_s: (Date.now() - at.startedAt) / 1000 }, { root });
    if (!asked) return result;
    // No terminal (an agent runs the install): the agent puts the question to its owner; nothing is sent meanwhile.
    const relay = asked.question
      ? `\nusage events are off. Ask your owner: "${asked.question}" Only if they say yes: bun run kit telemetry on`
      : "";
    return { ...result, data: { ...result.data, telemetry: asked }, human: `${result.human ?? ""}${relay}` };
  } catch (error) {
    if (!ctx.dryRun)
      sendTelemetry("kit_install_failed", { kind, step: at.step, error_code: errorCode(error) }, { root: kit.root });
    throw error;
  }
}

/** Where an install is (for the failed-install event). */
interface InstallStep {
  step: "licence" | "template" | "modules" | "platforms" | "write";
  startedAt: number;
}

async function install(
  ctx: Ctx,
  kind: "product" | "platform",
  id: string,
  root: string,
  kit: Kit,
  at: InstallStep,
): Promise<Result> {
  // Only a kit that configures a licence checks one; the licence file travels with the kit checkout.
  const license = kitLicense(kit.root);
  // First install from the kit checkout this CLI runs from: its licence origin becomes the user's trusted one, once
  // (licence-trust.ts); a kit given with --kit, or any later project file, cannot change that.
  const self = selfKitRoot();
  if (license && self && resolve(self) === resolve(kit.root) && !ctx.dryRun) rememberLicenceOrigin(license.validateUrl);
  await requireLicense(kit.root, license, ctx.offline);
  const product = productFromFlags(ctx, id);
  if (kind === "platform" && !str(ctx.args, "name") && str(ctx.args, "company"))
    product.name = str(ctx.args, "company") ?? id;
  const manifest = newManifest(ctx, kit, product, kind);
  at.step = "template";
  const copied = copyTemplate(join(templatesDir(kit.root), kind), root, tokensFor(manifest.product), ctx.dryRun);
  const modules = kind === "platform" ? kit.platformModules : kit.baseModules;
  let coreFiles = 0;
  at.step = "modules";
  for (const moduleId of modules) coreFiles += installModule(kit, moduleId, root, manifest, ctx.dryRun);

  // A product gets the full skeleton (kit.json `productPlatforms`) unless `--platforms` names a list; `none` = bare.
  const asked = str(ctx.args, "platforms");
  const defaults = kind === "product" ? kit.productPlatforms.join(",") : "";
  const platforms = (asked ?? defaults).split(",").filter((id) => id && id !== "none");
  const human: unknown[] = [];
  const packPaths: Record<string, string[]> | undefined = ctx.args.flags.paths === true ? {} : undefined;
  const only = packageSelection(kit, platforms, (str(ctx.args, "packages") ?? "").split(",").filter(Boolean));
  at.step = "platforms";
  for (const platform of platforms) {
    const installed = installPack(kit, platform, root, manifest, {}, ctx.dryRun, only[platform]);
    if (packPaths) packPaths[platform] = [...new Set(installed.written)].sort();
    human.push(...packHuman(installed.pack, installed.paths).map((item) => ({ platform, ...item })));
  }
  // a known-good lockfile from the first pack that ships one: the first install does not depend on today's registry
  const seeded =
    kind === "product" ? writeSeedLock(kit.root, root, platforms, tokensFor(manifest.product), ctx.dryRun) : undefined;
  let initialized = false;
  at.step = "write";
  if (!ctx.dryRun) {
    saveManifest(root, manifest);
    writeText(join(root, SOURCE_NOTE), `${kit.root}\n`);
    if (license) {
      if (existsSync(join(kit.root, LICENSE_FILE))) copyFile(join(kit.root, LICENSE_FILE), join(root, LICENSE_FILE));
      syncManaged(kit, root, manifest, true);
    }
    if (ctx.args.flags["no-git"] !== true && !isRepo(root))
      initialized = git(["init", "--quiet", "-b", "main"], root).ok;
  }

  const next = [`cd ${root}`, "bun install", "bun run kit doctor --json"];
  if (kind === "product" && platforms.length === 0)
    next.push(`bun run kit add platform ${kit.packs[0] ?? "<id>"} --json`);
  if (initialized && tryReadJson<{ initCommitHint?: boolean }>(join(kit.root, "kit.json"))?.initCommitHint === true)
    next.push('git add -A && git commit -m "Initial commit"');
  return ok(
    {
      kind,
      dir: root,
      kit: manifest.kit.version,
      product: manifest.product,
      files: copied.written.length + (seeded ? 1 : 0),
      coreFiles,
      modules: Object.keys(manifest.modules),
      platforms: manifest.platforms,
      human,
      dryRun: ctx.dryRun,
      ...(packPaths && {
        paths: {
          scaffold: [...new Set([...copied.written, ...(seeded ? [seeded] : [])])].sort(),
          packs: packPaths,
          modules: Object.fromEntries(
            Object.entries(manifest.modules).map(([id, mod]) => [id, Object.keys(mod.files).sort()]),
          ),
        },
      }),
    },
    `created ${kind} ${id} in ${root} (kit ${kit.version}, ${modules.length} core modules, ${platforms.length} platforms)`,
    next,
  );
}

/**
 * `--packages a,b` (or `pack.key`): the package keys to install per pack, e.g. `website` for a web product that is a
 * website only. A bare key applies to every named pack that declares it; a pack none of the keys names installs all
 * its packages. A key no named pack declares fails.
 */
export function packageSelection(kit: Kit, platforms: string[], keys: string[]): Record<string, string[]> {
  const only: Record<string, string[]> = {};
  for (const entry of keys) {
    const [packId, key] = entry.includes(".") ? entry.split(".", 2) : [undefined, entry];
    const targets = platforms.filter(
      (id) => (packId === undefined || id === packId) && Boolean(loadPack(kit, id).packages[key as string]),
    );
    if (!targets.length)
      throw new KitError(`--packages ${entry}: no pack of --platforms ${platforms.join(",") || "(none)"} has it`, 1);
    for (const id of targets) only[id] = [...(only[id] ?? []), key as string];
  }
  return only;
}

/**
 * `kit add modules [<id>...]`: copy core modules into a repo that has a manifest but not the code (an adopted repo).
 * Default: the base modules plus those the recorded packs require. A module whose files are already there is left
 * alone. Writes new files only (kit/core, .agents/skills, .kit): the root wiring (workspaces, scripts) and the root
 * template files to copy or merge by hand are returned as lists.
 */
function addModules(ctx: Ctx, root: string, manifest: Manifest, kit: Kit, ids: string[]): Result {
  const required = Object.keys(manifest.platforms).flatMap((id) => loadPack(kit, id).requires?.modules ?? []);
  const asked = ids.length
    ? ids
    : [...(manifest.kind === "platform" ? kit.platformModules : kit.baseModules), ...required];
  // A service module brings the core modules its code imports (`module.json` `requires`), installed first.
  const wanted = asked.flatMap((id) => [...(serviceModule(kit, id)?.requires?.modules ?? []), id]);
  // thin vendoring: every module to add (dependencies included) is checked before the first file is copied
  if (manifest.kit.vendor === "sdk") {
    const bad = [...new Set(wanted)]
      .filter((id) => !manifest.modules[id] && !isLinked(manifest.kit.vendor, id))
      .flatMap((id) => moduleRunnerImports(kit, id));
    if (bad.length)
      throw new KitError(
        `thin vendoring: these modules import the Kit runner/CLI, which is not copied: ${bad.join(", ")}`,
        1,
      );
  }
  const added: string[] = [];
  const present: string[] = [];
  let files = 0;
  for (const id of [...new Set(wanted)]) {
    if (manifest.modules[id]) continue;
    if (moduleFiles(kit, id).some((file) => existsSync(join(root, file.rel)))) present.push(id);
    else {
      files += installModule(kit, id, root, manifest, ctx.dryRun);
      added.push(id);
    }
  }
  const template = join(templatesDir(kit.root), manifest.kind === "platform" ? "platform" : "product");
  if (!ctx.dryRun) {
    saveManifest(root, manifest);
    writeText(join(root, SOURCE_NOTE), `${kit.root}\n`);
    const managed = join(root, ".kit", "managed.json");
    if (!existsSync(managed) && existsSync(join(template, ".kit", "managed.json")))
      copyFile(join(template, ".kit", "managed.json"), managed);
  }
  const rootFiles = copyTemplate(template, root, tokensFor(manifest.product), true);
  const outsideKit = (file: string) => !file.startsWith(".kit/");
  const pkg = tryReadJson<{ workspaces?: string[]; scripts?: Record<string, string> }>(join(template, "package.json"));
  const scripts = Object.fromEntries(
    Object.entries(pkg?.scripts ?? {}).filter(([name]) => /^(kit|autopilot|gate:)/.test(name)),
  );
  return ok(
    {
      added,
      files,
      present,
      wiring: { workspaces: (pkg?.workspaces ?? []).filter((w) => w.startsWith("kit/")), scripts },
      template,
      rootFiles: { missing: rootFiles.written.filter(outsideKit), merge: rootFiles.kept.filter(outsideKit) },
      dryRun: ctx.dryRun,
    },
    `added ${added.length} core modules (${files} files)${present.length ? `; already there, run kit adopt platform <id> to record: ${present.join(", ")}` : ""}; by hand: add data.wiring to the root package.json, copy data.rootFiles.missing and merge data.rootFiles.merge from data.template`,
    ["bun install", "bun run kit doctor --json"],
  );
}

export async function add(ctx: Ctx): Promise<Result> {
  const [what, id] = ctx.args.positionals;
  if ((what !== "platform" || !id) && what !== "modules")
    throw new KitError("usage: kit add platform <id> [--path key=dir] | kit add modules [<id>...]");
  const root = findRoot(ctx.args);
  const manifest = loadManifest(root);
  const kit = resolveKit(ctx.args, root, manifest, manifest.kit.version);
  if (what === "modules" || !id) return addModules(ctx, root, manifest, kit, ctx.args.positionals.slice(1));
  const bundleId = bundleIdFlag(ctx);
  if (bundleId) {
    if (manifest.product.bundleId && manifest.product.bundleId !== bundleId)
      throw new KitError(
        `the manifest already records bundle id ${manifest.product.bundleId}; a shipped app keeps its id`,
        3,
      );
    manifest.product.bundleId = bundleId;
  }
  const only = packageSelection(kit, [id], (str(ctx.args, "packages") ?? "").split(",").filter(Boolean))[id];
  const installed = installPack(kit, id, root, manifest, pairs(str(ctx.args, "path")), ctx.dryRun, only);
  if (!ctx.dryRun) saveManifest(root, manifest);
  const { pack } = installed;
  return ok(
    {
      platform: id,
      version: kit.version,
      paths: installed.paths,
      files: installed.written.length,
      modulesAdded: installed.modulesAdded,
      env: pack.wire?.env ?? [],
      checks: pack.wire?.checks ?? [],
      human: packHuman(pack, installed.paths),
      autopilot: pack.autopilot?.jobs ?? [],
      dryRun: ctx.dryRun,
    },
    `added platform ${id} ${kit.version}: ${Object.values(installed.paths).join(", ")} (${installed.written.length} files)`,
    ["bun install", "bun run kit map", "bun run kit gate fast --json"],
  );
}
