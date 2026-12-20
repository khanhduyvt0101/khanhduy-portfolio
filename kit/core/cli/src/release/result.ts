/**
 * The release result contract (standard `release-contract.md` rule 7): a release command run by `kit release` writes
 * one JSON object to the file named in `$KIT_RESULT` and exits 0, 3, 4 or 5. An exit counts only when the JSON shows
 * the evidence for it; anything else (exit 1, another code, a timeout, a missing or bad file, evidence that does not
 * match the exit) is an UNKNOWN outcome: the product is put on hold and nobody rolls back a second time.
 *
 * | exit | meaning                         | evidence in `$KIT_RESULT`                                             |
 * |------|---------------------------------|-----------------------------------------------------------------------|
 * | 0    | live, no-op or submitted        | `targets[].current` (or `receipt` for a store) for every target, or `state: "noop"` |
 * | 3    | a human step is needed          | `human[]`, and no target changed (or a receipted pending state)       |
 * | 4    | refused, nothing changed        | `state: "unchanged"`, every target `previous` == `current`            |
 * | 5    | failed and restored             | `previous` and `restored` (== `previous`) for every touched target    |
 *
 * Product commands import `writeResult` from `kit/core/rollout/src/release-result.ts` (self-contained: deploy scripts that
 * typecheck only the rollout sources keep working); any language may write the same JSON by hand.
 * `kit/core/cli/src/release/result.ts` is a byte copy of this file: the CLI is a base module and must not import rollout,
 * which iOS-only products lack (test/base-modules-closed.test.ts keeps both equal; edit here, then copy).
 */
import { writeFileSync } from "node:fs";

export type ResultState = "live" | "noop" | "submitted" | "human" | "unchanged" | "restored";

export interface ReleaseTarget {
  /** Target id the product uses (`api`, `website`, `ios`, a Worker name). */
  id: string;
  /** Live id before the release (version id, image digest, build number). */
  previous?: string | null;
  /** Live id after the release. */
  current?: string | null;
  /** Live id after a restore (exit 5): must equal `previous`. */
  restored?: string | null;
  /** Durable acceptance of an asynchronous channel (store submission id). */
  receipt?: string | null;
  /** How this target goes back: `pointer` (<= 1 min), `republish`, `rereview`. */
  rollback?: "pointer" | "republish" | "rereview";
}

export interface ReleaseResult {
  state: ResultState;
  targets?: ReleaseTarget[];
  /** Human steps left (exit 3): one line each, with the command or page. */
  human?: string[];
  /** Seconds per phase as the command measured them (build, upload, canary, observe, ...). */
  phases?: Record<string, number>;
  /** Free text for the record (never a secret). */
  note?: string;
}

export interface Verdict {
  /** The exit counted (evidence matched); false = unknown outcome -> hold. */
  counted: boolean;
  /** `released` | `noop` | `submitted` | `human_needed` | `unchanged` | `rolled_back` | `unknown`. */
  outcome: string;
  /** Why it did not count (empty when counted). */
  why: string;
}

