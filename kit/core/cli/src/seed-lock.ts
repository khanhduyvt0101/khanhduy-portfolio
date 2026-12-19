import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeText } from "./fsx.ts";
import { packsDir } from "./lanes.ts";
import { applyTokens, type Tokens } from "./tokens.ts";

/** A pack's seed lockfile: the `bun.lock` of a fresh product with that pack, product id as tokens. */
export const SEED_LOCK = "seed.lock";

/** Placeholder product id the seed is generated with (`scripts/seed-lock.ts`), turned into tokens when saved. */
export const SEED_PRODUCT = "seedlockproduct";

/** The seed of the first listed pack that ships one. */
export function seedLockOf(kitRoot: string, platforms: string[]): string | undefined {
  for (const id of platforms) {
    const file = join(packsDir(kitRoot), id, SEED_LOCK);
    if (existsSync(file)) return file;
  }
  return undefined;
}

/**
 * A new product starts from a known-good lockfile: `bun install` then reuses its resolved versions instead of
 * resolving every range anew under the 3-day minimum release age, which fails for days whenever a dependency's newest
 * release asks for a sibling published too recently. Never replaces a lockfile the product has.
 */
export function writeSeedLock(
  kitRoot: string,
  root: string,
  platforms: string[],
  tokens: Tokens,
  dryRun = false,
): string | undefined {
  const seed = seedLockOf(kitRoot, platforms);
  const target = join(root, "bun.lock");
  if (!seed || existsSync(target)) return undefined;
  if (!dryRun) writeText(target, applyTokens(readFileSync(seed, "utf8"), tokens));
  return "bun.lock";
}

/** Generated lock text -> seed text: the placeholder product id becomes the template tokens. */
export function tokenizeSeed(lock: string): string {
  return lock.replaceAll(`"@${SEED_PRODUCT}/`, '"@__SCOPE__/').replaceAll(SEED_PRODUCT, "__PRODUCT_ID__");
}
