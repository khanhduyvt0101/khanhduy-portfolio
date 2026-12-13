#!/usr/bin/env bun
/**
 * pre-push hook (kit lefthook preset, `use_stdin`): the merge freeze while a release runs. A push to the base branch
 * is refused while the product's release lock (`<autopilot state>/locks/<product>._release.pid`, taken by the runner
 * before its merge and held through deploy + verify, and by `autopilot release`) has a live holder, unless the pusher
 * IS that release (a descendant of the holder, or `KIT_RELEASE_HOLDER` = the holder's pid). A merge landing in the
 * middle of a release made release tools fail on "main advanced" / "not the release commit" (2026-12-06/07).
 * Branch pushes always pass. No lock dir (another machine, another user) = nothing to enforce.
 *
 *   git pre-push stdin: <local ref> <local sha> <remote ref> <remote sha>
 * Env: KIT_AUTOPILOT_STATE (state dir), KIT_AUTOPILOT_PRODUCT (default: .kit/manifest.json product.id),
 * KIT_MAIN_BRANCH (default main; master is protected too).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function baseRefs(stdin: string, base: string): string[] {
  const protectedRefs = new Set([`refs/heads/${base}`, "refs/heads/main", "refs/heads/master"]);
  return stdin
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((w) => w.length >= 4 && protectedRefs.has(w[2] ?? ""))
    .map((w) => w[2] ?? "");
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Parent pid from /proc (Linux); null elsewhere. */
function parentOf(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return Number(after[1]) || null;
  } catch {
    return null;
  }
}

export function descendsFrom(pid: number, ancestor: number, parent = parentOf): boolean {
  for (let p: number | null = pid, n = 0; p && p > 1 && n < 64; p = parent(p), n++) if (p === ancestor) return true;
  return false;
}

/** The live release holder blocking this push, or null. */
export function blockingHolder(o: {
  stateDir: string;
  product: string;
  self: number;
  envHolder?: string;
  parent?: (pid: number) => number | null;
}): { pid: number; since: string } | null {
  const lock = join(o.stateDir, "locks", `${o.product}._release.pid`);
  if (!existsSync(lock)) return null;
  // A holder older than any release (6 h) is a hung run or a reused pid: the runner takes such a lock over too.
  if (Date.now() - statSync(lock).mtimeMs > 6 * 3600_000) return null;
  const [pidText = "", at = ""] = readFileSync(lock, "utf8").trim().split(/\s+/);
  const pid = Number.parseInt(pidText, 10);
  if (!(pid > 0) || !alive(pid)) return null;
  if (o.envHolder && Number(o.envHolder) === pid) return null;
  if (descendsFrom(o.self, pid, o.parent)) return null;
  const ms = Number(at);
  return { pid, since: ms > 1e12 ? new Date(ms).toISOString() : "?" };
}

if (import.meta.main) {
  const stdin = await Bun.stdin.text().catch(() => "");
  const base = process.env.KIT_MAIN_BRANCH || "main";
  const refs = baseRefs(stdin, base);
  if (!refs.length) process.exit(0);
  let product = process.env.KIT_AUTOPILOT_PRODUCT ?? "";
  if (!product) {
    try {
      product =
        (JSON.parse(readFileSync(".kit/manifest.json", "utf8")) as { product?: { id?: string } }).product?.id ?? "";
    } catch {
      process.exit(0);
    }
  }
  const stateDir = process.env.KIT_AUTOPILOT_STATE || join(homedir(), ".local", "state", "kit-autopilot");
  const block = product
    ? blockingHolder({ stateDir, product, self: process.pid, envHolder: process.env.KIT_RELEASE_HOLDER })
    : null;
  if (!block) process.exit(0);
  console.error(
    `release freeze: a release of ${product} is going (pid ${block.pid}, since ${block.since}); a push to ${refs.join(", ")} ` +
      "now would land in the middle of it. Wait for it to finish (or push a branch / open a PR); the runner merges after it.",
  );
  process.exit(1);
}
