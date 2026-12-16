// Decision layer, part 3: the capability profile a run gets from its trust, and the one policy function the runner
// asks before an effect leaves the machine (merge, deploy; later typed effects). Standard `security.md`. Pure: the
// caller passes what it knows (changed files, the diff, canary values, the second check's exit) and acts on the answer.

import { readFileSync } from "node:fs";
import { protectedHits } from "../untrusted.ts";
import { atLeast, type Trust } from "./table.ts";

/** `operator`: today's power. `contained`: outsiders' input, merges only through `decide`. `reader`: answers only. */
export type Profile = "operator" | "contained" | "reader";
export const PROFILES: readonly Profile[] = ["operator", "contained", "reader"];

/**
 * The profile of a run, chosen before the session: operator/internal trust keeps the operator profile, anything lower
 * is contained; a live-chat research run, or a job that asks for it, is a reader. A job can ask for less, never more.
 */
export function profileOf(trust: Trust, job: { kind: string; profile?: string | null }): Profile {
  if (job.kind === "support-research" || job.profile === "reader") return "reader";
  if (job.profile === "contained") return "contained";
  return atLeast(trust, "internal") ? "operator" : "contained";
}

export type Decision = { allow: true } | { allow: false; reason: string; attack: boolean };

export interface MergeFacts {
  trust: Trust;
  profile: Profile;
  /** changed paths of the change (base...head) */
  files: string[];
  /** the change's diff text (canary scan) */
  diff: string;
  /** the job's protected globs (`Job.protectedPaths`) */
  protectedPaths: readonly string[];
  /** canary values (`canaryValues`) */
  canaries: readonly string[];
  /**
   * the second check's verdict: null = none could run (no command configured and no sandbox to review in), else its
   * exit code (0 ok, 3 suspicious, anything else = no verdict; 124 = timeout). A contained change needs a 0.
   */
  secondCheck: number | null;
  /** why the second check said what it said (a hold category or the reason none ran), for the PR's reason */
  secondCheckNote?: string;
  /** changed paths whose new version is no regular text file: a link, a submodule, an executable, a non-image binary */
  special?: readonly string[];
  /** what a deterministic look at the added lines found (hidden characters, very long lines) */
  hazards?: readonly string[];
  /** the change is too big to review (bytes of reviewed diff over the cap) */
  tooBig?: number;
  /** configured canary files that could not be read: the scan cannot run, so nothing untrusted merges */
  canaryMissing?: readonly string[];
  /** input ids the precheck flagged (named in the reason) */
  flagged?: readonly string[];
}

/** The canary value found in a text, if any (values shorter than 8 characters are ignored: too many false hits). */
export function canaryHit(text: string, canaries: readonly string[]): string | null {
  return canaries.find((c) => c.length >= 8 && text.includes(c)) ?? null;
}

/**
 * May this run's change merge (and so deploy)? Operator runs: yes (the job's own merge policy decides). Others: not
 * when the input was flagged, a protected path changed, a canary value is in the diff (an attack: `attack: true`), a
 * link/submodule/executable/binary changed, the added lines hide characters, the change is too big to review, or the
 * second check did not say ok (none could run = held). Every `allow: false` leaves the PR open with the reason;
 * nobody is asked.
 */
export function decideMerge(f: MergeFacts): Decision {
  // a canary in the diff is an attack whatever the profile: it never merges
  const canary = canaryHit(f.diff, f.canaries);
  if (canary) return { allow: false, reason: "a canary secret value is in the diff", attack: true };
  if (f.profile === "operator") return { allow: true };
  if (f.canaryMissing?.length)
    return {
      allow: false,
      reason: `canary file unreadable (${f.canaryMissing.join(", ")}): held, fail closed`,
      attack: false,
    };
  if (f.profile === "reader") return { allow: false, reason: "a reader run never merges", attack: false };
  if (f.trust === "hostile")
    return {
      allow: false,
      reason: f.flagged?.length
        ? `the guard flagged report(s) ${f.flagged.slice(0, 5).join(", ")} as a possible injection`
        : "the run read input the guard flagged as a possible injection",
      attack: false,
    };
  const hits = protectedHits(f.files, f.protectedPaths);
  if (hits.length)
    return {
      allow: false,
      reason: `untrusted input changed protected paths (${hits.slice(0, 6).join(", ")}${hits.length > 6 ? `, +${hits.length - 6}` : ""})`,
      attack: false,
    };
  if (f.special?.length)
    return {
      allow: false,
      reason: `untrusted input changed a link, submodule, executable or binary file (${f.special.slice(0, 4).join(", ")})`,
      attack: false,
    };
  if (f.hazards?.length) return { allow: false, reason: `the diff has ${f.hazards.join(", ")}`, attack: false };
  if (f.tooBig) return { allow: false, reason: `the change is too big to review (${f.tooBig} bytes)`, attack: false };
  const note = f.secondCheckNote ? ` (${f.secondCheckNote.slice(0, 120)})` : "";
  if (f.secondCheck === null)
    return { allow: false, reason: `no second check could run${note}: held, fail closed`, attack: false };
  if (f.secondCheck !== 0)
    return {
      allow: false,
      reason:
        f.secondCheck === 3
          ? `the second check found the change suspicious${note}`
          : `the second check did not pass (exit ${f.secondCheck})${note}: held, fail closed`,
      attack: false,
    };
  return { allow: true };
}

/** Canary values: the non-empty lines of the configured files; files that cannot be read are listed in `missing`. */
export function canaryValues(files: readonly string[]): { values: string[]; missing: string[] } {
  const out = new Set<string>();
  const missing: string[] = [];
  for (const f of files) {
    if (!f) continue;
    try {
      for (const line of readFileSync(f, "utf8").split("\n")) if (line.trim()) out.add(line.trim());
    } catch {
      missing.push(f);
    }
  }
  return { values: [...out], missing };
}
