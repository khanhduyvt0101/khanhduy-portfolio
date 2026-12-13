import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Whether bun.lock still matches the package.json files (`bun install --frozen-lockfile --dry-run`: nothing is
 * written). A Kit sync that adds a workspace package and no lockfile line passed every gate, then every autopilot run
 * of that product failed its warm step (`bun install --frozen-lockfile`: "lockfile had changes"). Only that verdict
 * counts: no lockfile, no bun, a registry that cannot be reached or a timeout is not a drift (the install step that
 * needs them reports those itself).
 */
export function lockfileDrift(
  root: string,
  run: (cwd: string) => { code: number | null; out: string } = dryRun,
): string | null {
  if (!existsSync(join(root, "bun.lock")) || !existsSync(join(root, "package.json"))) return null;
  const r = run(root);
  if (r.code === 0 || !/lockfile had changes/i.test(r.out)) return null;
  return "bun.lock does not match package.json (a package or workspace changed without its lockfile): run `bun install` and commit bun.lock";
}

function dryRun(cwd: string): { code: number | null; out: string } {
  try {
    const p = Bun.spawnSync(["bun", "install", "--frozen-lockfile", "--dry-run"], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120_000,
    });
    return { code: p.exitCode, out: `${p.stdout.toString()}${p.stderr.toString()}` };
  } catch {
    return { code: null, out: "" };
  }
}
