import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { KitConfig } from "../../config/src/index.ts";
import { readText, writeText } from "./fsx.ts";
import { extractBlocks, replaceBlock } from "./managed.ts";

/** The managed block whose content comes from the platform repo (`agents/AGENTS.block.md`), not from the kit. */
export const COMPANY_BLOCK = "company";

export interface CompanySync {
  /** `not-configured`: no platform path known. `missing`: AGENTS.md has no `company` markers. */
  state: "updated" | "unchanged" | "missing" | "not-configured";
  platform: string | null;
  hint: string;
}

/** Platform checkout: `$KIT_PLATFORM`, else `platform` in kit.config.ts, else the directory of the configured `fleet.json`. */
export function platformDir(root: string, config: KitConfig): string | null {
  const configured = process.env.KIT_PLATFORM ?? config.platform ?? (config.fleet ? dirname(config.fleet) : undefined);
  if (!configured) return null;
  const dir = resolve(root, configured);
  return existsSync(join(dir, "agents", "AGENTS.block.md")) ? dir : null;
}

/** Compares (and with `write`, rewrites) the `company` block of AGENTS.md against the platform repo. */
export function companyBlock(root: string, config: KitConfig, write: boolean): CompanySync {
  const platform = platformDir(root, config);
  if (!platform)
    return { state: "not-configured", platform: null, hint: "set `platform` in kit.config.ts or KIT_PLATFORM" };
  const body = extractBlocks(readText(join(platform, "agents", "AGENTS.block.md")) ?? "").get(COMPANY_BLOCK);
  const target = readText(join(root, "AGENTS.md"));
  const hint = "kit update --apply-pristine";
  if (!body) return { state: "not-configured", platform, hint: "agents/AGENTS.block.md has no `company` block" };
  const current = target === null ? undefined : extractBlocks(target).get(COMPANY_BLOCK);
  if (target === null || current === undefined)
    return {
      state: "missing",
      platform,
      hint: "add `<!-- kit:begin company -->` and `<!-- kit:end company -->` to AGENTS.md",
    };
  if (current.join("\n") === body.join("\n")) return { state: "unchanged", platform, hint };
  if (write) writeText(join(root, "AGENTS.md"), replaceBlock(target, COMPANY_BLOCK, body) ?? target);
  return { state: "updated", platform, hint };
}
