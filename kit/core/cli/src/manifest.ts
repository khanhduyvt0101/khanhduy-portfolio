import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import manifestSchema from "../schemas/manifest.schema.json" with { type: "json" };
import { type Args, str } from "./args.ts";
import type { FeedbackConfig } from "./feedback.ts";
import { hashFile, readJson, tryReadJson, writeJson } from "./fsx.ts";
import type { LicenseConfig } from "./license.ts";
import { KitError } from "./result.ts";
import type { TelemetryConfig } from "./telemetry.ts";
import type { IncludedToolKeysConfig } from "./tools/keys.ts";
import { type Schema, validate } from "./validate.ts";

export interface ProductInfo {
  id: string;
  name: string;
  domain?: string;
  bundlePrefix?: string;
  /** Exact production bundle id of an app already in a store (case kept); default `<bundlePrefix>.<id>`. */
  bundleId?: string;
  company?: string;
}

export interface Manifest {
  schema: 1;
  kind?: "product" | "platform";
  /** `tagPrefix`: upstream release tags are `<tagPrefix><version>` (from the kit's `kit.json` name at install). */
  kit: {
    version: string;
    upstream: string;
    tagPrefix: string;
    commit: string;
    /** Set only by a kit whose `kit.json` configures a licence (license.ts). */
    license?: LicenseConfig;
    /** `true`: `upstream` was chosen by the owner (`--upstream`, `--set-upstream`); a kit.json default never moves it. */
    upstreamChosen?: true;
    /** Set only by a kit whose `kit.json` configures feedback (feedback.ts). */
    feedback?: FeedbackConfig;
    /** Set only by a kit whose `kit.json` names a server for included tool keys (tools/keys.ts). */
    includedToolKeys?: IncludedToolKeysConfig;
    /** Set only by a kit whose `kit.json` offers opt-in usage events (telemetry.ts). */
    telemetry?: TelemetryConfig;
    /** Set only by a kit whose `kit.json` names a latest-release URL (latest-release.ts). */
    latestReleaseUrl?: string;
    /** `false`: the owner turned the update check off (`kit update --update-check off`); kept across updates. */
    updateCheck?: false;
    /**
     * `"sdk"`: thin vendoring. SDK modules, gates and rollout are copied; runner, CLI, Kit docs and Kit skills
     * (lanes.ts LINKED_MODULES) come from the host's install of `commit`. Absent: everything vendored.
     */
    vendor?: "sdk";
  };
  product: ProductInfo;
  /** Per module: the kit version it came from and the hash of each file as shipped by that version. */
  modules: Record<string, { version: string; files: Record<string, string> }>;
  platforms: Record<string, { version: string; paths: Record<string, string> }>;
  changes: { applied: string[]; skipped: Record<string, string> };
}

export const MANIFEST_PATH = ".kit/manifest.json";
export const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** The repo to work on: `--dir`, else the nearest ancestor of the cwd holding a manifest. */
export function findRoot(args: Args, requireManifest = true): string {
  const explicit = str(args, "dir");
  if (explicit) return resolve(explicit);
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    if (existsSync(join(dir, MANIFEST_PATH))) return dir;
    if (dir === dirname(dir)) break;
  }
  if (!requireManifest) return process.cwd();
  throw new KitError("no .kit/manifest.json here or above; this repo is not under the kit yet", 1, {}, [
    "kit adopt --json",
  ]);
}

export function manifestErrors(value: unknown): string[] {
  return validate(value, manifestSchema as Schema);
}

/** The kit's `kit.json` name; from inside a product (no `kit.json` there) the upstream's repository name. */
function defaultKitName(manifest: Manifest): string {
  const own = tryReadJson<{ name?: string }>(resolve(import.meta.dir, "..", "..", "..", "kit.json"))?.name;
  return own ?? basename(String(manifest.kit.upstream ?? "").replace(/[\\/]+$/, "")).replace(/\.git$/, "");
}

export function loadManifest(root: string): Manifest {
  const file = join(root, MANIFEST_PATH);
  if (!existsSync(file))
    throw new KitError(`no ${MANIFEST_PATH} in ${root}; this repo is not under the kit yet`, 1, {}, [
      "kit adopt --json",
    ]);
  let manifest: Manifest;
  try {
    manifest = readJson<Manifest>(file);
  } catch (error) {
    throw new KitError(`${MANIFEST_PATH} is not valid JSON: ${(error as Error).message}`);
  }
  // A manifest written before `tagPrefix` existed: default it from the kit's name; the next manifest write records it.
  if (manifest?.kit && manifest.kit.tagPrefix === undefined) manifest.kit.tagPrefix = `${defaultKitName(manifest)}@`;
  // Kind "hq" was renamed "platform" (note 0.1.0-077): read as the new kind; `kit update` rewrites the file once.
  if ((manifest?.kind as string) === "hq") manifest.kind = "platform";
  const errors = manifestErrors(manifest);
  if (errors.length) throw new KitError(`${MANIFEST_PATH} is invalid: ${errors[0]}`, 1, { errors });
  return manifest;
}

/** True when the manifest on disk still records the pre-rename kind "hq". */
export function hasLegacyKind(root: string): boolean {
  return tryReadJson<{ kind?: string }>(join(root, MANIFEST_PATH))?.kind === "hq";
}

const sortKeys = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));

/** Writes the manifest with stable key order so diffs stay small. */
export function saveManifest(root: string, manifest: Manifest): void {
  const modules = sortKeys(
    Object.fromEntries(
      Object.entries(manifest.modules).map(([id, m]) => [id, { version: m.version, files: sortKeys(m.files) }]),
    ),
  );
  writeJson(join(root, MANIFEST_PATH), {
    schema: 1,
    ...(manifest.kind ? { kind: manifest.kind } : {}),
    kit: manifest.kit,
    product: manifest.product,
    modules,
    platforms: sortKeys(manifest.platforms),
    changes: { applied: [...manifest.changes.applied].sort(), skipped: sortKeys(manifest.changes.skipped) },
  });
}

export type FileState = "pristine" | "customized" | "deleted";

export function fileState(root: string, path: string, installedHash: string): FileState {
  const current = hashFile(join(root, path));
  if (current === null) return "deleted";
  return current === installedHash ? "pristine" : "customized";
}

export interface ModuleDrift {
  version: string;
  pristine: number;
  customized: string[];
  deleted: string[];
}

/** Each installed core file compared with the hash it was installed with. */
export function drift(root: string, manifest: Manifest): Record<string, ModuleDrift> {
  const out: Record<string, ModuleDrift> = {};
  for (const [id, module] of Object.entries(manifest.modules)) {
    const entry: ModuleDrift = { version: module.version, pristine: 0, customized: [], deleted: [] };
    for (const [path, hash] of Object.entries(module.files)) {
      const state = fileState(root, path, hash);
      if (state === "pristine") entry.pristine++;
      else entry[state].push(path);
    }
    out[id] = entry;
  }
  return out;
}
