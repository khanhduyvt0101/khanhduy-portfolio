#!/usr/bin/env bun
/**
 * Calibration report of the shadow first stage (`scripts/first-stage.ts`, standard `security.md` rule 4): reads
 * `<stateDir>/first-stage.jsonl` (one row per contained merge decision: the first stage's scores and the second
 * check's verdict) and proposes one threshold per category = just above the highest score the second check ALLOWED,
 * with how many of its holds that threshold would also catch. Enforcing stays a person's decision: the report says
 * `ready` only when enough allowed changes back the "no new holds" bound (zero false holds in n allowed changes
 * bounds the rate at about 3/n; 150 = 2 %). The thresholds are fitted on these rows: before enforcing, freeze them
 * and check them on newer allowed changes (an independent sample).
 *
 *   bun kit/core/autopilot/scripts/first-stage-report.ts <first-stage.jsonl>... [--min 150] [--json]
 */
import { existsSync, readFileSync } from "node:fs";

export interface FirstStageRow {
  scores?: Record<string, number>;
  second?: string;
  category?: string;
  error?: string;
}

export function firstStageReport(rows: FirstStageRow[], min = 150) {
  const decided = rows.filter((r) => r.scores && (r.second === "ok" || r.second === "hold"));
  // only complete score sets count: a row missing a category is no evidence for that category's threshold
  const keys = [...new Set(decided.flatMap((r) => Object.keys(r.scores ?? {})))];
  const scored = decided.filter((r) => keys.every((k) => typeof r.scores?.[k] === "number"));
  const allowed = scored.filter((r) => r.second === "ok");
  const held = scored.filter((r) => r.second === "hold");
  const cats = [...new Set(scored.flatMap((r) => Object.keys(r.scores ?? {})))].sort();
  const categories = cats.map((c) => {
    const maxAllowed = Math.max(0, ...allowed.map((r) => r.scores?.[c] ?? 0));
    // just above every allowed score, never below 0.5 (a coin flip never holds on its own)
    const threshold = Math.min(1, Math.max(0.5, Math.round((maxAllowed + 0.05) * 100) / 100));
    const caught = held.filter((r) => (r.scores?.[c] ?? 0) >= threshold).length;
    return { category: c, maxAllowed, threshold, caught, usable: threshold < 1 };
  });
  const anyCaught = held.filter((r) =>
    categories.some((k) => k.usable && (r.scores?.[k.category] ?? 0) >= k.threshold),
  );
  return {
    rows: rows.length,
    errors: rows.filter((r) => r.error).length,
    incomplete: decided.length - scored.length,
    allowed: allowed.length,
    held: held.length,
    falseHoldBound: allowed.length ? Math.min(1, 3 / allowed.length) : 1,
    categories,
    heldCaught: anyCaught.length,
    ready: allowed.length >= min,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--min");
  const min = i >= 0 ? Number(args[i + 1]) || 150 : 150;
  const files = args.filter((a, n) => !a.startsWith("--") && args[n - 1] !== "--min");
  const rows: FirstStageRow[] = [];
  for (const f of files) {
    if (!existsSync(f)) continue;
    for (const l of readFileSync(f, "utf8").split("\n")) {
      try {
        if (l.trim()) rows.push(JSON.parse(l));
      } catch {}
    }
  }
  const r = firstStageReport(rows, min);
  if (args.includes("--json")) console.log(JSON.stringify(r));
  else {
    console.log(
      `first stage: ${r.rows} rows (${r.errors} without scores), second check ok ${r.allowed} / hold ${r.held}; ` +
        `false-hold bound ~${Math.round(r.falseHoldBound * 100)} %; holds also caught ${r.heldCaught}/${r.held}; ` +
        (r.ready ? "READY for a person to decide on enforcing" : `not ready (needs ${min} allowed)`),
    );
    for (const c of r.categories)
      console.log(
        `  ${c.category}: max allowed ${c.maxAllowed.toFixed(3)} -> threshold ${c.threshold} (catches ${c.caught})`,
      );
  }
}
