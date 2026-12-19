import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileHash, matchesAny, sha256 } from "./files.ts";
import { gitEnv } from "./git-env.ts";
import { isKitFile, kitKeyFiles, sharedKeyParts } from "./kit-reach.ts";

export interface KeyedStep {
  run: string;
  cwd: string;
  inputs?: string[];
}

const MAX_RECORDS = 400;

/**
 * Inputs of every step: the kit a product carries, its config and its packs. Kept for callers that ask "could this
 * file change any step at all"; pass keys and affected-only selection use `PRODUCT_GLOBAL_INPUTS` plus the Kit
 * modules each step reaches (kit-reach.ts), so a Kit change re-runs only the steps that read a changed module.
 */
export const GLOBAL_INPUTS = [
  "kit/core/**",
  "!kit/core/autopilot/**",
  "kit/core/autopilot/src/types.ts",
  "!kit/core/docs/**",
  "!kit/core/**/*.md",
  "kit.config.ts",
  ".kit/packs/**",
  ".kit/manifest.json",
  // the root lockfile pins every workspace package's dependencies: a bump touches every lane that installs them
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
];

/** Inputs of every step besides the Kit modules it reaches: product config, packs and lockfiles. */
export const PRODUCT_GLOBAL_INPUTS = GLOBAL_INPUTS.filter(
  (p) => !/^!?kit\/core\//.test(p) && p !== ".kit/manifest.json",
);

/**
 * Files that decide whether a step with `inputs` must run again: its inputs, the product globals and the Kit files
 * (plus the pin, for pinned code) of the modules it reaches. A step without `inputs` depends on the whole tree.
 */
export function stepFiles(root: string, step: KeyedStep, files: string[]): string[] {
  if (!step.inputs?.length) return files;
  const own = files.filter(
    (f) => matchesAny(f, step.inputs ?? []) || (!isKitFile(f) && matchesAny(f, PRODUCT_GLOBAL_INPUTS)),
  );
  return [...new Set([...own, ...kitKeyFiles(root, step, files)])].sort();
}

/** True when one of the changed files is among the files that key the step (affected-only runs). */
export function touches(root: string, step: KeyedStep, files: string[], changed: string[]): boolean {
  if (!step.inputs?.length) return true;
  if (changed.some((f) => matchesAny(f, step.inputs ?? []) || (!isKitFile(f) && matchesAny(f, PRODUCT_GLOBAL_INPUTS))))
    return true;
  const kit = changed.filter((f) => isKitFile(f) && !matchesAny(f, ["kit/core/docs/**", "kit/core/**/*.md"]));
  if (!kit.length) return false;
  // a deleted Kit file is not in the tree any more and the reach of the tree after the change cannot tell who read
  // it (the import that named it may now resolve to nothing): every step with inputs counts as touched
  const present = new Set(files);
  if (kit.some((f) => f.startsWith("kit/core/") && !present.has(f))) return true;
  const own = new Set(kitKeyFiles(root, step, files));
  return kit.some((f) => own.has(f));
}

/** Share passes across linked worktrees on this host, not across separate clones or runner users. */
export function passDirectory(root: string): string {
  const proc = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: root,
    env: gitEnv(),
    stdout: "pipe",
    stderr: "ignore",
  });
  const commonDir = proc.exitCode === 0 ? proc.stdout.toString().trim() : "";
  return commonDir
    ? join(commonDir, "kit-gate", String(process.getuid?.() ?? "default"))
    : join(root, ".kit", "cache", "gate");
}

/**
 * Cache key of a step: its command, its directory and the content of every file of `stepFiles` (inputs, product
 * globals, reached Kit modules). A step without `inputs` is keyed by the whole tree.
 */
export function stepKey(root: string, step: KeyedStep, files: string[]): string {
  const parts = stepFiles(root, step, files).map((f) => `${f}\0${fileHash(root, f)}`);
  return sha256(JSON.stringify([step.run, step.cwd, parts]));
}

export function hasPass(root: string, key: string, dir = passDirectory(root)): boolean {
  return existsSync(join(dir, `${key}.json`));
}

export function recordPass(
  root: string,
  key: string,
  meta: { step: string; gate: string; seconds: number; proof?: object },
  dir = passDirectory(root),
): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${key}.json`), `${JSON.stringify({ ...meta, at: new Date().toISOString() })}\n`);
  const entries = readdirSync(dir).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
  if (entries.length <= MAX_RECORDS) return;
  const byAge = entries
    .map((name) => ({ name, t: statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.t - a.t);
  for (const { name } of byAge.slice(MAX_RECORDS)) rmSync(join(dir, name), { force: true });
}

/**
 * Pass store shared by several products' gates (env KIT_GATE_SHARED_PASSES, set by the fleet sync) for pure Kit module
 * tests (`sharedKeyParts`): one proof on byte-identical module files stands for the same test elsewhere. Unset, or a
 * directory this user cannot use, = no sharing.
 */
export function sharedPassKey(
  root: string,
  step: KeyedStep & { outputs?: string[] },
  files: string[],
): { dir: string; key: string } | null {
  const dir = process.env.KIT_GATE_SHARED_PASSES;
  if (!dir) return null;
  const parts = sharedKeyParts(root, step, files);
  if (!parts) return null;
  const hashed = parts.map((f) => `${f}\0${fileHash(root, f)}`);
  const key = sha256(JSON.stringify(["shared-1", step.run, Bun.version, process.platform, process.arch, hashed]));
  return { dir: join(dir, String(process.getuid?.() ?? "default")), key };
}
