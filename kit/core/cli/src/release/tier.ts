/**
 * Production downtime tiers of `kit release` (owner policy 12-18, release-contract.md rule 8).
 *   Tier B (default): web / products without real users. Minutes down are acceptable; failures still roll back.
 *   Tier A: products with real users (`release.tier: "A"` in kit.config). User-visible downtime: target 0, hard cap
 *     60 s per change, and only right after the update once the new version is fully built, staged and verified
 *     ready (the command touches `$KIT_READY` at that point) - never down while building or waiting, one drop per
 *     change. Before the command: a fresh backup (`release.backup`) and a tested rollback (`release.rollbackCheck`, a
 *     dry run or staging run of `release.rollback`); during it: an outside probe of `verify.url` every second, and a
 *     probe failing for 30 s in a row stops the command and runs `release.rollback` (no second try). One Tier A change
 *     at a time across the fleet. Breaking any of it is an incident: the product is held until `kit release reconcile`
 *     (root fix before its next Tier A change).
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { reachStatus } from "./reach.ts";

export type Tier = "A" | "B";

export interface TierConfig {
  tier?: Tier | string;
  backup?: string;
  rollback?: string;
  rollbackCheck?: string;
}

export const TIER_A = {
  /** user-visible seconds per change */
  capS: 60,
  /** consecutive probe failure that stops the command and rolls back */
  rollbackAfterS: 30,
  /** probe interval and timeout */
  everyMs: 1000,
  timeoutMs: 3000,
} as const;

/** The plan's tier errors: what a Tier A product must declare. Pure. */
export function tierErrors(tier: Tier, cfg: TierConfig | undefined, probeUrl: string | null | undefined): string[] {
  if (tier !== "A") return [];
  const out: string[] = [];
  if (!probeUrl) out.push("tier A needs verify.url: the outside probe during the release");
  if (!cfg?.backup?.trim()) out.push("tier A needs release.backup: a fresh backup / PITR point before every release");
  if (!cfg?.rollback?.trim())
    out.push("tier A needs release.rollback: the command that puts the previous version back");
  if (!cfg?.rollbackCheck?.trim())
    out.push("tier A needs release.rollbackCheck: the rollback path tested (dry run or staging) before every release");
  return out;
}

export function tierOf(cfg: TierConfig | undefined): Tier {
  return String(cfg?.tier ?? "B").toUpperCase() === "A" ? "A" : "B";
}

/** Probe samples -> what users saw. Pure: `add(ok, atMs, ready)` per sample, `stats()` at the end. */
export class DowntimeMeter {
  private downSince: number | null = null;
  private downMs = 0;
  private drops = 0;
  private beforeReady = 0;
  private last: number | null = null;

  /** One probe answer. Returns the length of the current failing streak (ms; 0 when up). */
  add(ok: boolean, atMs: number, ready: boolean): number {
    if (this.last !== null && this.downSince !== null) this.downMs += atMs - this.last;
    this.last = atMs;
    if (ok) {
      this.downSince = null;
      return 0;
    }
    if (this.downSince === null) {
      this.downSince = atMs;
      this.drops++;
      if (!ready) this.beforeReady++;
    }
    return atMs - this.downSince;
  }

  stats(): { downS: number; drops: number; dropsBeforeReady: number } {
    return { downS: Math.round(this.downMs / 100) / 10, drops: this.drops, dropsBeforeReady: this.beforeReady };
  }
}

/** The tier A breaches of one release, from the meter's stats (empty = within the policy). Pure. */
export function tierBreaches(
  s: { downS: number; drops: number; dropsBeforeReady: number },
  rolledBack: boolean,
): string[] {
  const out: string[] = [];
  if (s.downS > TIER_A.capS) out.push(`users saw ${s.downS} s down (cap ${TIER_A.capS} s)`);
  if (s.dropsBeforeReady) out.push(`down before the new version was ready (${s.dropsBeforeReady} drop(s))`);
  if (s.drops > 1) out.push(`${s.drops} drops in one change (one allowed)`);
  if (rolledBack) out.push(`probe failed ${TIER_A.rollbackAfterS} s in a row: stopped and rolled back`);
  return out;
}

