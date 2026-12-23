import { existsSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Args, str } from "./args.ts";
import { readJson, readText, subdirs, tryReadJson, walk } from "./fsx.ts";
import { expandHome, git, headCommit, isLocalUpstream } from "./git.ts";
import { isShim, MODULE_LANES, moduleSource, packsDir } from "./lanes.ts";
import type { Manifest } from "./manifest.ts";
import { RELEASE_EXIT, releaseKeyDeps, verifyTree } from "./release-sign.ts";
import { KitError } from "./result.ts";
import { isVersion, sortVersions, tagHoldsLine } from "./semver.ts";

export interface PackStep {
  id: string;
  run: string;
  cwd?: string;
  inputs?: string[];
  outputs?: string[];
  host?: string | string[];
  timeoutSec?: number;
  after?: string[];
  fallback?: string;
  /** Package keys that must not be installed for the step to run (a step of the pack's shape without them). */
  without?: string[];
}

/** What leaving a package out changes in another package (`packs/<id>/<shape>/changes.json`, per package key). */
export interface PackShape {
  /** `<dir in this package>`: `<other key>/<dir>` of the pack template, copied in (existing files kept). */
  from?: Record<string, string>;
  /** Template files not installed. */
  drop?: string[];
  /** Text replacements in template files; every `find` must match. */
  edit?: Record<string, { find: string; replace: string }[]>;
  /** JSON template files (package.json) merged with these objects: nested objects merge, `null` removes a key. */
  merge?: Record<string, Record<string, unknown>>;
}

export interface Pack {
  id: string;
  /** Dropped: a pack is versioned by the kit it ships in. Older packs still carry it. */
  version?: string;
  title: string;
  /** `needs`: other keys of this pack the package imports, installed with it when `--packages` selects some. */
  packages: Record<string, { default: string; role?: string; needs?: string[] }>;
  /** Shared layer under `packs/layers/<id>/template/`: one id for a one-package pack, else per package key. */
  extends?: string | Record<string, string>;
  /** `modules`: core modules the template imports; `packs`: `<pack>` or `<pack>:<key>` installed first. */
  requires?: { modules?: string[]; packs?: string[] };
  detect?: { files?: string[]; contains?: string };
  gates: { fast?: PackStep[]; full?: PackStep[]; deploy?: PackStep[]; extended?: PackStep[] };
  wire?: { env?: { name: string; kind: string; required?: boolean; package?: string }[]; checks?: string[] };
  /** `packages` / `without`: the step applies only when those keys are (not) installed. */
  human?: { id: string; title: string; url?: string; verify?: string; packages?: string[]; without?: string[] }[];
  /** Package key -> shape directory (`packs/<id>/<dir>/`) applied when that package is left out. */
  without?: Record<string, string>;
  channels?: PackChannel[];
  autopilot?: { jobs?: string[] };
}

/** A store, marketplace or host a release goes to; `adapter` names `packs/channels/<adapter>/`. */
export interface PackChannel {
  id: string;
  adapter: string;
  artifact?: string;
  money?: string;
  requires?: string[];
  credentials?: { env: string; kind: "secret" | "var"; expiresDays?: number; description?: string }[];
  human?: string[];
  checklist?: string[];
}

interface KitJson {
  /** Release tags are `<name>@<version>`. */
  name?: string;
  version: string;
  /** Installed into every product / platform repo. Modules missing on disk are skipped. */
  baseModules?: string[];
  platformModules?: string[];
  /** Ordering; `core/` modules and packs are discovered from disk, `host/` modules only when listed here. */
  modules?: string[];
  packs?: string[];
  /** Packs `kit init product` installs when `--platforms` is not given: the full product skeleton. */
  productPlatforms?: string[];
  /** Edition patches leave notes under the minor line's x.y.0 directory. */
  patchNotesByCommit?: boolean;
}

