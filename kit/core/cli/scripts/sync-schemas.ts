/**
 * Kit repo only: copies core/cli/schemas/*.schema.json (the source the CLI loads) to schemas/ at the repo root.
 * `--check` exits 1 when the copies are stale.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const from = resolve(import.meta.dir, "..", "schemas");
const to = resolve(import.meta.dir, "..", "..", "..", "schemas");
const checkOnly = process.argv.includes("--check");
const stale: string[] = [];
mkdirSync(to, { recursive: true });
for (const name of readdirSync(from).filter((file) => file.endsWith(".schema.json"))) {
  const source = readFileSync(join(from, name), "utf8");
  const target = join(to, name);
  if (existsSync(target) && readFileSync(target, "utf8") === source) continue;
  stale.push(name);
  if (!checkOnly) writeFileSync(target, source);
}
if (stale.length) console.log(`${checkOnly ? "stale" : "updated"}: ${stale.join(", ")}`);
process.exit(checkOnly && stale.length ? 1 : 0);
