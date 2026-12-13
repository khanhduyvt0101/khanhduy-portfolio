import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Root AGENTS.md cap (read in full at the start of every agent session). */
export const AGENTS_MAX_BYTES = 4096;
/**
 * Bytes the kit-owned blocks (`kit:begin rules` + `kit:begin company`, markers included) may take, so every product
 * keeps `AGENTS_MAX_BYTES - KIT_BLOCKS_MAX_BYTES` for its own prose. A kit change that grows the rules block, or a
 * platform `agents/AGENTS.block.md` that grows the company block, past it fails the kit's own check (and
 * `kit update` in the product) instead of pushing products over the cap at the next fleet sync.
 */
export const KIT_BLOCKS_MAX_BYTES = 2048;

export type AgentsBudget = { bytes: number; kitBytes: number; productBytes: number };

const BLOCK = /^[^\n]*kit:begin ([\w-]+)[^\n]*\n[\s\S]*?^[^\n]*kit:end \1[^\n]*(\n|$)/gm;

/** Bytes of an AGENTS.md text, split into kit-owned blocks and product prose. */
export function agentsBudget(text: string): AgentsBudget {
  const bytes = Buffer.byteLength(text);
  let kitBytes = 0;
  for (const m of text.matchAll(BLOCK)) kitBytes += Buffer.byteLength(m[0]);
  return { bytes, kitBytes, productBytes: bytes - kitBytes };
}

/** Why the product's AGENTS.md breaks the budget (one line, says whose bytes to cut), or null. */
export function agentsOverBudget(root: string): string | null {
  const path = join(root, "AGENTS.md");
  if (!existsSync(path)) return null;
  const b = agentsBudget(readFileSync(path, "utf8"));
  if (b.kitBytes > KIT_BLOCKS_MAX_BYTES)
    return `AGENTS.md kit blocks are ${b.kitBytes} B > ${KIT_BLOCKS_MAX_BYTES} B (kit rules + company block grew: fix it in the kit/platform, not in the product)`;
  if (b.bytes > AGENTS_MAX_BYTES)
    return `AGENTS.md is ${b.bytes} B > ${AGENTS_MAX_BYTES} B: product prose ${b.productBytes} B, budget ${AGENTS_MAX_BYTES - b.kitBytes} B next to the kit blocks (${b.kitBytes} B). Move product detail to docs/ or package AGENTS.md files`;
  return null;
}