export interface Kit {
  root: string;
  /** `<kit.json name>@`: the prefix of this kit's release tags, recorded in every product manifest. */
  tagPrefix: string;
  version: string;
  commit: string;
  baseModules: string[];
  platformModules: string[];
  modules: string[];
  /** kit.json `installable`: optional modules outside `core/` (services, platform host tooling). */
  installable: Installables;
  packs: string[];
  /** Default packs of a new product (kit.json `productPlatforms`, only those on disk). */
  productPlatforms: string[];
  patchNotesByCommit?: true;
  /** Set when a version tag names a later patch than kit.json's line (`version` is the tag's): one tag per merge. */
  lineTag?: true;
}

/** Git-ignored note of the kit checkout a repo was created from; `kit add platform` falls back to it. */
export const SOURCE_NOTE = ".kit/cache/source";

/** The pseudo-module holding agent skills: `skills/` in the kit, `.agents/skills/` in a product. */
export const SKILLS = "skills";
/** The pseudo-module holding the docs agents read on demand (standards, GOALS, STACK, ...): `docs/` in the kit. */
export const DOCS = "docs";

/** Modules that do not live under `core/` and are part of every kit: kit directory -> repo directory. */
export const PSEUDO_MODULES: Record<string, { from: string; to: string }> = {
  [SKILLS]: { from: "skills", to: ".agents/skills" },
  [DOCS]: { from: "docs", to: "kit/core/docs" },
};

/**
 * Optional modules a repo adds with `kit add modules <id>` (self-hosted services `<name>-server`, platform host tooling
 * like `host-runner`): kit.json `installable` maps each id to `{ from: <kit dir>, to: <repo dir> }`, so a new one is a
 * data change, not a CLI change. Services sit at `kit/services/<name>` so their relative imports of `../../core/...`
 * resolve to `kit/core/...` in a platform exactly as to `core/` in the kit. A `module.json` in the directory names the
 * core modules it needs and its gate steps (SERVICE_MODULE_FILE).
 */
export type Installables = Record<string, { from: string; to: string }>;

/** kit.json `installable` of a kit checkout (empty when absent or malformed entries). */
export function readInstallables(kitRoot: string): Installables {
  const raw = tryReadJson<{ installable?: Record<string, { from?: unknown; to?: unknown }> }>(
    join(kitRoot, "kit.json"),
  );
  const out: Installables = {};
  for (const [id, v] of Object.entries(raw?.installable ?? {}))
    if (typeof v?.from === "string" && typeof v?.to === "string" && !isAbsolute(v.to) && !v.to.includes(".."))
      out[id] = { from: v.from, to: v.to };
  return out;
}

/** Where a module lives in a repo, from the kit (`kit`) or, without one, from the files the manifest recorded. */
export function moduleDir(id: string, manifest?: Manifest, kit?: Kit): string {
  const known = PSEUDO_MODULES[id] ?? kit?.installable[id];
  if (known) return known.to;
  const files = Object.keys(manifest?.modules[id]?.files ?? {});
  if (files.length === 0 || files.some((f) => f.startsWith(`kit/core/${id}/`))) return `kit/core/${id}`;
  let prefix = (files[0] ?? "").split("/").slice(0, -1);
  for (const f of files) {
    const parts = f.split("/");
    let i = 0;
    while (i < prefix.length && prefix[i] === parts[i]) i++;
    prefix = prefix.slice(0, i);
  }
  return prefix.join("/");
}

/** In a service directory: `{ requires?: { modules }, gates }`, the pack.json shape for an installed service module. */
export const SERVICE_MODULE_FILE = "module.json";

export interface ServiceModule {
  requires?: { modules?: string[] };
  gates?: Pack["gates"];
}

/** An installable module's `module.json` in the kit, or null. */
export function serviceModule(kit: Kit, id: string): ServiceModule | null {
  const spec = kit.installable[id];
  return spec ? tryReadJson<ServiceModule>(join(kit.root, spec.from, SERVICE_MODULE_FILE)) : null;
}

/** An installed module's `module.json` in a repo (`root`), found through the manifest's files, or null. */
export function installedServiceModule(root: string, manifest: Manifest, id: string): ServiceModule | null {
  const dir = moduleDir(id, manifest);
  return dir.startsWith("kit/core/") ? null : tryReadJson<ServiceModule>(join(root, dir, SERVICE_MODULE_FILE));
}

