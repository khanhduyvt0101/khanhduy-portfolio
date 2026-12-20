/**
 * Fleet lanes state (`docs/standards/autopilot.md` rule 19): every file lives under `<stateDir>/fleet/`.
 *
 * - `manifest.json`  what every product schedules (written by `kit-fleet install`, or `autopilot fleet manifest
 *                    --write` from the installed scheduler jobs): entries with job, kind, lane, cron, shim
 * - `owners.json`    per (product, lane) who runs it: `legacy` (the product's own scheduler jobs), `shadow` (lanes
 *                    decide and record, start nothing), `fleet` (lanes decide, `dispatch` starts)
 * - `queue.db`       the durable queue (`items`), shadow decisions (`shadow`), lane evaluations (`evals`), ticks
 * - `breakers.json`, `status.json`, `paused/<p>[.<lane|job>]`
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "../util.ts";
import { parseCron, period } from "./cron.ts";

export const LANES = ["care", "release", "growth", "custom", "digest", "platform"] as const;
export type Lane = (typeof LANES)[number];
export const FLEET_JOBS = [
  "kit-lane-care",
  "kit-lane-release",
  "kit-lane-growth",
  "kit-lane-custom",
  "kit-lane-digest",
  "kit-lane-platform",
  "kit-dispatch",
  "kit-reaper",
] as const;
export type FleetJob = (typeof FLEET_JOBS)[number];

/** Each fleet job's own cron (UTC), check-in margin (min) and tick budget (ms). */
export const JOB_SPEC: Record<FleetJob, { cron: string; marginMin: number; budgetMs: number }> = {
  "kit-lane-care": { cron: "*/10 * * * *", marginMin: 15, budgetMs: 120_000 },
  "kit-lane-release": { cron: "20 * * * *", marginMin: 70, budgetMs: 300_000 },
  "kit-lane-growth": { cron: "*/30 * * * *", marginMin: 40, budgetMs: 300_000 },
  "kit-lane-custom": { cron: "*/15 * * * *", marginMin: 20, budgetMs: 300_000 },
  "kit-lane-digest": { cron: "3 * * * *", marginMin: 70, budgetMs: 300_000 },
  "kit-lane-platform": { cron: "*/10 * * * *", marginMin: 15, budgetMs: 120_000 },
  "kit-dispatch": { cron: "* * * * *", marginMin: 5, budgetMs: 50_000 },
  "kit-reaper": { cron: "*/15 * * * *", marginMin: 20, budgetMs: 300_000 },
};
export const laneJob = (lane: Lane) => `kit-lane-${lane}` as FleetJob;
/** How far back a lane looks the first time it evaluates a product (never replays history). */
export const laneIntervalMs = (lane: Lane) =>
  ({ care: 10, release: 60, growth: 30, custom: 15, digest: 60, platform: 10 })[lane] * 60_000;

export type Mode = "legacy" | "shadow" | "fleet";
export type Entry = {
  id: string;
  job: string;
  kind: string;
  lane: Lane;
  priority: number;
  cron: string;
  timeoutS?: number;
  /** Least seconds between two shipped runs (the job's `minIntervalH`): host tools (kit-sla) read it from here. */
  minIntervalS?: number;
  shim: string;
  /** Held off on purpose (the product paused the job before the fleet took it over): lanes never enqueue it. */
  paused?: boolean;
  /** When the entry (or its current cron) entered the manifest (kit-fleet): earlier slots are not expected to run. */
  addedAt?: string;
};
export type ProductManifest = {
  repo: string;
  platform?: boolean;
  configHash?: string;
  /** The product's opt-out (`autopilot.fleet` in kit.config): such lanes stay `legacy` whatever owners.json says. */
  fleet?: { off?: boolean; lanes?: Partial<Record<string, boolean>> };
  entries: Entry[];
};
export type Manifest = { version: 1; generatedAt: string; products: Record<string, ProductManifest> };
export type LaneOwner = {
  mode: Mode;
  since?: string;
  oldPausedAt?: string;
  deleteAfter?: string;
  /** Set by `kit-fleet purge-old` once the paused old scheduler jobs are deleted. */
  purgedAt?: string;
};
export type Owners = Record<string, Partial<Record<Lane, LaneOwner>>>;

export const fleetDir = (stateDir: string) => join(stateDir, "fleet");

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export const readManifest = (stateDir: string): Manifest | null =>
  readJson<Manifest | null>(join(fleetDir(stateDir), "manifest.json"), null);

