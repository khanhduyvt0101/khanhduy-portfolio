/**
 * Fleet lanes (`docs/standards/autopilot.md` rule 19): a handful of host-wide scheduler jobs instead of one
 * scheduler job per product job. Lanes decide, the dispatcher admits, units execute.
 *
 * - `lane run <lane>`  every product whose lane is `shadow`/`fleet`: each of the lane's entries that fired since the
 *                      product's last evaluation is queued once (newest slot; one pending item per job). Zero tokens.
 * - `dispatch`         the only process that starts fleet work: admits queued items by priority (with aging that
 *                      also lowers the leases an item needs before its TTL: `agedRank`, `leasesNeeded`),
 *                      host leases (2 kept for urgent/support), one writing run per product, breakers, pause flags,
 *                      then starts the entry's bounded shim (same transient unit as the product's own scheduler job).
 *                      While work is held for capacity it looks again every 2 s until the tick's budget ends.
 * - `reap`             running items whose unit is gone are done (dispatch settles them sooner), stale items expire,
 *                      breakers are recomputed from the ledger, `status.json` is written and per-product freshness
 *                      check-ins go to Watch.
 *
 * Every tick checks in to its Watch monitor (`kit-lane-<lane>`, `kit-dispatch`, `kit-reaper`) and never fails the
 * scheduler job for one product's problem: a product's error is a status line, the next tick tries again.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { hostSetting } from "../keywords.ts";
import { writeAtomic } from "../util.ts";
import { firings, nextFiring, parseCron, period } from "./cron.ts";
import { LIGHT_KINDS, WRITER_KINDS } from "./lanes.ts";
import {
  type Breaker,
  type Entry,
  FLEET_JOBS,
  type FleetJob,
  fleetDir,
  hostHold,
  type Item,
  JOB_SPEC,
  LANE_INTERVAL_MS,
  LANES,
  type Lane,
  laneJob,
  type Manifest,
  type Mode,
  modeOf,
  noteTick,
  type Owners,
  openBreakers,
  openQueue,
  type ProductManifest,
  pausedFlag,
  periodOf,
  readBreakers,
  readControl,
  readManifest,
  readOwners,
  startedPath,
  ttlMs,
  writeBreakers,
} from "./state.ts";

export type Deps = {
  now: () => number;
  env: Record<string, string | undefined>;
  /** Active `kit-ap-*` units of the host. */
  units: () => string[];
  /** Start one entry's shim; returns the exit code (the shim returns at once, systemd runs the job). */
  start: (shim: string) => { code: number; out: string };
  /** One Watch batch of check-ins (fire and forget). */
  checkIn: (items: CheckIn[]) => Promise<boolean>;
  log: (line: string) => void;
  /** Wait between two dispatch passes of one tick; without it a tick is one pass. */
  sleep?: (ms: number) => Promise<void>;
  /** The `kit-ap-*` unit a lease holder's pid runs in (default: its cgroup, `unitOfPid`). */
  leaseUnit?: (pid: number) => string | null;
  /** Host scheduler file + Watch project per product, for the Hub's `autopilot.fleet` event (cli.ts fills it). */
  host?: { jobsFile?: string; projects?: Record<string, string> };
  /** Sends one `autopilot.fleet` event (fire and forget); default = POST to the fleet's Watch project. */
  event?: (props: Record<string, unknown>, hash: string) => Promise<boolean>;
};
export type CheckIn = { slug: string; ok: boolean; message: string; schedule: string; marginMin: number };

/**
 * Units of a `systemctl list-units --plain` answer that still run: every state but the two that say the unit ended, so
 * a state this list does not know keeps its lease.
 */
export const activeUnits = (out: string): string[] =>
  out
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter(([u, , active]) => u?.startsWith("kit-ap-") && active !== "inactive" && active !== "failed")
    .map(([u]) => (u as string).replace(/\.service$/, ""));

export function realDeps(env: Record<string, string | undefined> = process.env): Deps {
  return {
    now: () => Date.now(),
    env,
    units: () => {
      const r = spawnSync("systemctl", ["list-units", "kit-ap-*", "--no-legend", "--plain"], {
        encoding: "utf8",
        timeout: 20_000,
      });
      // an unanswered list is not "nothing runs": reap would settle live runs and dispatch would over-start (both
      // catch this and hold for the tick)
      if (r.error || r.status !== 0)
        throw new Error(`systemctl list-units failed: ${r.error?.message ?? `exit ${r.status}`}`);
      return activeUnits(r.stdout ?? "");
    },
    start: (shim) => {
      const r = spawnSync("bash", [shim], {
        encoding: "utf8",
        timeout: 60_000,
        env: { HOME: env.HOME ?? "/root", PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
      });
      return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().slice(-300) };
    },
    checkIn: (items) => sendCheckIns(items, env),
    log: (line) => console.log(line),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    event: (props, hash) => sendFleetEvent(props, hash, env),
  };
}

/** One `autopilot.fleet` event (contract v1-hub): distinct id `fleet`, props = status.json. */
export const fleetEventItem = (props: Record<string, unknown>, hash: string, ts: string) => ({
  type: "event",
  uuid: uuidFrom(`fleet:autopilot.fleet:${hash}:${ts}`),
  name: "autopilot.fleet",
  distinct_id: "fleet",
  ts,
  environment: "production",
  // a server sender (never marked as in-house QA traffic from our IPs -> dev) and no person (never a user)
  props: { ...props, hash, $lib: "collector/kit-fleet", is_internal: true },
});

export async function sendFleetEvent(
  props: Record<string, unknown>,
  hash: string,
  env: Record<string, string | undefined>,
): Promise<boolean> {
  const url = hostSetting("KIT_FLEET_WATCH_URL", env) ?? env.WATCH_URL;
  const key = hostSetting("KIT_FLEET_WATCH_KEY", env);
  if (!url || !key || env.KIT_FLEET_EVENTS === "off") return false;
  const ts = new Date().toISOString();
  const item = fleetEventItem(props, hash, ts);
  const res = await fetch(`${url.replace(/\/+$/, "")}/v1/batch`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ items: [item] }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  return !!res?.ok;
}

