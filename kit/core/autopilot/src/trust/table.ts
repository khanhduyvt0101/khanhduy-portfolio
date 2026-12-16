// Decision layer, part 1: how far a run can trust what it reads (standard `security.md`). Every input channel has a
// trust level; a run's trust is the LOWEST of its inputs. Nothing read at run time raises it: judges, prechecks and
// artefact metadata may only lower it. Unknown or missing data counts as `untrusted`.

import type { JobKind } from "../types.ts";

/** High to low. `hostile` = a rule, judge or canary flagged the input. */
export const TRUST_LEVELS = ["operator", "internal", "untrusted", "hostile"] as const;
export type Trust = (typeof TRUST_LEVELS)[number];

const RANK: Record<Trust, number> = { operator: 0, internal: 1, untrusted: 2, hostile: 3 };

/** A level name, or null for anything else. */
export function parseTrust(v: unknown): Trust | null {
  return typeof v === "string" && (TRUST_LEVELS as readonly string[]).includes(v.trim()) ? (v.trim() as Trust) : null;
}

/** The lowest of the given levels; an unknown or missing value counts as `untrusted` (fail low). */
export function lowest(...levels: unknown[]): Trust {
  let out: Trust = "operator";
  for (const v of levels) {
    const t = parseTrust(v) ?? "untrusted";
    if (RANK[t] > RANK[out]) out = t;
  }
  return out;
}

/** `a` is at least as trusted as `b`. */
export const atLeast = (a: Trust, b: Trust): boolean => RANK[a] <= RANK[b];

/**
 * Input channels and their trust. Outsider-writable text and anything derived from it is `untrusted`; the base branch
 * (it only changes through the merge rules), gate output and the ledger of internal runs are `internal`; a person on
 * an authenticated channel is `operator`. `asks` take the lineage of the runs that wrote them (`lineageTrust`).
 */
export const CHANNELS = {
  chat: "untrusted",
  "chat-research": "untrusted",
  mail: "untrusted",
  feedback: "untrusted",
  "watch-errors": "untrusted",
  "watch-events": "untrusted",
  "feature-requests": "untrusted",
  learned: "untrusted",
  web: "untrusted",
  "product-db": "untrusted",
  marketplace: "untrusted",
  repo: "internal",
  ci: "internal",
  operator: "operator",
} as const satisfies Record<string, Trust>;
export type Channel = keyof typeof CHANNELS | "asks";

/** The channels each job kind reads by default (`inputs` in a job's config replaces them). */
export const KIND_INPUTS: Record<JobKind, readonly Channel[]> = {
  bugfix: ["repo", "watch-errors", "watch-events", "feedback"],
  feature: ["repo", "feature-requests", "watch-events", "feedback"],
  support: ["repo", "feedback", "mail"],
  "support-research": ["repo", "chat"],
  insights: ["repo", "watch-events"],
  keywords: ["repo", "web", "feedback", "watch-events"],
  growth: ["repo", "web"],
  blog: ["repo", "web"],
  // a custom job reads whatever its prompt says: untrusted unless the job names its inputs
  custom: ["repo", "web"],
  release: ["repo", "ci"],
  // the daily security scan: the repo, the host and the scanners' own findings (no outsider text)
  security: ["repo", "ci"],
  extended: ["repo", "ci"],
  "kit-update": ["repo", "ci"],
  followup: ["repo", "asks"],
};

/** Trust of a channel list; an unknown name is untrusted. `asks` is resolved by the caller (lineage) and skipped here. */
export function channelTrust(channels: readonly string[]): Trust {
  return lowest(
    ...channels
      .filter((c) => c !== "asks")
      .map((c) => (Object.hasOwn(CHANNELS, c) ? CHANNELS[c as keyof typeof CHANNELS] : "untrusted")),
  );
}

/** A job's input channels: its own `inputs`, else its kind's default. */
export const inputsOf = (job: { kind: JobKind; inputs?: readonly string[] | null }): readonly string[] =>
  job.inputs?.length ? job.inputs : KIND_INPUTS[job.kind];

/**
 * The lineage of a follow-up: the lowest trust recorded on the runs its tasks come from. A run with no recorded trust
 * (older ledger rows, a row someone wrote by hand) is untrusted; only a person's `record --ask` row carries `operator`.
 */
export function lineageTrust(runs: { trust?: string | null }[]): Trust {
  return runs.length ? lowest(...runs.map((r) => r.trust ?? "untrusted")) : "untrusted";
}

/** A precheck's `KIT_INPUT_TRUST: <level>` line (may only lower trust), or null. */
export function precheckTrust(stdout: string): Trust | null {
  const levels = [...stdout.matchAll(/^KIT_INPUT_TRUST:[ \t]*(\S*)/gm)].map(
    (x) => parseTrust((x[1] ?? "").toLowerCase()) ?? "untrusted",
  );
  return levels.length ? lowest(...levels) : null;
}

/** Why the run has the trust it has: one line for the run file and the dry run. */
export interface TrustOf {
  trust: Trust;
  channels: readonly string[];
  why: string[];
}

/**
 * A run's trust: the lowest of its input channels, its follow-up lineage, the precheck's trust line and its flagged
 * input (any flagged id = hostile). Each of those can only lower the result.
 */
export function runTrust(
  job: { kind: JobKind; inputs?: readonly string[] | null },
  o: { flagged?: readonly string[]; precheck?: Trust | null; lineage?: Trust | null } = {},
): TrustOf {
  const channels = inputsOf(job);
  const why: string[] = [];
  const base = channelTrust(channels);
  why.push(`inputs ${channels.join(",")} = ${base}`);
  let t = base;
  if (channels.includes("asks")) {
    const l = o.lineage ?? "untrusted";
    why.push(`asks lineage = ${l}`);
    t = lowest(t, l);
  }
  if (o.precheck) {
    why.push(`precheck says ${o.precheck}`);
    t = lowest(t, o.precheck);
  }
  if (o.flagged?.length) {
    why.push(`flagged input ${o.flagged.slice(0, 5).join(",")}`);
    t = lowest(t, "hostile");
  }
  return { trust: t, channels, why };
}
