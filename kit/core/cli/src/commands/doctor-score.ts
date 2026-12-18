import { join } from "node:path";
import { readText, writeJson } from "../fsx.ts";
import type { Finding } from "./doctor.ts";

/** engineering.md 9: the eight pillars and the doctor findings that fail each. Unlisted ids count nowhere. */
export const PILLARS: Record<string, string[]> = {
  style: ["git-hooks-missing", "git-hooks-not-installed", "biome-local-rules", "catalog-drift"],
  build: ["manifest-invalid", "config-invalid", "pack-path-missing", "hosted-ci", "deploy-no-target"],
  testing: ["coverage-thresholds", "essential-flows-missing", "smoke-missing", "compat-missing"],
  docs: [
    "agents-missing",
    "agents-too-large",
    "package-agents-too-large",
    "claude-md",
    "managed-missing",
    "lessons-too-long",
    "docs-extra",
  ],
  devenv: ["rgignore-missing", "rgignore-core", "env-alias"],
  quality: ["file-too-long", "customization-undocumented", "adopt-debt"],
  observability: ["wire-check-missing", "watch-key-nonprod"],
  security: [
    "env-store-shared",
    "foreign-nonprod",
    "security-tier-too-low",
    "data-map-missing",
    "bunfig-cooldown-missing",
    "trusted-deps-implicit",
    "compose-unhardened",
  ],
};

export const BASELINE_PATH = ".kit/doctor-baseline.json";

type Counts = Record<string, number>;

/** Failing findings (errors and warnings) per id. */
export function countFindings(findings: Finding[]): Counts {
  const out: Counts = {};
  for (const f of findings) if (f.severity !== "info") out[f.id] = (out[f.id] ?? 0) + 1;
  return out;
}

export const readBaseline = (root: string): Counts | null => {
  const text = readText(join(root, BASELINE_PATH));
  try {
    return text === null ? null : (JSON.parse(text).counts as Counts);
  } catch {
    return null;
  }
};

export const writeBaseline = (root: string, findings: Finding[]): void =>
  writeJson(join(root, BASELINE_PATH), {
    why: "kit doctor --ratchet: counts at or below these are legacy",
    counts: countFindings(findings),
  });

/** Findings above the baseline count per id (no baseline: every failing finding is new). */
export function newCounts(findings: Finding[], baseline: Counts | null): Counts {
  const out: Counts = {};
  for (const [id, n] of Object.entries(countFindings(findings))) {
    const extra = n - (baseline?.[id] ?? 0);
    if (extra > 0) out[id] = extra;
  }
  return out;
}

/** `kit doctor --score`: one line per repo, `x/8 pillars pass`, codes split new vs legacy. Display only. */
export function score(product: string, kitSha: string, findings: Finding[], baseline: Counts | null) {
  const all = countFindings(findings);
  const fresh = newCounts(findings, baseline);
  const pillars: Record<string, { pass: boolean; new: Counts; legacy: Counts }> = {};
  for (const [name, ids] of Object.entries(PILLARS)) {
    const p = { pass: true, new: {} as Counts, legacy: {} as Counts };
    for (const id of ids) {
      const n = all[id] ?? 0;
      if (!n) continue;
      p.pass = false;
      const f = fresh[id] ?? 0;
      if (f) p.new[id] = f;
      if (n - f) p.legacy[id] = n - f;
    }
    pillars[name] = p;
  }
  const passing = Object.values(pillars).filter((p) => p.pass).length;
  return { product, kitSha, summary: `${passing}/8 pillars pass`, pillars };
}