/**
 * The manifest and owners as the dispatcher must see them: `ok: false` when either file is missing or cannot be read
 * (a writer mid-rename, a bad edit). The dispatcher then holds everything; it drops an item only on a positive
 * answer ("this lane is legacy now"), never because a file could not be read.
 */
export function readControl(
  stateDir: string,
): { ok: true; manifest: Manifest; owners: Owners } | { ok: false; why: string } {
  try {
    const manifest = JSON.parse(readFileSync(join(fleetDir(stateDir), "manifest.json"), "utf8")) as Manifest;
    const owners = JSON.parse(readFileSync(join(fleetDir(stateDir), "owners.json"), "utf8")) as Owners;
    if (!manifest?.products || typeof owners !== "object" || !owners) return { ok: false, why: "bad shape" };
    return { ok: true, manifest, owners };
  } catch (e) {
    return { ok: false, why: e instanceof Error ? e.message : String(e) };
  }
}
export function writeManifest(stateDir: string, m: Manifest) {
  mkdirSync(fleetDir(stateDir), { recursive: true });
  writeAtomic(join(fleetDir(stateDir), "manifest.json"), `${JSON.stringify(m, null, 2)}\n`);
}
export const readOwners = (stateDir: string): Owners => readJson<Owners>(join(fleetDir(stateDir), "owners.json"), {});
export const modeOf = (owners: Owners, product: string, lane: Lane, pm?: ProductManifest | null): Mode =>
  pm?.fleet?.off || pm?.fleet?.lanes?.[lane] === false ? "legacy" : (owners[product]?.[lane]?.mode ?? "legacy");

const MIN = 60_000;
/** How long a queued item may wait before it is dropped (stale urgent work is not replayed hours later). */
export function ttlMs(e: Entry, now: number): number {
  if (e.priority === 0) return 45 * MIN;
  if (e.lane === "care" || e.lane === "platform") return Math.min(6 * 3600_000, Math.max(30 * MIN, periodOf(e, now)));
  return 24 * 3600_000;
}
export function periodOf(e: Entry, now: number): number {
  try {
    return period(parseCron(e.cron), now);
  } catch {
    return 3600_000;
  }
}

/**
 * How long a due slot of this job may wait in a fleet lane's queue before it starts (its TTL; past it the reaper's
 * freshness check owns the slot: dropped/expired, "expected step did not run"). 0 when no fleet lane runs the job
 * (legacy or shadow lane, not in the manifest, no fleet state): its scheduler starts it on the slot. The job's Watch
 * dead-man adds this to its margin, or a slot the dispatcher holds for leases under load shows as `missed`.
 */
export function queueWaitMs(stateDir: string, product: string, job: string, now: number): number {
  const pm = readManifest(stateDir)?.products?.[product];
  const e = pm?.entries?.find((x) => x.job === job);
  if (!pm || !e) return 0;
  return modeOf(readOwners(stateDir), product, e.lane, pm) === "fleet" ? ttlMs(e, now) : 0;
}

/**
 * Why a product (or one of its lanes or jobs) must not start now: the host kill switches `PAUSED` / `PAUSED.<p>`
 * and the fleet pause flags `fleet/paused/<p>` / `fleet/paused/<p>.<lane-or-job>` (`kit-fleet pause`). Null = free.
 */
export function pausedFlag(stateDir: string, product: string, lane: string, job: string): string | null {
  const files = [
    join(stateDir, "PAUSED"),
    join(stateDir, `PAUSED.${product}`),
    join(fleetDir(stateDir), "paused", product),
    join(fleetDir(stateDir), "paused", `${product}.${lane}`),
    join(fleetDir(stateDir), "paused", `${product}.${job}`),
  ];
  const hit = files.find((f) => existsSync(f));
  return hit ? hit.slice(stateDir.length + 1) : null;
}

/**
 * The host-wide hold `<state>/PAUSED` (a person's kill switch, or `kit-fleet gateway-guard --wait` while it waits for
 * runs to end before a restart). Lanes do not evaluate while it is set, so the slots that fire meanwhile run once it
 * is lifted instead of being skipped for good. A guard mark (`gateway-guard <pid>`) whose process is gone is a hold
 * nobody will lift (the guard was killed): it is removed and does not count.
 */
