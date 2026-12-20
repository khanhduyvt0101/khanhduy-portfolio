import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Settings } from "./types.ts";
import { writeAtomic } from "./util.ts";

/**
 * A scheduled start that found no free agent-session lease (`skipped / busy`) is not lost: it is recorded and the job
 * is started again by `autopilot retry` (schedule entry `<product>-retry`, every 30 min) until a lease is free, for
 * up to 6 h after the first busy start (`autopilot.md` rule 9). One marker per product job,
 * `<state>/retry/<product>.<job>.json`; any start of the job that gets a lease (or finds nothing to do) clears it.
 * Busy for the whole window = one `failed / busy` row: the hub shows it and self-handling may re-run it once.
 */
export const RETRY_EVERY_MS = 30 * 60_000;
export const RETRY_FOR_MS = 6 * 3600_000;

export interface BusyMarker {
  job: string;
  /** First busy start of this episode (ms). */
  first_at: number;
  /** Busy starts so far, the first included. */
  busy: number;
  /** Not before (ms): the next retry. */
  next_at: number;
  /** Run id of the first busy start. */
  run_id: string;
  /** Parked marker (`noteParked`): the run whose unmerged change the retry resumes (`autopilot run --resume`). */
  resume?: string;
  /** Wake marker written by a host tool (`kit-sla`: an unowned watch issue, busy 0): why the job starts early. */
  wake?: string;
}

const dir = (s: Settings) => join(s.stateDir, "retry");
const markerPath = (s: Settings, job: string) => join(dir(s), `${s.product}.${job}.json`);

export function readMarker(s: Settings, job: string): BusyMarker | null {
  try {
    return JSON.parse(readFileSync(markerPath(s, job), "utf8")) as BusyMarker;
  } catch {
    return null;
  }
}

/**
 * Note a busy start of `job`. `retry` with the time of the next try while the window lasts; `gaveUp` once the next
 * try would fall after it (the marker is removed: the next busy start opens a new episode).
 */
export function noteBusy(
  s: Settings,
  job: string,
  runId: string,
  now = Date.now(),
): { retry: true; at: number; busy: number } | { retry: false; since: number; busy: number } {
  const prev = readMarker(s, job);
  const m: BusyMarker = prev
    ? { ...prev, busy: prev.busy + 1, next_at: now + RETRY_EVERY_MS }
    : { job, first_at: now, busy: 1, next_at: now + RETRY_EVERY_MS, run_id: runId };
  if (m.next_at > m.first_at + RETRY_FOR_MS) {
    clearBusy(s, job);
    return { retry: false, since: m.first_at, busy: m.busy };
  }
  mkdirSync(dir(s), { recursive: true });
  writeAtomic(markerPath(s, job), JSON.stringify(m));
  return { retry: true, at: m.next_at, busy: m.busy };
}

/**
 * A run whose release failed only because the base branch is red (another change broke it) is parked, not failed:
 * marker `<product>.<job>.resume.json` names the run whose change `autopilot retry` resumes every 30 min for 6 h
 * (rule 9's window). `retry: false` once the window is over: the run then fails as `base_red`.
 */
export function noteParked(
  s: Settings,
  job: string,
  resume: string,
  now = Date.now(),
): { retry: true; at: number; busy: number } | { retry: false; since: number; busy: number } {
  const key = `${job}.resume`;
  const prev = readMarker(s, key);
  const m: BusyMarker =
    prev && prev.resume === resume
      ? { ...prev, busy: prev.busy + 1, next_at: now + RETRY_EVERY_MS }
      : { job, first_at: now, busy: 1, next_at: now + RETRY_EVERY_MS, run_id: resume, resume };
  if (m.next_at > m.first_at + RETRY_FOR_MS) {
    clearBusy(s, key);
    return { retry: false, since: m.first_at, busy: m.busy };
  }
  mkdirSync(dir(s), { recursive: true });
  writeAtomic(markerPath(s, key), JSON.stringify(m));
  return { retry: true, at: m.next_at, busy: m.busy };
}

