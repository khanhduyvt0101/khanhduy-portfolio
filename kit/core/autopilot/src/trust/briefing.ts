// Decision layer: what a run's `kit context` briefing may carry (standard `security.md` rule 14). Every provider of
// the briefing names its input channel; a run of operator/internal trust (release, security, follow-up, ...) gets a
// provider of outsiders' text (feedback previews, Watch issue titles, web research) as its SHAPE only: numbers,
// booleans and list lengths. Untrusted runs (contained anyway) get the whole text. The runner enforces this from the
// structured `kit context --json` reply, so no flag or CLI version can turn it off; a provider without a channel is
// outsiders' text.

import { lowest } from "./table.ts";

/** Channels whose data an operator/internal run may read as text: the repo, gate/CI output, operator config. */
export const TRUSTED_CHANNELS: ReadonlySet<string> = new Set(["repo", "ci", "operator"]);

/** Top-level fields of a provider's data kept by name (the rest are dropped). */
const MAX_KEYS = 20;

/**
 * The shape of outsiders' data: numbers and booleans stay, a list becomes its length, every string goes (ids too); the
 * provider's top-level fields keep their names (at most 20 that look like a field name), any object below them
 * becomes its key count (it may be a map keyed by outsider text).
 */
export function shapeOnly(v: unknown, depth = 0): unknown {
  if (typeof v === "number" || typeof v === "boolean" || v === null) return v;
  if (Array.isArray(v)) return v.length;
  if (typeof v !== "object") return undefined;
  const entries = Object.entries(v as Record<string, unknown>);
  // below the provider's own top-level fields an object may be a map keyed by outsider text: only its size
  if (depth >= 1) return entries.length;
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const [k, x] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,23}$/.test(k)) continue;
    const y = shapeOnly(x, depth + 1);
    if (y === undefined) continue;
    if (++n > MAX_KEYS) break;
    out[k] = y;
  }
  return out;
}

interface ProviderReply {
  available?: boolean;
  channel?: string;
  reason?: string;
  data?: unknown;
}

/** A run of operator or internal trust: its briefing carries no outsiders' text. */
export const trustedRun = (trust: string | undefined): boolean => {
  const t = lowest(trust || "untrusted");
  return t === "operator" || t === "internal";
};

/**
 * The briefing text a run of `trust` gets from the `kit context --json` reply (`data`). Untrusted runs: the CLI's own
 * text. Operator/internal runs: rebuilt from the providers, outsiders' channels as `{withheld, shape}`.
 */
export function briefingText(data: Record<string, unknown>, trust: string | undefined): string {
  const own = typeof data.briefing === "string" ? data.briefing : JSON.stringify(data);
  if (!trustedRun(trust)) return own;
  const providers =
    data.providers && typeof data.providers === "object" ? (data.providers as Record<string, ProviderReply>) : {};
  const head = own.split("\n", 1)[0] ?? "";
  const lines = [head.startsWith("# Briefing:") ? head : "# Briefing"];
  for (const [id, r] of Object.entries(providers)) {
    if (!/^[A-Za-z0-9_.-]{1,60}$/.test(id) || !r || typeof r !== "object") continue;
    const trusted = TRUSTED_CHANNELS.has(r.channel ?? "");
    lines.push("", `## ${id}`);
    if (!r.available) lines.push(trusted ? `not available: ${r.reason ?? ""}` : "not available");
    else if (trusted) lines.push(JSON.stringify(r.data, null, 1));
    else
      lines.push(
        JSON.stringify(
          {
            withheld: `outsiders' text (channel ${/^[a-z-]{1,30}$/.test(r.channel ?? "") ? r.channel : "unknown"}): counts only for a ${lowest(trust)} run`,
            shape: shapeOnly(r.data),
          },
          null,
          1,
        ),
      );
  }
  return lines.join("\n");
}