export function hostHold(stateDir: string): string | null {
  const f = join(stateDir, "PAUSED");
  let text: string;
  try {
    text = readFileSync(f, "utf8");
  } catch {
    return null;
  }
  const guard = /^gateway-guard (\d+)\s*$/.exec(text);
  if (guard && !existsSync(`/proc/${Number(guard[1])}`)) {
    try {
      // only the stale mark we read (a fresh guard may have written its own meanwhile)
      if (readFileSync(f, "utf8") === text) rmSync(f, { force: true });
    } catch {}
    return null;
  }
  return "PAUSED";
}

export type Breaker = { openedAt: number; until: number; fails: number; reason: string };
export const readBreakers = (stateDir: string): Record<string, Breaker> =>
  readJson<Record<string, Breaker>>(join(fleetDir(stateDir), "breakers.json"), {});
export function writeBreakers(stateDir: string, b: Record<string, Breaker>) {
  mkdirSync(fleetDir(stateDir), { recursive: true });
  writeAtomic(join(fleetDir(stateDir), "breakers.json"), `${JSON.stringify(b, null, 2)}\n`);
}
/** Open breakers of one product job (any failure class), with `until` in the future. */
export const openBreakers = (b: Record<string, Breaker>, product: string, job: string, now: number) =>
  Object.entries(b)
    .filter(([k, v]) => k.startsWith(`${product}|${job}|`) && v.until > now)
    .map(([k, v]) => ({ class: k.split("|")[2] ?? "", ...v }));

const SCHEMA = `
create table if not exists items (
  key text primary key, product text not null, job text not null, entry text not null, lane text not null,
  kind text not null, priority integer not null, slot integer not null, enqueued_at integer not null,
  not_before integer not null, expires_at integer not null, attempt integer not null default 0,
  state text not null, unit text, started_at integer, ended_at integer, outcome text, reason text
);
create index if not exists items_state on items (state, priority);
create index if not exists items_job on items (product, job, state);
create table if not exists shadow (
  key text primary key, product text not null, job text not null, lane text not null, slot integer not null,
  decided_at integer not null, would text not null
);
create index if not exists shadow_slot on shadow (product, job, slot);
create table if not exists evals (lane text not null, product text not null, at integer not null, ok integer not null,
  note text not null default '', primary key (lane, product));
create table if not exists ticks (name text not null, at integer not null, ms integer not null, ok integer not null,
  note text not null default '');
create index if not exists ticks_at on ticks (name, at);
`;

export function openQueue(stateDir: string): Database {
  mkdirSync(fleetDir(stateDir), { recursive: true });
  const db = new Database(join(fleetDir(stateDir), "queue.db"), { create: true });
  db.exec("pragma busy_timeout = 10000");
  db.exec("pragma journal_mode = wal");
  db.exec(SCHEMA);
  return db;
}

export type Item = {
  key: string;
  product: string;
  job: string;
  entry: string;
  lane: Lane;
  kind: string;
  priority: number;
  slot: number;
  enqueued_at: number;
  not_before: number;
  expires_at: number;
  attempt: number;
  state: "queued" | "running" | "done" | "dropped" | "expired";
  unit: string | null;
  started_at: number | null;
  ended_at: number | null;
  outcome: string | null;
  reason: string | null;
};

export function noteTick(db: Database, name: string, at: number, ms: number, ok: boolean, note = "") {
  db.query("insert into ticks (name, at, ms, ok, note) values (?, ?, ?, ?, ?)").run(name, at, ms, ok ? 1 : 0, note);
}

/**
 * Why a run of `job` must not be started again now by a path other than the dispatcher (`autopilot retry`, the
 * follow-up job's re-runs): the same pause flags and open breakers the dispatcher checks at claim time. Null = free.
 * Missing fleet files = no fleet hold (a host without lanes keeps its own runner checks).
 */
export function fleetHold(stateDir: string, product: string, job: string, now = Date.now()): string | null {
  const lane = readManifest(stateDir)?.products[product]?.entries.find((e) => e.job === job)?.lane ?? "-";
  const flag = pausedFlag(stateDir, product, lane, job);
  if (flag) return `paused (${flag})`;
  const open = openBreakers(readBreakers(stateDir), product, job, now);
  return open.length
    ? `breaker ${open.map((b) => `${b.class} until ${new Date(b.until).toISOString().slice(0, 16)}Z`).join(", ")}`
    : null;
}

/** `<state>/started/<p>.<job>`: touched by the runner when a run of the job starts (lanes compare slots with it). */
export const startedPath = (stateDir: string, product: string, job: string) =>
  join(stateDir, "started", `${product}.${job}`);
