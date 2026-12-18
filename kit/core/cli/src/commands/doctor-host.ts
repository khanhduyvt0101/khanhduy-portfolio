import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Finding } from "./doctor.ts";

/** Dirs where `*.prev*` / `*.bak*` copies are looked for (cli.md 13). */
const SYSTEM_BIN = ["/usr/local/bin", "/usr/local/sbin"];

/** The git work tree holding `path`, or null (walks up to `/` or a ceiling dir, as git does; cached per directory). */
function checkoutOf(path: string, cache: Map<string, string | null>, ceilings: string[]): string | null {
  let dir = dirname(path);
  const seen: string[] = [];
  while (true) {
    const known = cache.get(dir);
    if (known !== undefined) {
      for (const d of seen) cache.set(d, known);
      return known;
    }
    seen.push(dir);
    const hit = existsSync(join(dir, ".git")) ? dir : null;
    const parent = dirname(dir);
    if (hit || parent === dir || ceilings.includes(parent)) {
      for (const d of seen) cache.set(d, hit);
      return hit;
    }
    dir = parent;
  }
}

/**
 * cli.md 13: a PATH command must not run from a git checkout or work directory (whatever branch an agent left there
 * would run), and no backup copy may sit in the system bin dirs. Warnings of `kit doctor release` (Linux, macOS).
 */
export function pathFindings(
  pathVar: string | undefined,
  platform: string = process.platform,
  ceilingVar: string | undefined = process.env.GIT_CEILING_DIRECTORIES,
): Finding[] {
  if (platform === "win32") return [];
  const ceilings = (ceilingVar ?? "").split(":").filter(Boolean);
  const findings: Finding[] = [];
  const cache = new Map<string, string | null>();
  const dirs = [...new Set((pathVar ?? "").split(":").filter((d) => d.startsWith("/") && existsSync(d)))];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (SYSTEM_BIN.includes(dir) && /\.(prev|bak)/.test(name))
        findings.push({
          id: "path-backup-copy",
          severity: "warn",
          path,
          message: "backup copy on PATH; remove it (rollback is the previous release directory)",
        });
      let real: string;
      try {
        if (!lstatSync(path).isSymbolicLink()) continue;
        real = realpathSync(path);
      } catch {
        continue;
      }
      const checkout = checkoutOf(real, cache, ceilings);
      if (checkout)
        findings.push({
          id: "path-into-checkout",
          severity: "warn",
          path,
          message: `runs ${real} from the git checkout ${checkout}; link a release directory under /opt instead`,
        });
    }
  }
  return findings;
}