function uuidFrom(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Check-ins of the fleet jobs and product freshness: one POST, the host's fleet key decides the Watch project. */
export async function sendCheckIns(items: CheckIn[], env: Record<string, string | undefined>): Promise<boolean> {
  const url = hostSetting("KIT_FLEET_WATCH_URL", env) ?? env.WATCH_URL;
  const key = hostSetting("KIT_FLEET_WATCH_KEY", env);
  if (!url || !key || !items.length || env.KIT_FLEET_EVENTS === "off") return false;
  const ts = new Date().toISOString();
  const body = {
    items: items.map((c) => ({
      type: "check_in",
      monitor_slug: c.slug,
      status: c.ok ? "ok" : "error",
      ts,
      message: c.message.slice(0, 200),
      environment: "production",
      monitor_config: {
        schedule: c.schedule,
        timezone: "UTC",
        checkin_margin: c.marginMin,
        max_runtime: Math.max(10, c.marginMin),
      },
    })),
  };
  const res = await fetch(`${url.replace(/\/+$/, "")}/v1/batch`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  return !!res?.ok;
}

const MIN = 60_000;
/** The retry markers (`<state>/retry/<p>.<job>.json`) of a product whose next try is due. */
export function dueRetries(stateDir: string, product: string, now: number): string[] {
  const dir = join(stateDir, "retry");
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.startsWith(`${product}.`) || !f.endsWith(".json")) continue;
    try {
      const m = JSON.parse(readFileSync(join(dir, f), "utf8")) as { next_at?: number };
      if ((m.next_at ?? 0) <= now) out.push(f.slice(product.length + 1, -5));
    } catch {}
  }
  return out;
}

export type LaneResult = { lane: Lane; shadow: boolean; enqueued: string[]; skipped: string[]; errors: string[] };

/**
 * One lane tick. `force` = shadow for every product (whatever owners.json says), for a dry evaluation.
 */
export async function runLane(
  stateDir: string,
  lane: Lane,
  deps: Deps,
  o: { shadow?: boolean; product?: string; budgetMs?: number } = {},
): Promise<LaneResult> {
  const t0 = deps.now();
  const res: LaneResult = { lane, shadow: !!o.shadow, enqueued: [], skipped: [], errors: [] };
  const manifest = readManifest(stateDir);
  const owners = readOwners(stateDir);
  const db = openQueue(stateDir);
  const budget = o.budgetMs ?? JOB_SPEC[laneJob(lane)].budgetMs;
  try {
    if (!manifest) {
      res.errors.push("no fleet/manifest.json (kit-fleet install writes it)");
      return res;
    }
    // host hold (kill switch / gateway guard): evaluate nothing and keep each window where it is, so the slots that
    // fire during the hold run once it is lifted (a skipped daily/weekly slot would otherwise be lost until next time)
    const hold = o.shadow ? null : hostHold(stateDir);
    if (hold) {
      res.skipped.push(`held: host ${hold} (windows kept; due slots run after the hold)`);
      return res;
    }
    const products = Object.keys(manifest.products).sort();
    // rotate the order every tick so a slow product never always delays the same others
    const shift = Math.floor(t0 / MIN) % Math.max(1, products.length);
    for (const product of [...products.slice(shift), ...products.slice(0, shift)]) {
      if (o.product && product !== o.product) continue;
      if (deps.now() - t0 > budget) {
        res.errors.push(`${product}: tick budget ${budget} ms used up; next tick`);
        continue;
      }
      const pm = manifest.products[product];
      if (!pm) continue;
      const mode: Mode = o.shadow ? "shadow" : modeOf(owners, product, lane, pm);
      const at = deps.now();
      if (mode === "legacy") {
        // the window moves on while the product's own jobs run the lane: a later move to `fleet` never replays it
        db.query("insert or replace into evals (lane, product, at, ok, note) values (?, ?, ?, 1, 'legacy')").run(
          lane,
          product,
          at,
        );
        continue;
      }
      try {
        const bad = evalProduct(db, stateDir, lane, product, pm.entries, mode, at, res);
        for (const b of bad) res.errors.push(`${product}: ${b}`);
        db.query("insert or replace into evals (lane, product, at, ok, note) values (?, ?, ?, ?, ?)").run(
          lane,
          product,
          at,
          bad.length ? 0 : 1,
          bad.join("; ").slice(0, 300),
        );
      } catch (e) {
        // the window does NOT move: the next tick evaluates these slots again (a locked queue loses nothing)
        const msg = e instanceof Error ? e.message : String(e);
        res.errors.push(`${product}: ${msg}`);
        db.query("update evals set ok = 0, note = ? where lane = ? and product = ?").run(
          msg.slice(0, 300),
          lane,
          product,
        );
      }
    }
    return res;
  } finally {
    const ms = deps.now() - t0;
    noteTick(db, laneJob(lane), t0, ms, !res.errors.length, res.errors.join("; ").slice(0, 500));
    db.close();
    await deps.checkIn([checkInOf(laneJob(lane), !res.errors.length, summary(res))]).catch(() => false);
  }
}

const summary = (r: LaneResult) =>
  `${r.shadow ? "shadow " : ""}queued ${r.enqueued.length}, skipped ${r.skipped.length}${r.errors.length ? `, errors: ${r.errors.join("; ")}` : ""}`;

export const checkInOf = (job: FleetJob, ok: boolean, message: string): CheckIn => ({
  slug: job,
  ok,
  message,
  schedule: JOB_SPEC[job].cron,
  marginMin: JOB_SPEC[job].marginMin,
});

/**
 * Time (ms) the product's runner last started `job`: `<state>/started/<p>.<job>` (touched at the start of every run).
 * A runner older than that marker only writes `<state>/last/<p>.<job>.json`, at the END of the run: its mtime is the
 * fallback (a run ending after the next slot then hides that slot; the marker exists from the first newer run on).
 */
export function lastStart(stateDir: string, product: string, job: string): number {
  for (const f of [startedPath(stateDir, product, job), join(stateDir, "last", `${product}.${job}.json`)])
    try {
      return statSync(f).mtimeMs;
    } catch {}
  return 0;
}