/**
 * One Tier A change at a time across the fleet: `<stateDir>/locks/_tier-a.pid` ("<pid> <product> <ms>"), taken
 * without waiting; a file whose pid is gone is taken over. Returns the release function, or null + the holder.
 */
export function takeTierALock(
  stateDir: string,
  product: string,
  alive: (pid: number) => boolean,
): { release: (() => void) | null; holder: string } {
  const file = join(stateDir, "locks", "_tier-a.pid");
  mkdirSync(dirname(file), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, `${process.pid} ${product} ${Date.now()}\n`);
      closeSync(fd);
      return {
        release: () => {
          try {
            if (readFileSync(file, "utf8").split(" ")[0] === String(process.pid)) rmSync(file, { force: true });
          } catch {}
        },
        holder: "",
      };
    } catch {
      const text = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
      const pid = Number(text.split(" ")[0]);
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) return { release: null, holder: text };
      rmSync(file, { force: true });
    }
  }
  return { release: null, holder: "unknown" };
}

/**
 * `takeTierALock`, waiting up to `waitMs` for the change that holds it (another product's release, minutes): a run that
 * already merged its change must not end failed, unreleased, because two products released in the same minutes.
 */
export async function waitTierALock(
  stateDir: string,
  product: string,
  alive: (pid: number) => boolean,
  waitMs: number,
): Promise<ReturnType<typeof takeTierALock>> {
  const end = Date.now() + waitMs;
  for (;;) {
    const got = takeTierALock(stateDir, product, alive);
    if (got.release || Date.now() >= end) return got;
    await Bun.sleep(Math.max(50, Math.min(2000, end - Date.now())));
  }
}

/**
 * The outside probe during a Tier A command: GET `url` every second; `onBreach` is called once when it failed
 * `rollbackAfterS` in a row. `ready()` says whether the command has said the new version is ready ($KIT_READY).
 */
export function startProbe(
  url: string,
  ready: () => boolean,
  onBreach: () => void,
  fetcher: (u: string, ms: number) => Promise<boolean> = probeOnce,
  every: number = TIER_A.everyMs,
  rollbackAfterMs: number = TIER_A.rollbackAfterS * 1000,
): { stop: () => Promise<ReturnType<DowntimeMeter["stats"]>> } {
  const meter = new DowntimeMeter();
  let running = true;
  let breached = false;
  const loop = (async () => {
    while (running) {
      const t = Date.now();
      const ok = await fetcher(url, TIER_A.timeoutMs);
      const streak = meter.add(ok, Date.now(), ready());
      if (!breached && streak >= rollbackAfterMs) {
        breached = true;
        onBreach();
      }
      const wait = every - (Date.now() - t);
      if (running && wait > 0) await Bun.sleep(wait);
    }
  })();
  return {
    stop: async () => {
      running = false;
      await loop;
      return meter.stats();
    },
  };
}

async function probeOnce(url: string, ms: number): Promise<boolean> {
  const status = await reachStatus(url, ms);
  return status >= 200 && status < 300;
}

/** The product's `release` block of kit.config (tier and its commands); {} when there is none. */
export async function releaseConfig(root: string): Promise<TierConfig> {
  try {
    const raw = (await import(join(root, "kit.config.ts"))) as { default?: { release?: TierConfig } };
    return raw.default?.release ?? {};
  } catch {
    return {};
  }
}

/**
 * Stop every process whose environment carries `KIT_RELEASE_MARK=<mark>` (the runner's release command and its
 * children: the runner's exec has no handle on the group). Linux /proc; elsewhere a no-op. Returns how many.
 */
export function killMarked(mark: string, signal: NodeJS.Signals = "SIGTERM"): number {
  if (!mark || !existsSync("/proc")) return 0;
  const needle = `KIT_RELEASE_MARK=${mark}`;
  let n = 0;
  for (const pid of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(pid) || Number(pid) === process.pid) continue;
    try {
      if (!readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(needle)) continue;
      process.kill(Number(pid), signal);
      n++;
    } catch {}
  }
  return n;
}