/** Drop the parked marker of `job` (its change shipped, or the resume is no longer possible). */
export function clearParked(s: Settings, job: string): void {
  clearBusy(s, `${job}.resume`);
}

export function clearBusy(s: Settings, job: string): void {
  rmSync(markerPath(s, job), { force: true });
}

/**
 * A precheck that could not tell because the machine around it failed (a timeout, the network, a 5xx of the service
 * it reads) is not a failed job: a host move or a provider blip made every urgent job of the fleet fail every 30 min
 * and paged the owner. Such a start is recorded `skipped / precheck_infra` and the job's next slot checks again; only
 * an episode that lasts `INFRA_GRACE_MS` (first such start to now, no healthy precheck between) fails the run. One
 * marker per product job in `<state>/infra/` (not `retry/`: nothing is re-run for it); a healthy precheck clears it.
 */
export const INFRA_GRACE_MS = 2 * 3600_000;

const infraPath = (s: Settings, job: string) => join(s.stateDir, "infra", `${s.product}.${job}.json`);

export function noteInfra(
  s: Settings,
  job: string,
  now = Date.now(),
): { first_at: number; n: number; failed: boolean } {
  let prev: { first_at: number; n: number } | null = null;
  try {
    prev = JSON.parse(readFileSync(infraPath(s, job), "utf8")) as { first_at: number; n: number };
  } catch {}
  const m = prev ? { first_at: prev.first_at, n: prev.n + 1 } : { first_at: now, n: 1 };
  mkdirSync(join(s.stateDir, "infra"), { recursive: true });
  writeAtomic(infraPath(s, job), JSON.stringify(m));
  return { ...m, failed: now - m.first_at >= INFRA_GRACE_MS };
}

export function clearInfra(s: Settings, job: string): void {
  rmSync(infraPath(s, job), { force: true });
}

/**
 * A due retry that may not start now (fleet pause or open breaker, `fleet/state.ts fleetHold`): its next try moves on
 * by one retry step; false (marker removed) once that falls after the 6 h window, like a busy start that never got in.
 */
export function deferRetry(s: Settings, m: BusyMarker, now = Date.now()): boolean {
  const next = { ...m, next_at: now + RETRY_EVERY_MS };
  if (next.next_at > m.first_at + RETRY_FOR_MS) {
    rmSync(markerPath(s, m.job), { force: true });
    return false;
  }
  writeAtomic(markerPath(s, m.job), JSON.stringify(next));
  return true;
}

/** This product's busy jobs whose retry is due, oldest first. */
export function dueRetries(s: Settings, now = Date.now()): BusyMarker[] {
  if (!existsSync(dir(s))) return [];
  const prefix = `${s.product}.`;
  return readdirSync(dir(s))
    .filter((f) => f.startsWith(prefix) && f.endsWith(".json"))
    .map((f) => readMarker(s, f.slice(prefix.length, -".json".length)))
    .filter((m): m is BusyMarker => m !== null && m.next_at <= now)
    .sort((a, b) => a.first_at - b.first_at);
}

/** Minute offset of a product's retry entry, so the products of a host do not all start at the same minute. */
export function retryMinute(product: string): number {
  let h = 0;
  for (const c of product) h = (h * 31 + c.charCodeAt(0)) % 30;
  return h;
}

/** Interruptions by the agent host in a row (`interrupted`) a job is started again for; then it fails. */
export const INTERRUPT_MAX = 3;
const interruptPath = (s: Settings, job: string) => join(dir(s), `${s.product}.${job}.interrupted`);

/** Counts one more interruption of `job` in a row; returns the count including this one. */
export function noteInterrupted(s: Settings, job: string): number {
  let n = 0;
  try {
    n = Number(readFileSync(interruptPath(s, job), "utf8")) || 0;
  } catch {}
  mkdirSync(dir(s), { recursive: true });
  writeAtomic(interruptPath(s, job), String(n + 1));
  return n + 1;
}

export function clearInterrupted(s: Settings, job: string): void {
  rmSync(interruptPath(s, job), { force: true });
}
