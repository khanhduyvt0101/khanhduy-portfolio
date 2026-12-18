import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileHash, matchesAny, sha256 } from "./files.ts";
import { gitEnv } from "./git-env.ts";

export interface KeyedStep {
  run: string;
  cwd: string;
  inputs?: string[];
}

const MAX_RECORDS = 400;

/**
 * Inputs of every step: the kit a product carries, its config and its packs. A kit update that touches nothing else
 * therefore re-runs every step instead of producing an all-cached pass. Kit files no product step can read are left
 * out: docs and Markdown, and the autopilot runner (only its config types reach products, through `kit.config.ts`),
 * so a runner or docs fix does not re-run every native lane of the fleet.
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
 * Cache key of a step: its command, its directory and the content of every input file plus `GLOBAL_INPUTS`. A step
 * without `inputs` is keyed by the whole tree.
 */
export function stepKey(root: string, step: KeyedStep, files: string[]): string {
  const inputs = step.inputs?.length
    ? files.filter((f) => matchesAny(f, step.inputs ?? []) || matchesAny(f, GLOBAL_INPUTS))
    : files;
  const parts = inputs.map((f) => `${f}\0${fileHash(root, f)}`);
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