function ordered(found: string[], order: string[]): string[] {
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  return [...new Set(found)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/**
 * Modules found on disk, in the lanes `core/` and `host/` (lanes.ts; shims skipped; in `host/` only the ids kit.json
 * `modules` lists). `<lane>/<dir>` is one module,
 * unless kit.json lists `<dir>/<sub>` ids: then every subdirectory is a module and files directly in `<lane>/<dir>`
 * form the module `<dir>`.
 */
function discoverModules(root: string, listed: string[], installable: Installables): string[] {
  const found: string[] = [];
  for (const lane of MODULE_LANES)
    for (const dir of subdirs(join(root, lane))) {
      const abs = join(root, lane, dir);
      // host/ also holds host tools and repo templates: a module there only when kit.json `modules` names it
      if (isShim(abs) || (lane === "host" && !listed.some((id) => id === dir || id.startsWith(`${dir}/`)))) continue;
      if (!listed.some((id) => id.startsWith(`${dir}/`))) {
        found.push(dir);
        continue;
      }
      for (const sub of subdirs(abs)) found.push(`${dir}/${sub}`);
      if (walk(abs, false).length) found.push(dir);
    }
  for (const [id, pseudo] of Object.entries({ ...PSEUDO_MODULES, ...installable }))
    if (walk(join(root, pseudo.from)).length) found.push(id);
  return ordered(found, listed);
}

export function loadKit(root: string): Kit {
  const file = join(root, "kit.json");
  if (!existsSync(file)) throw new KitError(`${root} is not a kit checkout (no kit.json)`);
  const json = readJson<KitJson>(file);
  if (!json.name) throw new KitError(`${file} has no "name"; release tags are <name>@<version>`);
  const installable = readInstallables(root);
  const modules = discoverModules(root, json.modules ?? [], installable);
  const packs = subdirs(packsDir(root)).filter((id) => existsSync(join(packsDir(root), id, "pack.json")));
  return {
    root,
    tagPrefix: `${json.name}@`,
    version: json.version,
    commit: headCommit(root),
    baseModules: (json.baseModules ?? []).filter((id) => modules.includes(id)),
    platformModules: (json.platformModules ?? []).filter((id) => modules.includes(id)),
    modules,
    installable,
    packs: ordered(packs, json.packs ?? []),
    productPlatforms: (json.productPlatforms ?? []).filter((id) => packs.includes(id)),
    ...(json.patchNotesByCommit === true ? { patchNotesByCommit: true as const } : {}),
  };
}

/** Files of a module as `{ rel: path in the product, abs: path in the kit }`: every lane lands flat in `kit/core/`. */
export function moduleFiles(kit: Kit, id: string): { rel: string; abs: string }[] {
  const pseudo = PSEUDO_MODULES[id] ?? kit.installable[id];
  if (pseudo)
    return walk(join(kit.root, pseudo.from)).map((f) => ({
      rel: `${pseudo.to}/${f}`,
      abs: join(kit.root, pseudo.from, f),
    }));
  const dir = join(kit.root, moduleSource(kit.root, id));
  const nestedParent = kit.modules.some((other) => other.startsWith(`${id}/`));
  return walk(dir, !nestedParent)
    .filter((f) => !kitRepoTest(id, f))
    .map((f) => ({ rel: `kit/core/${id}/${f}`, abs: join(dir, f) }));
}

/**
 * The CLI's own tests read the kit checkout (templates, packs, scripts, other lanes) and fail in a repo made from it:
 * a repo gets only the module's contract test (`kit/core/cli/contract.test.ts`).
 */
export const kitRepoTest = (id: string, rel: string) =>
  id === "cli" && /\.test\.ts$/.test(rel) && rel !== "contract.test.ts";

/** Layers sit beside the packs (`packs/layers/<id>/`, no pack.json), like channel adapters (`packs/channels/<id>/`). */
export const layerTemplate = (kit: Kit, layer: string) => join(packsDir(kit.root), "layers", layer, "template");

/** The layer of each package key: `extends` as a string applies to the only package of the pack. */
export function packLayers(pack: Pack): Record<string, string> {
  if (!pack.extends) return {};
  if (typeof pack.extends !== "string") return pack.extends;
  const keys = Object.keys(pack.packages);
  if (keys.length !== 1)
    throw new KitError(`pack "${pack.id}": extends as a string needs exactly one package; map keys to layers`, 1);
  return { [keys[0] as string]: pack.extends };
}

export function loadPack(kit: Kit, id: string): Pack {
  const pack = tryReadJson<Pack>(join(packsDir(kit.root), id, "pack.json"));
  if (!pack) throw new KitError(`unknown platform pack "${id}"`, 1, { available: kit.packs });
  return pack;
}

/** The kit this CLI file belongs to (`host/cli`, older kits `core/cli`), or null inside a product (`kit/core/cli`). */
export function selfKitRoot(): string | null {
  const root = resolve(import.meta.dir, "..", "..", "..");
  return existsSync(join(root, "kit.json")) ? root : null;
}

/** Where a product's kit comes from: `manifest.kit`. */
type KitOrigin = Pick<Manifest["kit"], "upstream" | "tagPrefix">;

/** Versions published upstream as `<tagPrefix>x.y.z` tags, ascending. Reads tags only. */
export function upstreamVersions({ upstream, tagPrefix }: KitOrigin): string[] {
  const run = git(["ls-remote", "--tags", bundlePath(upstream) ?? expandHome(upstream)]);
  if (!run.ok) throw new KitError(`cannot read tags from ${upstream}: ${run.err.split("\n")[0]}`, 2);
  const versions = run.out
    .split("\n")
    .map((line) => /refs\/tags\/(.+?)(\^\{\})?$/.exec(line)?.[1] ?? "")
    .flatMap((tag) => (tag.startsWith(tagPrefix) ? tag.slice(tagPrefix.length) : []))
    .filter(isVersion);
  return sortVersions(versions);
}

/** The path of an upstream that is a git bundle (a regular file, named by path, `~/` path or `file://` URL), else null. */
function bundlePath(upstream: string): string | null {
  const path = upstream.startsWith("file://") ? fileURLToPath(upstream) : expandHome(upstream);
  return isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isFile() ? path : null;
}

/**
 * What git is given for an upstream: a directory on disk as a `file://` URL, a git bundle as its plain path (the
 * only form git reads a bundle from), anything else unchanged.
 */
export function cloneSource(upstream: string): string {
  const path = expandHome(upstream);
  return bundlePath(path) ?? (isAbsolute(path) ? pathToFileURL(path).href : path);
}

/** `kit` as version tag `version`: the tag's version, marked when it names a later patch than kit.json. */
export const asTagged = (kit: Kit, version: string): Kit =>
  version === kit.version ? kit : { ...kit, version, lineTag: true };

/** Tag `version` may hold kit.json `kitVersion`: exactly, or (not for an edition, which sets its own) a later patch. */
const holds = (version: string, kitVersion: string, edition: boolean) =>
  edition ? version === kitVersion : tagHoldsLine(version, kitVersion);

/**
 * A checkout of the upstream at tag `<tagPrefix><version>`, kept under `.kit/cache/upstream/`. Full history: the plan
 * reads which notes were added after the product's installed commit (`notesAt`).
 */
export function fetchKit(productRoot: string, origin: KitOrigin, version: string, offline: boolean): Kit {
  const { upstream } = origin;
  const tag = `${origin.tagPrefix}${version}`;
  const dir = join(productRoot, ".kit", "cache", "upstream", version);
  const cached = tryReadJson<KitJson>(join(dir, "kit.json"));
  if (cached?.version && holds(version, cached.version, cached.patchNotesByCommit === true))
    return asTagged(loadKit(dir), version);
  if (offline && !isLocalUpstream(upstream))
    throw new KitError(`${tag} is not cached and --offline forbids fetching ${upstream}`);
  rmSync(dir, { recursive: true, force: true });
  const source = cloneSource(upstream);
  // byte for byte as released (the release signature covers the bytes): no line-ending conversion
  const run = git([
    "-c",
    "advice.detachedHead=false",
    "-c",
    "core.autocrlf=false",
    "clone",
    "--quiet",
    "--branch",
    tag,
    source,
    dir,
  ]);
  if (!run.ok) throw new KitError(`cannot fetch ${tag} from ${upstream}: ${run.err.split("\n").pop()}`, 2);
  const kit = loadKit(dir);
  if (!holds(version, kit.version, kit.patchNotesByCommit === true)) {
    rmSync(dir, { recursive: true, force: true });
    throw new KitError(`${tag} holds kit ${kit.version}, not ${version}`, 2);
  }
  // a patch tag of the line kit.json names (one tag per merge): the tag is the version
  return asTagged(kit, version);
}

/**
 * A checkout of the upstream at a branch or commit (`kit update --to main|<sha>`), refetched every time (a branch
 * moves) into `.kit/cache/upstream/ref/`.
 */
export function fetchRef(productRoot: string, origin: KitOrigin, ref: string, offline: boolean): Kit {
  const { upstream } = origin;
  if (!/^[\w./-]+$/.test(ref) || ref.startsWith("-"))
    throw new KitError(`--to ${ref}: not a version, branch or commit`);
  if (offline && !isLocalUpstream(upstream))
    throw new KitError(`--to ${ref} needs ${upstream} and --offline forbids it`);
  const dir = join(productRoot, ".kit", "cache", "upstream", "ref");
  rmSync(dir, { recursive: true, force: true });
  const source = cloneSource(upstream);
  const clone = git(["-c", "core.autocrlf=false", "clone", "--quiet", "--no-checkout", source, dir]);
  if (!clone.ok) throw new KitError(`cannot fetch ${upstream}: ${clone.err.split("\n").pop()}`, 2);
  // a branch is checked out as the upstream has it (origin/<ref>), a commit as itself
  const target = git(["rev-parse", "--verify", "--quiet", `origin/${ref}^{commit}`], dir).ok ? `origin/${ref}` : ref;
  const checkout = git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", target], dir);
  if (!checkout.ok) throw new KitError(`--to ${ref}: no such branch or commit in ${upstream}`, 1);
  return loadKit(dir);
}

/**
 * `kit` when this CLI pins no release key or a pinned key signed it (`release-sign.ts`), else KitError(RELEASE_EXIT).
 * A refused checkout in the product's cache is deleted, so the next run fetches it again instead of failing on it.
 */
export function signedKit(kit: Kit, productRoot: string): Kit {
  if (!releaseKeyDeps.enforced()) return kit;
  try {
    verifyTree(kit.root);
  } catch (error) {
    const cache = join(productRoot, ".kit", "cache", "upstream");
    // only `<version>/` or `ref/` of the managed cache, never an explicit checkout
    if (dirname(kit.root) === cache) rmSync(kit.root, { recursive: true, force: true });
    throw error;
  }
  return kit;
}

/**
 * The kit to install from: `--kit <dir>`, else this CLI's own kit (when run from a kit checkout and no specific
 * version is needed), else the upstream tag.
 */
export function resolveKit(args: Args, productRoot: string, manifest: Manifest | null, version?: string): Kit {
  const explicit = str(args, "kit") ?? process.env.KIT_SOURCE;
  const signed = (kit: Kit) => signedKit(kit, productRoot);
  if (explicit) return signed(loadKit(resolve(explicit)));
  const self = selfKitRoot();
  if (self) {
    const kit = loadKit(self);
    if (!version || kit.version === version) return kit;
  }
  if (!manifest) throw new KitError("no kit source: pass --kit <dir> or run the CLI from a kit checkout");
  const { upstream } = manifest.kit;
  const wanted = version ?? manifest.kit.version;
  try {
    return signed(fetchKit(productRoot, manifest.kit, wanted, args.flags.offline === true));
  } catch (error) {
    if (!(error instanceof KitError) || error.code === RELEASE_EXIT) throw error;
    // No such tag (a kit that was never published) or no network: use the checkout the product was created from.
    const created = readText(join(productRoot, SOURCE_NOTE))?.trim();
    for (const dir of [created, isAbsolute(upstream) ? upstream : undefined])
      if (dir && tryReadJson<KitJson>(join(dir, "kit.json"))?.version === wanted) return signed(loadKit(dir));
    throw new KitError(`${error.message}; pass --kit <kit checkout at ${wanted}> (or set KIT_SOURCE)`, error.code);
  }
}
