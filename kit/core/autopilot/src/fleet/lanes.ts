/**
 * Which fleet lane runs a job, and in which order the dispatcher admits it (`docs/standards/autopilot.md` rule 19).
 * A job's `lane` in kit.config wins; otherwise its kind decides. Entries that are not jobs (the product's digest,
 * search collector, busy retry, self-handling follow-up) carry their own kind.
 */
import type { Entry, Lane } from "./state.ts";

const GROWTH = new Set(["growth", "blog", "keywords", "aso", "launch", "listing", "insights", "search"]);
const CARE = new Set(["bugfix-urgent", "bugfix", "support", "ops-followup", "retry", "feature"]);

export function laneOf(kind: string, opts: { platform?: boolean; lane?: string | null } = {}): Lane {
  if (opts.lane && isLane(opts.lane)) return opts.lane;
  if (kind === "digest") return "digest";
  if (kind === "release") return "release";
  if (opts.platform) return "platform";
  if (CARE.has(kind) || kind.startsWith("support")) return "care";
  if (GROWTH.has(kind)) return "growth";
  return "custom";
}

export const isLane = (v: string): v is Lane =>
  ["care", "release", "growth", "custom", "digest", "platform"].includes(v);

/**
 * Lower = admitted first: urgent > release > support > bugfix > follow-up > feature > growth/digest > custom. A job a
 * product moved into `care` (kit.config `lane: "care"`) keeps the care rank of its kind/role (an urgent one stays 0)
 * and is never ranked below care work: a kind care does not know gets the feature rank (5), not custom's 7.
 * The `platform` lane (one host-wide product: buildq, cashbook, services; few, mostly short runs every other product
 * depends on) ranks like support (2): it needs one free lease, not reserved + 1, so the :00 urgent burst and the
 * follow-ups of every product cannot hold it past its TTL. Urgent and release keep their rank.
 */
export function priorityOf(kind: string, lane?: Lane): number {
  const p = basePriority(kind);
  if (lane === "platform") return Math.min(p, 2);
  return lane === "care" && p > 5 ? 5 : p;
}
function basePriority(kind: string): number {
  if (kind === "bugfix-urgent") return 0;
  if (kind === "release") return 1;
  if (kind.startsWith("support")) return 2;
  if (kind === "bugfix") return 3;
  if (kind === "ops-followup" || kind === "retry") return 4;
  if (kind === "feature") return 5;
  if (GROWTH.has(kind) || kind === "digest") return 6;
  return 7;
}

/** Entries that never open an agent session and hold no lease: never held back for leases or a product's writer. */
export const LIGHT_KINDS = new Set(["digest", "search"]);
/**
 * Kinds that change the product (branch, merge, release): one at a time per product across all lanes. `retry` runs
 * whichever of them waited for a lease, so it counts as one. A running urgent fix blocks the product's other writers
 * like any writer; only its own start may go alongside one (priority 0, `dispatch`).
 */
export const WRITER_KINDS = new Set([
  "bugfix-urgent",
  "bugfix",
  "feature",
  "release",
  "growth",
  "blog",
  "keywords",
  "aso",
  "launch",
  "retry",
]);

/**
 * Kind of a scheduled entry `<product>-<job>`: the job's kind from kit.config when known, else what the entry id says
 * (`digest`, `search`, `retry`, `ops-followup` are the runner's and host's own entries).
 */
export function entryKind(job: string, kinds: Record<string, string>): string {
  const k = kinds[job];
  // urgent jobs are `bugfix`/`custom` jobs by kind; `custom`/`extended` jobs say what they are in their id
  if (job.endsWith("urgent")) return "bugfix-urgent";
  if (k === "followup" || job === "ops-followup") return "ops-followup";
  if (k && k !== "custom") return k;
  if (["digest", "search", "retry", "ops-followup"].includes(job)) return job;
  if (job.startsWith("support")) return "support";
  if (job.endsWith("release")) return "release";
  for (const k of ["bugfix-urgent", "bugfix", "feature", "growth", "blog", "keywords", "aso", "launch", "insights"])
    if (job === k || job.endsWith(`-${k}`)) return k;
  return job;
}

export function makeEntry(
  product: string,
  id: string,
  cron: string,
  shim: string,
  kinds: Record<string, string>,
  opts: {
    platform?: boolean;
    lanes?: Record<string, string>;
    timeoutS?: number;
    minIntervalH?: Record<string, number>;
  } = {},
): Entry {
  const job = id.slice(product.length + 1);
  const kind = entryKind(job, kinds);
  const lane = laneOf(kind, { platform: opts.platform, lane: opts.lanes?.[job] ?? null });
  return {
    id,
    job,
    kind,
    lane,
    priority: priorityOf(kind, lane),
    cron,
    ...(opts.timeoutS ? { timeoutS: opts.timeoutS } : {}),
    ...(opts.minIntervalH?.[job] ? { minIntervalS: Math.round(opts.minIntervalH[job] * 3600) } : {}),
    shim,
  };
}