/** Read and shape-check the `$KIT_RESULT` text; null with the reason when it is no result object. */
export function parseResult(text: string | null | undefined): { result: ReleaseResult | null; error: string } {
  if (!text?.trim()) return { result: null, error: "the command wrote no $KIT_RESULT" };
  if (Buffer.byteLength(text) > MAX_RESULT_BYTES)
    return { result: null, error: `$KIT_RESULT is over ${MAX_RESULT_BYTES} bytes` };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { result: null, error: "$KIT_RESULT is not JSON" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { result: null, error: "$KIT_RESULT is no object" };
  const r = raw as Record<string, unknown>;
  const states: ResultState[] = ["live", "noop", "submitted", "human", "unchanged", "restored"];
  if (!states.includes(r.state as ResultState))
    return { result: null, error: `$KIT_RESULT state must be one of ${states.join(", ")}` };
  if (r.targets !== undefined) {
    if (!Array.isArray(r.targets)) return { result: null, error: "$KIT_RESULT targets must be an array" };
    for (const t of r.targets) {
      if (!t || typeof t !== "object" || typeof (t as ReleaseTarget).id !== "string" || !(t as ReleaseTarget).id)
        return { result: null, error: "$KIT_RESULT targets[] need an id" };
      for (const k of ["previous", "current", "restored", "receipt"] as const) {
        const v = (t as ReleaseTarget)[k];
        if (v !== undefined && v !== null && typeof v !== "string")
          return { result: null, error: `$KIT_RESULT targets[].${k} must be a string` };
      }
    }
  }
  if (r.human !== undefined && (!Array.isArray(r.human) || r.human.some((h) => typeof h !== "string")))
    return { result: null, error: "$KIT_RESULT human must be an array of strings" };
  return { result: r as unknown as ReleaseResult, error: "" };
}

/** A result is a few ids, never a provider response: anything bigger is no result. */
export const MAX_RESULT_BYTES = 64_000;

const clip = (v: unknown) => (typeof v === "string" ? v.slice(0, 200) : null);

/**
 * Only the contract's own fields, clipped (what the journal and Watch keep): a command that dumps a provider response
 * into the file never gets its other fields recorded.
 */
export function cleanResult(r: ReleaseResult): ReleaseResult {
  const ROLLBACK = ["pointer", "republish", "rereview"];
  return {
    state: r.state,
    ...(r.targets
      ? {
          targets: r.targets.slice(0, 50).map((t) => ({
            id: String(t.id).slice(0, 100),
            ...(t.previous !== undefined ? { previous: clip(t.previous) } : {}),
            ...(t.current !== undefined ? { current: clip(t.current) } : {}),
            ...(t.restored !== undefined ? { restored: clip(t.restored) } : {}),
            ...(t.receipt !== undefined ? { receipt: clip(t.receipt) } : {}),
            ...(t.rollback && ROLLBACK.includes(t.rollback) ? { rollback: t.rollback } : {}),
          })),
        }
      : {}),
    ...(r.human ? { human: r.human.slice(0, 20).map((h) => String(h).slice(0, 300)) } : {}),
    ...(r.phases && typeof r.phases === "object"
      ? {
          phases: Object.fromEntries(
            Object.entries(r.phases)
              .filter(([k, v]) => /^[a-z0-9_-]{1,40}$/i.test(k) && typeof v === "number" && Number.isFinite(v))
              .slice(0, 30),
          ),
        }
      : {}),
    ...(typeof r.note === "string" ? { note: r.note.slice(0, 300) } : {}),
  };
}

const has = (v: string | null | undefined): v is string => typeof v === "string" && v.trim() !== "";

/** The exit table: does this exit count with this evidence? Pure; `timedOut` and signals are never counted. */
export function judge(code: number | null, result: ReleaseResult | null, timedOut = false): Verdict {
  const unknown = (why: string): Verdict => ({ counted: false, outcome: "unknown", why });
  if (timedOut) return unknown("the command ran past its time limit");
  if (code === null) return unknown("the command was killed by a signal");
  if (![0, 3, 4, 5].includes(code)) return unknown(`exit ${code} is not a counted release exit (0, 3, 4, 5)`);
  if (!result) return unknown(`exit ${code} without $KIT_RESULT evidence`);
  const targets = result.targets ?? [];
  if (code === 0) {
    if (result.state === "noop") {
      const moved = targets.filter((t) => (t.previous ?? null) !== (t.current ?? null)).map((t) => t.id);
      return moved.length
        ? unknown(`exit 0 noop but ${moved.join(", ")} moved`)
        : { counted: true, outcome: "noop", why: "" };
    }
    if (result.state !== "live" && result.state !== "submitted")
      return unknown(`exit 0 with state ${result.state} (expected live, noop or submitted)`);
    if (!targets.length) return unknown("exit 0 names no target");
    const bare = targets.filter((t) => !has(t.current) && !has(t.receipt)).map((t) => t.id);
    if (bare.length) return unknown(`exit 0: no current id or receipt for ${bare.join(", ")}`);
    return { counted: true, outcome: result.state === "submitted" ? "submitted" : "released", why: "" };
  }
  if (code === 3) {
    if (result.state !== "human") return unknown(`exit 3 with state ${result.state} (expected human)`);
    if (!result.human?.some((h) => h.trim())) return unknown("exit 3 lists no human step");
    // A partial may not park: every listed target is unchanged or holds a receipt of a pending state.
    const moved = targets
      .filter((t) => (t.previous ?? null) !== (t.current ?? null) && !has(t.receipt))
      .map((t) => t.id);
    if (moved.length) return unknown(`exit 3 but ${moved.join(", ")} changed without a receipt (partial)`);
    return { counted: true, outcome: "human_needed", why: "" };
  }
  if (code === 4) {
    if (result.state !== "unchanged") return unknown(`exit 4 with state ${result.state} (expected unchanged)`);
    const moved = targets.filter((t) => !has(t.previous) || t.previous !== t.current).map((t) => t.id);
    if (moved.length) return unknown(`exit 4 but ${moved.join(", ")} differ from the baseline (or have none)`);
    return { counted: true, outcome: "unchanged", why: "" };
  }
  // 5: failed and restored, with evidence for every touched target
  if (result.state !== "restored") return unknown(`exit 5 with state ${result.state} (expected restored)`);
  if (!targets.length) return unknown("exit 5 names no target");
  // every target is back on its previous id: restored (touched) or never moved (current == previous)
  const back = (t: ReleaseTarget) =>
    has(t.previous) && (has(t.restored) ? t.restored === t.previous : (t.current ?? null) === t.previous);
  const open = targets.filter((t) => !back(t)).map((t) => t.id);
  if (open.length) return unknown(`exit 5: no restore evidence (restored == previous) for ${open.join(", ")}`);
  if (!targets.some((t) => has(t.restored)))
    return unknown("exit 5 restored nothing (a release that changed nothing exits 4)");
  return { counted: true, outcome: "rolled_back", why: "" };
}

/** Write the result for `kit release` (no-op when `$KIT_RESULT` is unset: the command runs outside `kit release`). */
export function writeResult(result: ReleaseResult, env: Record<string, string | undefined> = process.env): void {
  const file = env.KIT_RESULT?.trim();
  if (file) writeFileSync(file, `${JSON.stringify(result)}\n`);
}