/** Evaluates one product's entries of the lane at `now`; returns per-entry problems (the other entries still ran). */
function evalProduct(
  db: Database,
  stateDir: string,
  lane: Lane,
  product: string,
  entries: Entry[],
  mode: Mode,
  now: number,
  res: LaneResult,
): string[] {
  const bad: string[] = [];
  const last = db
    .query<{ at: number }, [string, string]>("select at from evals where lane = ? and product = ?")
    .get(lane, product);
  const from = last ? Math.max(last.at, now - 24 * 3600_000) : now - LANE_INTERVAL_MS;
  const mine = entries.filter((e) => e.lane === lane);
  const retries = lane === "care" || lane === "platform" ? dueRetries(stateDir, product, now) : [];
  for (const e of mine) {
    // an on-demand entry (no schedule: started by its own trigger) is never due and never "missed"
    if (!e.cron?.trim()) continue;
    let fired: number[];
    try {
      fired = firings(parseCron(e.cron), from, now);
    } catch (err) {
      bad.push(`${e.job}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    let slot = fired.at(-1) ?? null;
    let why = "";
    // a retry runs the jobs whose markers are due: it ranks like the most urgent of them, so a woken support or
    // urgent run is not held behind the reserved leases for the retry entry's own low rank until its TTL ends
    let priority = e.priority;
    if (e.job === "retry")
      for (const j of retries) priority = Math.min(priority, mine.find((x) => x.job === j)?.priority ?? priority);
    if (e.job === "retry") {
      // the queue replaces the busy retry: run `autopilot retry` only when a marker of this product is due
      if (mode === "fleet") slot = retries.length ? Math.floor(now / MIN) * MIN : null;
      else if (slot !== null) why = "skip:retry-replaced";
    }
    if (slot === null) continue;
    if (e.paused) why ||= "skip:paused-entry";
    // the job already started at or after this slot (its own scheduler job fired it just before a cut-over, or a
    // person ran it): never a second run for the same slot
    if (mode === "fleet" && e.job !== "retry" && lastStart(stateDir, product, e.job) >= slot)
      why ||= "skip:already-ran";
    const flag = pausedFlag(stateDir, product, lane, e.job);
    if (flag) why ||= `skip:paused(${flag})`;
    const key = `${product}|${e.job}|${new Date(slot).toISOString().slice(0, 16)}`;
    if (mode === "shadow") {
      db.query(
        "insert or ignore into shadow (key, product, job, lane, slot, decided_at, would) values (?, ?, ?, ?, ?, ?, ?)",
      ).run(key, product, e.job, lane, slot, now, why || "enqueue");
      (why ? res.skipped : res.enqueued).push(key);
      continue;
    }
    if (why) {
      // a slot skipped for a pause flag is a decision: recorded, so freshness never calls it "did not run" later
      if (flag)
        db.query(
          `insert or ignore into items (key, product, job, entry, lane, kind, priority, slot, enqueued_at, not_before,
            expires_at, attempt, state, ended_at, reason) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'dropped', ?, ?)`,
        ).run(key, product, e.job, e.id, lane, e.kind, e.priority, slot, now, now, now, now, why);
      res.skipped.push(`${key} ${why}`);
      continue;
    }
    // one pending item per job: a queued one already covers this slot (missed windows never pile up). One past its
    // TTL covers nothing: dispatch expires it on its next tick, and this slot would be lost with it.
    const pending = db
      .query<{ n: number }, [string, string, number]>(
        "select count(*) as n from items where product = ? and job = ? and state = 'queued' and expires_at > ?",
      )
      .get(product, e.job, now);
    if (pending && pending.n > 0) {
      res.skipped.push(`${key} skip:already-queued`);
      continue;
    }
    const r = db
      .query(
        `insert or ignore into items (key, product, job, entry, lane, kind, priority, slot, enqueued_at, not_before,
          expires_at, attempt, state) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'queued')`,
      )
      .run(key, product, e.job, e.id, lane, e.kind, priority, slot, now, now, slot + ttlMs(e, now));
    if (r.changes) res.enqueued.push(key);
    else res.skipped.push(`${key} skip:seen`);
  }
  return bad;
}

// --- dispatch ------------------------------------------------------------------------------------------------------

export type DispatchResult = { started: string[]; held: string[]; dropped: string[]; errors: string[] };

/** Live agent-session leases of the host (`<state>/leases/<n>.pid` = `<pid> <until> <product>`). */
export function liveLeaseCount(stateDir: string, now: number): number {
  return liveLeases(stateDir, now).n;
}

/** The `kit-ap-*` unit a process runs in (its cgroup), else null. */
export function unitOfPid(pid: number): string | null {
  try {
    return /\/(kit-ap-[^/\s]+)\.service/.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Live leases and the `kit-ap-*` units whose runner holds one (a lease taken outside a unit names none). */
export function liveLeases(
  stateDir: string,
  now: number,
  unitOf: (pid: number) => string | null = unitOfPid,
): { n: number; units: Set<string> } {
  const dir = join(stateDir, "leases");
  const units = new Set<string>();
  if (!existsSync(dir)) return { n: 0, units };
  let n = 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".pid")) continue;
    try {
      const [pid, until] = readFileSync(join(dir, f), "utf8").trim().split(" ");
      if (!(Number(until) > now && existsSync(`/proc/${Number(pid)}`))) continue;
      n++;
      const unit = unitOf(Number(pid));
      if (unit) units.add(unit);
    } catch {}
  }
  return { n, units };
}

/**
 * Rank of a queued item now (lower = admitted first): its priority, one step up per aging step waited. The step is
 * 30 min, or a third of the item's TTL when that is shorter, so every item gains two steps before it would expire (a
 * care item lives 30 min: with a flat 30 min step it expired before its first step and never moved). Urgent and
 * release work (0, 1) keep their rank and aging never goes past 1: a long-waiting low item never jumps an urgent fix.
 */
export function agedRank(it: Pick<Item, "priority" | "enqueued_at" | "expires_at">, now: number): number {
  if (it.priority <= 1) return it.priority;
  const step = Math.max(MIN, Math.min(30 * MIN, (it.expires_at - it.enqueued_at) / 3));
  return Math.max(1, it.priority - Math.floor(Math.max(0, now - it.enqueued_at) / step));
}

/**
 * Free leases an item needs to start. Urgent, release, support and platform work (priority <= 2): one. Other work keeps
 * the reserved leases free (`reserved + 1`) until it has aged to rank 2 or better; then it needs only `reserved`, so it
 * starts before its TTL whenever more than one lease is free and still leaves one for an urgent fix. Before, aging
 * changed only the order, never what an item needed, and low work expired while the host had room (2026-12-21: 190
 * follow-up/retry items expired in 24 h; in 68 % of the minutes they waited at most 3 agent sessions ran).
 */
export function leasesNeeded(
  it: Pick<Item, "priority" | "enqueued_at" | "expires_at">,
  now: number,
  reserved: number,
): number {
  if (it.priority <= 2) return 1;
  return agedRank(it, now) <= 2 ? Math.max(1, reserved) : reserved + 1;
}

/** Pause between two passes of one tick: most starts are prechecks that find nothing and end within about a second. */
const PASS_GAP_MS = 2_000;

/**
 * One dispatcher at a time: an exclusive SQLite lock on `<state>/fleet/dispatch.lock`, null while another process holds
 * it. The kernel drops it with the holder's process, so a killed tick never leaves a stale lock to judge.
 */
function dispatchLock(stateDir: string): (() => void) | null {
  mkdirSync(fleetDir(stateDir), { recursive: true });
  const db = new Database(join(fleetDir(stateDir), "dispatch.lock"), { create: true });
  try {
    db.exec("pragma busy_timeout = 0");
    db.exec("begin exclusive");
    return () => db.close();
  } catch (e) {
    db.close();
    if ((e as { code?: string }).code === "SQLITE_BUSY") return null;
    throw e;
  }
}

/**
 * One dispatcher tick. Each pass starts what the free leases admit. A start counts as a lease until its unit ends, and
 * most units end within seconds with nothing to do, so one pass per tick left the slots idle until the next tick and
 * low-rank work waited hours behind quick skips. So while items are held for capacity (leases, start cap, product
 * busy) the tick looks again every `PASS_GAP_MS` until its budget ends. Every pass reads the control files, breakers,
 * pause flags, units, leases and queue anew: the admission rules are those of a new tick.
 *
 * A start keeps its lease until its unit is known to have ended: the shim answers 0 only once systemd runs the unit
 * (`Type=exec`), so a list read after that without the unit means it ended. A list that fails ends the tick with
 * nothing more started. One dispatcher at a time: a second one (a hand start beside the scheduled tick) does nothing.
 */
export async function dispatch(
  stateDir: string,
  deps: Deps,
  o: { dryRun?: boolean; maxStarts?: number } = {},
): Promise<DispatchResult> {
  if (o.dryRun) return dispatchTick(stateDir, deps, o);
  const unlock = dispatchLock(stateDir);
  if (!unlock) return { started: [], held: ["another dispatcher is running"], dropped: [], errors: [] };
  try {
    return await dispatchTick(stateDir, deps, o);
  } finally {
    unlock();
  }
}

async function dispatchTick(
  stateDir: string,
  deps: Deps,
  o: { dryRun?: boolean; maxStarts?: number },
): Promise<DispatchResult> {
  const t0 = deps.now();
  const deadline = t0 + JOB_SPEC["kit-dispatch"].budgetMs;
  const res: DispatchResult = { started: [], held: [], dropped: [], errors: [] };
  const db = openQueue(stateDir);
  try {
    while (dispatchPass(db, stateDir, deps, o, deadline, res) > 0) {
      if (o.dryRun || !deps.sleep || deps.now() + PASS_GAP_MS >= deadline) break;
      await deps.sleep(PASS_GAP_MS);
    }
    return res;
  } catch (e) {
    res.errors.push(e instanceof Error ? e.message : String(e));
    return res;
  } finally {
    let st: Status | null = null;
    if (!o.dryRun) {
      noteTick(db, "kit-dispatch", t0, deps.now() - t0, !res.errors.length, res.errors.join("; ").slice(0, 500));
      st = writeStatus(stateDir, db, deps);
    }
    db.close();
    if (!o.dryRun) await emitFleetEvent(stateDir, st, deps);
    if (!o.dryRun)
      await deps
        .checkIn([
          checkInOf(
            "kit-dispatch",
            !res.errors.length,
            `started ${res.started.length}, held ${res.held.length}, dropped ${res.dropped.length}${res.errors.length ? `, errors: ${res.errors.join("; ")}` : ""}`,
          ),
        ])
        .catch(() => false);
  }
}

/** Admits what fits right now; returns how many items stay queued only because capacity is taken. */
function dispatchPass(
  db: Database,
  stateDir: string,
  deps: Deps,
  o: { dryRun?: boolean; maxStarts?: number },
  deadline: number,
  res: DispatchResult,
): number {
  const t0 = deps.now();
  const before = res.started.length;
  let waiting = 0;
  res.held = []; // what the last pass still holds
  const control = readControl(stateDir);
  if (!control.ok) {
    // never drop work because a control file could not be read: hold everything until it can
    res.errors.push(`fleet manifest/owners unreadable, holding the queue: ${control.why}`);
    return 0;
  }
  const { manifest, owners } = control;
  const breakers = readBreakers(stateDir);
  const cap = Math.max(1, Math.floor(Number(hostSetting("KIT_MAX_AGENT_RUNS", deps.env) ?? 6)) || 6);
  const maxStarts = o.maxStarts ?? Math.max(1, Number(hostSetting("KIT_FLEET_MAX_STARTS", deps.env) ?? 6) || 6);
  // leases kept for urgent/support work; a small host keeps fewer (a cap of 2 never holds bugfix forever)
  const reserved = cap >= 4 ? 2 : cap >= 2 ? 1 : 0;
  const units = new Set(deps.units());
  // runs that ended since the last look free their slot now and get a true end time (the reaper comes every 15 min)
  if (!o.dryRun) settleEnded(db, stateDir, units, t0, 0);
  // a run takes its lease only after its sync and precheck (up to ~3 min): recent starts whose unit is still active
  // count as holding one. A unit that already ended holds nothing (a precheck skip ends in seconds; counting it for
  // the whole 5 min let a burst of quick skips hold every lease and starve the queue). A unit whose runner already
  // took its lease is counted by that lease only (it counted twice until its 5 min were over).
  const held = liveLeases(stateDir, t0, deps.leaseUnit);
  const inFlight = db
    .query<{ unit: string | null }, [number]>(
      "select unit from items where state = 'running' and started_at > ? and kind not in ('digest', 'search')",
    )
    .all(t0 - 5 * MIN)
    .filter((r) => r.unit !== null && units.has(r.unit) && !held.units.has(r.unit)).length;
  // runs started outside the dispatcher (urgent listener, review watchers, a person, the products' own scheduler
  // jobs) hold a lease too before their runner writes one: the larger of the two views counts
  const outside = externalRuns(stateDir, manifest, units, t0);
  let leases = Math.min(cap, Math.max(held.n + inFlight, outside.agents));
  const queued = db
    .query<Item, [number]>("select * from items where state = 'queued' and not_before <= ? order by slot")
    .all(t0);
  // aged rank (agedRank), then the item's own priority, then the product that started least recently
  const lastByProduct = new Map<string, number>();
  for (const r of db
    .query<{ product: string; at: number }, []>(
      "select product, max(started_at) as at from items where started_at is not null group by product",
    )
    .all())
    lastByProduct.set(r.product, r.at);
  queued.sort(
    (a, b) =>
      agedRank(a, t0) - agedRank(b, t0) ||
      a.priority - b.priority ||
      (lastByProduct.get(a.product) ?? 0) - (lastByProduct.get(b.product) ?? 0) ||
      a.slot - b.slot,
  );
  const writing = new Set<string>(outside.writing);
  const end = (it: Item, state: Item["state"], reason: string) => {
    if (!o.dryRun)
      db.query("update items set state = ?, reason = ?, ended_at = ? where key = ?").run(state, reason, t0, it.key);
    res.dropped.push(`${it.key} ${state}: ${reason}`);
  };
  for (const it of queued) {
    if (deps.now() > deadline) break;
    if (it.expires_at <= t0) {
      const why = heldBy(stateDir, breakers, it, t0);
      if (why) end(it, "dropped", `held past its TTL: ${why}`);
      else end(it, "expired", "waited past its TTL");
      continue;
    }
    const pm = manifest?.products[it.product];
    const entry = pm?.entries.find((e) => e.job === it.job);
    // claim-time checks: ownership, the entry still exists, pause flags, breakers
    if (!pm || !entry) {
      end(it, "dropped", "no longer in the manifest");
      continue;
    }
    if (entry.paused) {
      end(it, "dropped", "entry paused in the manifest");
      continue;
    }
    if (modeOf(owners, it.product, it.lane, pm) !== "fleet") {
      end(it, "dropped", "lane is no longer fleet-owned");
      continue;
    }
    const flag = pausedFlag(stateDir, it.product, it.lane, it.job);
    if (flag) {
      res.held.push(`${it.key} paused (${flag})`);
      continue;
    }
    const open = openBreakers(breakers, it.product, it.job, t0);
    if (open.length) {
      res.held.push(`${it.key} breaker ${open.map((b) => b.class).join(",")}`);
      continue;
    }
    const unit = `kit-ap-${entry.id}`;
    if (units.has(unit)) {
      // the job is still running from an earlier slot: same as the scheduler shim (it would exit 0 at once)
      end(it, "done", "already running");
      continue;
    }
    if (res.started.length - before >= maxStarts) {
      res.held.push(`${it.key} start cap`);
      waiting++;
      continue;
    }
    const light = LIGHT_KINDS.has(entry.kind);
    if (!light) {
      const free = cap - leases;
      const need = leasesNeeded(it, t0, reserved);
      if (free < need) {
        res.held.push(`${it.key} leases ${leases}/${cap} (rank ${agedRank(it, t0)}, needs ${need} free)`);
        waiting++;
        continue;
      }
      if (WRITER_KINDS.has(entry.kind) && writing.has(it.product) && it.priority > 0) {
        res.held.push(`${it.key} product busy`);
        waiting++;
        continue;
      }
    }
    if (o.dryRun) {
      // counted like a real start, so a dry run shows what one tick would really admit
      res.started.push(`${it.key} (dry run)`);
      if (!light) leases++;
      if (WRITER_KINDS.has(entry.kind)) writing.add(it.product);
      continue;
    }
    // claim: one dispatcher wins the item even if two ticks overlap
    const claim = db
      .query(
        "update items set state = 'running', unit = ?, started_at = ?, attempt = attempt + 1 where key = ? and state = 'queued'",
      )
      .run(unit, deps.now(), it.key);
    if (!claim.changes) continue;
    const r = deps.start(entry.shim);
    if (r.code !== 0) {
      // a failed start is retried (3 attempts, 5 min apart) before the slot is given up
      const again = it.attempt + 1 < 3;
      db.query(
        `update items set state = ?, outcome = 'start_failed', reason = ?, not_before = ?, unit = null,
          started_at = null, ended_at = ? where key = ?`,
      ).run(
        again ? "queued" : "done",
        `shim exit ${r.code}: ${r.out}`.slice(0, 300),
        deps.now() + 5 * MIN,
        again ? null : deps.now(),
        it.key,
      );
      res.errors.push(`${it.key}: shim exit ${r.code}${again ? " (retried in 5 min)" : " (given up)"}`);
      continue;
    }
    res.started.push(it.key);
    units.add(unit);
    if (!light) leases++; // counted pessimistically until the run's own lease shows up
    if (WRITER_KINDS.has(entry.kind)) writing.add(it.product);
  }
  return waiting;
}

/** Pid in a `<pid> ...` file, when that process is alive. */
function livePid(file: string): number | null {
  try {
    const pid = Number(readFileSync(file, "utf8").trim().split(/\s+/)[0]);
    return pid > 0 && existsSync(`/proc/${pid}`) ? pid : null;
  } catch {
    return null;
  }
}

/** Product of a `kit-ap-<product>-<job>` unit or `<product>.<job>` lock (longest product id wins). */
function productOf(m: Manifest, name: string, sep: string): string | null {
  let best: string | null = null;
  for (const p of Object.keys(m.products))
    if (name.startsWith(`${p}${sep}`) && (!best || p.length > best.length)) best = p;
  return best;
}

/**
 * Work running on the host whoever started it, so the dispatcher's lease count and one-writer-per-product rule see
 * it from its first second: active `kit-ap-*` units (the product's own scheduler jobs, review watchers that start a
 * shim, manual starts), runs the urgent listener started (`<state>/trigger/started/<p>.pid`, a detached process,
 * not a unit) and live job locks (`<state>/locks/<p>.<job>.pid`, every runner start path). A unit or lock the
 * manifest does not know (on-demand jobs like a review fix) counts as a writer.
 */
export function externalRuns(
  stateDir: string,
  manifest: Manifest,
  units: Set<string>,
  now: number,
): { agents: number; writing: Set<string> } {
  const writing = new Set<string>();
  let agents = 0;
  const kindOf = (product: string, job: string) =>
    manifest.products[product]?.entries.find((e) => e.job === job)?.kind ?? null;
  const isWriter = (kind: string | null) => kind === null || WRITER_KINDS.has(kind);
  for (const u of units) {
    const known = findEntryByUnit(manifest, u);
    const product = known?.product ?? productOf(manifest, u.replace(/^kit-ap-/, ""), "-");
    if (!product) continue;
    const kind = known ? known.entry.kind : null;
    if (!kind || !LIGHT_KINDS.has(kind)) agents++;
    if (isWriter(kind)) writing.add(product);
  }
  const started = join(stateDir, "trigger", "started");
  if (existsSync(started))
    for (const f of readdirSync(started)) {
      if (!f.endsWith(".pid")) continue;
      const product = f.slice(0, -4);
      const pid = livePid(join(started, f));
      if (!pid || !manifest.products[product]) continue;
      // the triggered run takes its lease after sync + precheck; until then (and only then) count it here
      try {
        if (now - statSync(join(started, f)).mtimeMs < 10 * MIN) agents++;
      } catch {}
      writing.add(product);
    }
  const locks = join(stateDir, "locks");
  if (existsSync(locks))
    for (const f of readdirSync(locks)) {
      if (!f.endsWith(".pid")) continue;
      const name = f.slice(0, -4);
      const product = productOf(manifest, name, ".");
      if (!product) continue;
      const pid = livePid(join(locks, f));
      if (!pid) continue;
      const job = name.slice(product.length + 1);
      if (job === "_release" || isWriter(kindOf(product, job))) writing.add(product);
    }
  return { agents, writing };
}

function findEntryByUnit(m: Manifest | null, unit: string): { product: string; entry: Entry } | null {
  if (!m) return null;
  for (const [product, pm] of Object.entries(m.products)) {
    const entry = pm.entries.find((e) => `kit-ap-${e.id}` === unit);
    if (entry) return { product, entry };
  }
  return null;
}

// --- reap ----------------------------------------------------------------------------------------------------------

/** Outcomes that say the machine around a run failed, never the job: they never open a breaker. */
export const INFRA_OUTCOMES = new Set([
  "busy",
  "precheck_infra",
  "precheck_failed",
  "interrupted",
  "killed",
  "gate_queue",
  "quota",
  "paused",
  "nothing_to_do",
  "merge_conflict",
  "base_red",
]);

/**
 * Breakers per (product, job, failure class) from the ledger: 3 failed runs in a row with the same class open it for
 * 6 h (doubling per extra failure, at most 24 h) and at least 1.5 job periods, so a daily or weekly job skips its next
 * slot and the one after is the trial; a release job's first `deploy_failed` opens it for 2 h. The hold counts from
 * the last failure; the runs looked at reach back 4 periods (at least 2 days), so slow jobs open too. A hold that
 * would already be over is not written (no breaker with `until` before `openedAt`). Infra classes never count. A
 * newer ok run closes it, and so does settling the failure (`<run_id>.closed`: its cause was fixed outside a run).
 * Without that a job whose precheck finds nothing left to do never gets its ok run and loses its next slots.
 */
export function computeBreakers(
  ledgerFile: string,
  manifest: Manifest | null,
  prev: Record<string, Breaker>,
  now: number,
): Record<string, Breaker> {
  const out: Record<string, Breaker> = {};
  if (!manifest || !existsSync(ledgerFile)) return out;
  const db = new Database(ledgerFile, { readonly: true });
  try {
    for (const [product, pm] of Object.entries(manifest.products))
      for (const e of pm.entries) {
        // urgent work is never held: cheap when there is nothing to do, and its items expire in 45 min
        if (e.priority === 0) continue;
        const rows = db
          .query<{ status: string; outcome: string; started_at: number; settled: number }, [string, string, number]>(
            `select status, outcome, started_at,
              exists (select 1 from runs c where c.run_id = r.run_id || '.closed') as settled
              from runs r where product = ? and job = ? and started_at > ?
              and run_id not like '%.%' order by started_at desc limit 6`,
          )
          .all(product, e.job, now - Math.max(2 * 86_400_000, 4 * periodOf(e, now)))
          .filter((r) => !(r.status === "skipped" && INFRA_OUTCOMES.has(r.outcome)));
        const head = rows[0];
        const counts = (r?: (typeof rows)[number]) => r?.status === "failed" && !r.settled;
        if (!head || !counts(head) || INFRA_OUTCOMES.has(head.outcome)) continue;
        let n = 0;
        while (n < rows.length && counts(rows[n]) && rows[n]?.outcome === head.outcome) n++;
        const key = `${product}|${e.job}|${head.outcome}`;
        const release = e.kind === "release" && head.outcome === "deploy_failed";
        if (!release && n < 3) continue;
        const was = prev[key];
        const ms = release
          ? 2 * 3600_000
          : Math.max(Math.min(24, 6 * 2 ** Math.max(0, n - 3)) * 3600_000, 1.5 * periodOf(e, now));
        const until = head.started_at + ms;
        if (until <= now) continue; // the hold from that failure is over: the next run is the trial
        const openedAt = was && was.fails === n && was.openedAt <= until ? was.openedAt : now;
        out[key] = { openedAt, until, fails: n, reason: `${n} x ${head.outcome}` };
      }
  } finally {
    db.close();
  }
  // the same failure class open on 3+ products at once is the machine (a shared outage), not their jobs
  const byClass = new Map<string, Set<string>>();
  for (const k of Object.keys(out)) {
    const [p, , cls] = k.split("|") as [string, string, string];
    byClass.set(cls, (byClass.get(cls) ?? new Set()).add(p));
  }
  for (const k of Object.keys(out)) if ((byClass.get(k.split("|")[2] as string)?.size ?? 0) >= 3) delete out[k];
  return out;
}

/** Running items whose unit is gone become done, with the runner's outcome and end time when it left them. */
function settleEnded(db: Database, stateDir: string, units: Set<string>, now: number, graceMs: number): string[] {
  const ended: string[] = [];
  for (const it of db.query<Item, []>("select * from items where state = 'running'").all()) {
    const started = it.started_at ?? 0;
    if ((it.unit && units.has(it.unit)) || started > now - graceMs) continue;
    // a result older than this start belongs to the job's previous run
    const read = readLast(stateDir, it.product, it.job);
    const last = read && read.at >= started ? read : null;
    const r = db
      .query("update items set state = 'done', outcome = ?, ended_at = ? where key = ? and state = 'running'")
      .run(last?.outcome ?? "ended", last ? Math.min(Math.round(last.at), now) : now, it.key);
    // the dispatcher and the reaper both settle: only the one that did reports it
    if (r.changes) ended.push(`${it.key} ${last?.outcome ?? "ended"}`);
  }
  return ended;
}

export type ReapResult = { ended: string[]; expired: string[]; breakers: string[]; fresh: Record<string, string> };

export async function reap(stateDir: string, deps: Deps): Promise<ReapResult> {
  const t0 = deps.now();
  const res: ReapResult = { ended: [], expired: [], breakers: [], fresh: {} };
  const db = openQueue(stateDir);
  let ok = true;
  const checks: CheckIn[] = [];
  try {
    const units = new Set(deps.units());
    // grace: a unit started this minute may not be listed yet
    res.ended = settleEnded(db, stateDir, units, t0, 2 * MIN);
    const stale = db.query<Item, [number]>("select * from items where state = 'queued' and expires_at <= ?").all(t0);
    const before = readBreakers(stateDir);
    for (const it of stale) {
      // an item a pause or breaker held is a decision (dropped), not work the fleet failed to run (expired)
      const why = heldBy(stateDir, before, it, t0);
      db.query("update items set state = ?, reason = ?, ended_at = ? where key = ?").run(
        why ? "dropped" : "expired",
        why ? `held past its TTL: ${why}` : "waited past its TTL",
        t0,
        it.key,
      );
      if (!why) res.expired.push(it.key);
    }
    db.query("delete from items where state in ('done','dropped','expired') and enqueued_at < ?").run(
      t0 - 14 * 86_400_000,
    );
    db.query("delete from shadow where decided_at < ?").run(t0 - 14 * 86_400_000);
    db.query("delete from ticks where at < ?").run(t0 - 14 * 86_400_000);
    const manifest = readManifest(stateDir);
    const b = computeBreakers(join(stateDir, "ledger.db"), manifest, readBreakers(stateDir), t0);
    writeBreakers(stateDir, b);
    res.breakers = Object.entries(b)
      .filter(([, v]) => v.until > t0)
      .map(([k, v]) => `${k} until ${new Date(v.until).toISOString()}`);
    // freshness: every fleet-owned lane of a product evaluated with a known result in the last 30 min (a host hold
    // stops evaluation on purpose: no stale alarm while it lasts)
    const owners = readOwners(stateDir);
    const held = hostHold(stateDir);
    for (const [product, pm] of Object.entries(manifest?.products ?? {})) {
      const lanes = LANES.filter(
        (l) => modeOf(owners, product, l, pm) === "fleet" && pm.entries.some((e) => e.lane === l),
      );
      if (!lanes.length) continue;
      const bad: string[] = [];
      for (const l of lanes) {
        const ev = db
          .query<{ at: number; ok: number; note: string }, [string, string]>(
            "select at, ok, note from evals where lane = ? and product = ?",
          )
          .get(l, product);
        const limit = Math.max(30 * MIN, LANE_INTERVAL_MS + 15 * MIN);
        if (!ev) bad.push(`${l}: never evaluated`);
        else if (!ev.ok) bad.push(`${l}: ${ev.note}`);
        else if (t0 - ev.at > limit && !held)
          bad.push(`${l}: last evaluated ${Math.round((t0 - ev.at) / MIN)} min ago`);
      }
      // per entry: its newest slot that should have run by now ran, waits in the queue or was decided; after the
      // purge the old per-job monitors are gone, so a job that silently stops shows here
      const missed = held ? [] : missedEntries(db, stateDir, product, pm, owners, lanes, t0);
      if (missed.length) bad.push(`expected step did not run: ${missed.join(", ")}`);
      res.fresh[product] = bad.length ? bad.join("; ") : "ok";
      checks.push({
        slug: `kit-fresh-${product}`,
        ok: !bad.length,
        message: bad.length ? bad.join("; ") : `lanes ${lanes.join(",")} fresh`,
        schedule: "*/15 * * * *",
        marginMin: 30,
      });
    }
    return res;
  } catch (e) {
    ok = false;
    deps.log(`reap: ${e instanceof Error ? e.message : String(e)}`);
    return res;
  } finally {
    noteTick(db, "kit-reaper", t0, deps.now() - t0, ok);
    const st = writeStatus(stateDir, db, deps);
    db.close();
    await emitFleetEvent(stateDir, st, deps);
    checks.push(
      checkInOf(
        "kit-reaper",
        ok,
        `ended ${res.ended.length}, expired ${res.expired.length}, breakers ${res.breakers.length}`,
      ),
    );
    await deps.checkIn(checks).catch(() => false);
  }
}

/** Why a queued item was held on purpose (pause flag or open breaker of its job), else null. */
function heldBy(stateDir: string, breakers: Record<string, Breaker>, it: Item, now: number): string | null {
  const flag = pausedFlag(stateDir, it.product, it.lane, it.job);
  if (flag) return `paused (${flag})`;
  const open = openBreakers(breakers, it.product, it.job, now);
  return open.length ? `breaker ${open.map((b) => b.class).join(",")}` : null;
}

/**
 * `<job>@<slot>` of a product's fleet-owned entries whose newest due slot left no trace: no start of the job at or
 * after it (`lastStart`), no queue item for it or later (queued, running, done or dropped by a decision), nothing
 * still waiting. Held entries (paused, pause flag, open breaker), the retry entry, on-demand entries and slots from
 * before the lane's cut-over or the entry's `addedAt` (kit-fleet stamps new or re-scheduled entries) are not expected
 * to run. A slot is due once the lane tick, dispatch and the runner's
 * start had time (lane interval + 20 min).
 */
export function missedEntries(
  db: Database,
  stateDir: string,
  product: string,
  pm: ProductManifest,
  owners: Owners,
  lanes: readonly Lane[],
  now: number,
): string[] {
  const out: string[] = [];
  const breakers = readBreakers(stateDir);
  for (const e of pm.entries) {
    if (!lanes.includes(e.lane) || e.paused || e.job === "retry" || !e.cron?.trim()) continue;
    if (pausedFlag(stateDir, product, e.lane, e.job) || openBreakers(breakers, product, e.job, now).length) continue;
    let slot: number | undefined;
    const due = now - LANE_INTERVAL_MS - 20 * MIN;
    try {
      const c = parseCron(e.cron);
      slot = firings(c, due - period(c, due) - MIN, due).at(-1);
    } catch {
      continue;
    }
    if (slot === undefined) continue;
    // slots before the lane's cut-over, or before the entry (or its current cron) was added, were never expected
    const since = Math.max(Date.parse(owners[product]?.[e.lane]?.since ?? "") || 0, Date.parse(e.addedAt ?? "") || 0);
    if (slot < since || lastStart(stateDir, product, e.job) >= slot) continue;
    const seen = db
      .query<{ n: number }, [string, string, number]>(
        `select count(*) as n from items where product = ? and job = ? and
          (state in ('queued', 'running') or (slot >= ? and state in ('done', 'dropped')))`,
      )
      .get(product, e.job, slot);
    if (!seen?.n) out.push(`${e.job}@${new Date(slot).toISOString().slice(0, 16)}`);
  }
  return out;
}

function readLast(stateDir: string, product: string, job: string): { at: number; outcome: string } | null {
  const f = join(stateDir, "last", `${product}.${job}.json`);
  try {
    const j = JSON.parse(readFileSync(f, "utf8")) as { outcome?: string; status?: string };
    return { at: statSync(f).mtimeMs, outcome: `${j.status ? `${j.status}/` : ""}${j.outcome ?? "?"}` };
  } catch {
    return null;
  }
}

// --- status (Hub) --------------------------------------------------------------------------------------------------

export type Status = {
  version: 1;
  at: string;
  jobs: Record<string, { lastTick: string | null; ok: boolean | null; ms: number | null; note: string }>;
  queue: { queued: number; running: number; oldestQueuedS: number; expired24h: number };
  leases: { used: number; cap: number };
  products: Record<
    string,
    {
      manifest: "ok" | "stale_manifest" | "missing";
      /** Watch project of the product (the platform repo reports into the company project). */
      project: string;
      platform?: true;
      lanes: Record<
        string,
        {
          mode: Mode;
          since: string | null;
          deleteAfter: string | null;
          /** The lane's old scheduler jobs are paused (kept for rollback) until this date, then deleted. */
          oldPausedUntil: string | null;
          lastEval: string | null;
          queued: number;
          running: string[];
          next: { job: string; at: string } | null;
          breakers: { job: string; class: string; until: string }[];
        }
      >;
    }
  >;
  running: { unit: string; product: string; job: string; since: string }[];
  /** Scheduler truth (Hermes jobs file): enabled lane jobs, enabled old per-product jobs, paused old ones. */
  scheduler: { lanes: number; legacy: number; legacyPaused: number } | null;
};

/** Counts of the host scheduler's jobs (contract v1-hub): the honest job count the Hub shows. */
export function schedulerCounts(jobsFile: string | undefined): Status["scheduler"] {
  if (!jobsFile || !existsSync(jobsFile)) return null;
  try {
    const d = JSON.parse(readFileSync(jobsFile, "utf8")) as { jobs?: unknown[] } | unknown[];
    const all = (Array.isArray(d) ? d : (d.jobs ?? [])) as { name?: string; enabled?: boolean; state?: string }[];
    const names = new Set<string>(FLEET_JOBS);
    let lanes = 0;
    let legacy = 0;
    let legacyPaused = 0;
    for (const j of all) {
      const name = j.name ?? "";
      if (j.state === "completed") continue;
      const paused = j.state === "paused" || j.enabled === false;
      if (names.has(name) && !paused) lanes++;
      else if (name.startsWith("kit-ap-")) paused ? legacyPaused++ : legacy++;
    }
    return { lanes, legacy, legacyPaused };
  } catch {
    return null;
  }
}

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

export function buildStatus(stateDir: string, db: Database, deps: Deps): Status {
  const now = deps.now();
  const manifest = readManifest(stateDir);
  const owners: Owners = readOwners(stateDir);
  const breakers = readBreakers(stateDir);
  const jobs: Status["jobs"] = {};
  for (const j of FLEET_JOBS) {
    const t = db
      .query<{ at: number; ms: number; ok: number; note: string }, [string]>(
        "select at, ms, ok, note from ticks where name = ? order by at desc limit 1",
      )
      .get(j);
    jobs[j] = { lastTick: iso(t?.at), ok: t ? !!t.ok : null, ms: t?.ms ?? null, note: t?.note ?? "" };
  }
  const count = (sql: string, ...a: number[]) =>
    (db.query<{ n: number }, number[]>(sql).get(...a)?.n as number | undefined) ?? 0;
  const oldest = db
    .query<{ t: number | null }, []>("select min(enqueued_at) as t from items where state = 'queued'")
    .get()?.t;
  const running = db
    .query<Item, []>("select * from items where state = 'running' order by started_at")
    .all()
    .map((r) => ({ unit: r.unit ?? "", product: r.product, job: r.job, since: iso(r.started_at) ?? "" }));
  const products: Status["products"] = {};
  for (const [product, pm] of Object.entries(manifest?.products ?? {})) {
    const lanes: Status["products"][string]["lanes"] = {};
    for (const lane of LANES) {
      const entries = pm.entries.filter((e) => e.lane === lane);
      if (!entries.length) continue;
      const o = owners[product]?.[lane];
      const ev = db
        .query<{ at: number }, [string, string]>("select at from evals where lane = ? and product = ?")
        .get(lane, product);
      let next: { job: string; at: number } | null = null;
      for (const e of entries) {
        if (e.paused || e.job === "retry") continue;
        try {
          const at = nextFiring(parseCron(e.cron), now);
          if (at !== null && (!next || at < next.at)) next = { job: e.job, at };
        } catch {}
      }
      lanes[lane] = {
        mode: modeOf(owners, product, lane, pm),
        since: o?.since ?? null,
        deleteAfter: o?.deleteAfter ?? null,
        oldPausedUntil: o?.oldPausedAt && !o.purgedAt ? (o.deleteAfter ?? null) : null,
        lastEval: iso(ev?.at),
        queued: db
          .query<{ n: number }, [string, string]>(
            "select count(*) as n from items where product = ? and lane = ? and state = 'queued'",
          )
          .get(product, lane)?.n as number,
        running: running.filter((r) => entries.some((e) => e.job === r.job && r.product === product)).map((r) => r.job),
        next: next ? { job: next.job, at: iso(next.at) as string } : null,
        breakers: entries.flatMap((e) =>
          openBreakers(breakers, product, e.job, now).map((b) => ({
            job: e.job,
            class: b.class,
            until: iso(b.until) as string,
          })),
        ),
      };
    }
    products[product] = {
      manifest: manifestState(pm.repo, pm.configHash),
      project: deps.host?.projects?.[product] ?? product,
      ...(pm.platform ? { platform: true as const } : {}),
      lanes,
    };
  }
  return {
    version: 1,
    at: new Date(now).toISOString(),
    jobs,
    queue: {
      queued: count("select count(*) as n from items where state = 'queued'"),
      running: running.length,
      oldestQueuedS: oldest ? Math.round((now - oldest) / 1000) : 0,
      expired24h: count("select count(*) as n from items where state = 'expired' and ended_at > ?", now - 86_400_000),
    },
    leases: {
      used: liveLeaseCount(stateDir, now),
      cap: Math.max(1, Math.floor(Number(hostSetting("KIT_MAX_AGENT_RUNS", deps.env) ?? 6)) || 6),
    },
    products,
    running,
    scheduler: schedulerCounts(deps.host?.jobsFile),
  };
}

/** `configHash` = `mtime:<ms>` of the product's kit.config.ts when the manifest was written (cheap, no TS load). */
export function configHash(repo: string): string | undefined {
  for (const n of ["kit.config.ts", "kit.config.js", "kit.config.json"]) {
    const f = join(repo, n);
    if (existsSync(f)) return `mtime:${Math.trunc(statSync(f).mtimeMs)}`;
  }
  return undefined;
}
export function manifestState(repo: string, hash?: string): "ok" | "stale_manifest" | "missing" {
  if (!hash) return "ok";
  const now = configHash(repo);
  return !now ? "missing" : now === hash ? "ok" : "stale_manifest";
}

export function writeStatus(stateDir: string, db: Database, deps: Deps): Status | null {
  try {
    const st = buildStatus(stateDir, db, deps);
    writeAtomic(join(fleetDir(stateDir), "status.json"), `${JSON.stringify(st, null, 2)}\n`);
    return st;
  } catch (e) {
    deps.log(`status: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** The status without its clock fields: what changed for the Hub (ticks, evaluations and ages move every minute). */
export function statusHash(st: Status): string {
  const stable = {
    ...st,
    at: null,
    jobs: Object.fromEntries(Object.entries(st.jobs).map(([k, v]) => [k, { ok: v.ok }])),
    queue: { ...st.queue, oldestQueuedS: null },
    products: Object.fromEntries(
      Object.entries(st.products).map(([p, v]) => [
        p,
        { ...v, lanes: Object.fromEntries(Object.entries(v.lanes).map(([l, x]) => [l, { ...x, lastEval: null }])) },
      ]),
    ),
  };
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex").slice(0, 16);
}

const EVENT_EVERY_MS = 15 * MIN;

/**
 * Sends the status to the Hub as the `autopilot.fleet` Watch event (contract v1-hub; the Hub cannot read the state
 * dir) when it changed or 15 min passed. Best effort: `<state>/fleet/event.json` is written only once Watch took it.
 */
export async function emitFleetEvent(stateDir: string, st: Status | null, deps: Deps): Promise<boolean> {
  if (!st || !deps.event) return false;
  const file = join(fleetDir(stateDir), "event.json");
  const hash = statusHash(st);
  let last: { hash?: string; at?: number } = {};
  try {
    last = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  const now = deps.now();
  if (last.hash === hash && now - (last.at ?? 0) < EVENT_EVERY_MS) return false;
  const sent = await deps.event(st as unknown as Record<string, unknown>, hash).catch(() => false);
  if (sent) writeAtomic(file, JSON.stringify({ hash, at: now }));
  return sent;
}
