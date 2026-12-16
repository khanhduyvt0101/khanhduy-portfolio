/**
 * State of the daily `security` job per product: `<stateDir>/security/<product>/`
 * - `state.json`: the last scanned commit, the session-log watermark, when each finding was first seen (so a finding
 *   is news once) and how often the agent was opened for each patch-level fix (capped).
 * - `report.json` / `report.md`: the newest scan, redacted (rule, file:line, package, advisory; never a value).
 * The owner's digest lists findings first seen since the last digest (`digestLines`, called by `report.ts`).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FindingKind = "secret" | "log-secret" | "vuln" | "host" | "tool";

export interface Finding {
  kind: FindingKind;
  /** Stable id of the finding (gitleaks fingerprint, advisory + package + version + lockfile, host check id). */
  fp: string;
  /** One redacted line for people and the agent. */
  text: string;
  /** vuln only: a same major.minor fix exists (the one change the job applies on its own). */
  patch?: { name: string; from: string; to: string; source: string };
  /** secret only: the value equals a live secret of this host (hash match). */
  live?: boolean;
}

export interface SecurityState {
  lastSha?: string;
  logsSince?: number;
  seen: Record<string, number>;
  attempts: Record<string, number[]>;
}

export interface SecurityReport {
  at: number;
  findings: (Finding & { firstSeen: number })[];
  notes: string[];
}

export const securityDir = (stateDir: string, product: string) => join(stateDir, "security", product);

function readJson<T>(file: string, fallback: T): T {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, data: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 1)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export function readState(stateDir: string, product: string): SecurityState {
  const s = readJson<Partial<SecurityState>>(join(securityDir(stateDir, product), "state.json"), {});
  return { ...s, seen: s.seen ?? {}, attempts: s.attempts ?? {} };
}

export function writeState(stateDir: string, product: string, st: SecurityState) {
  const dir = securityDir(stateDir, product);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(join(dir, "state.json"), st);
}

export function readReport(stateDir: string, product: string): SecurityReport | null {
  return readJson<SecurityReport | null>(join(securityDir(stateDir, product), "report.json"), null);
}

export function writeReport(stateDir: string, product: string, r: SecurityReport) {
  const dir = securityDir(stateDir, product);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(join(dir, "report.json"), r);
  const md = [
    `# Security scan ${new Date(r.at).toISOString()} (${product})`,
    "",
    "Values are never shown. `patch` lines are the only changes this job applies itself.",
    "",
    ...r.findings.map(
      (f) =>
        `- [${f.kind}${f.patch ? " patch" : ""}${f.live ? " LIVE" : ""}${f.firstSeen >= r.at ? " new" : ""}] ${f.text}`,
    ),
    ...(r.notes.length ? ["", "Notes:", ...r.notes.map((n) => `- ${n}`)] : []),
    "",
  ];
  writeFileSync(join(dir, "report.md"), md.join("\n"), { mode: 0o600 });
}

/** Digest lines: findings first seen after `since` (at most 3 named, the rest counted). */
export function digestLines(stateDir: string, product: string, since: number): string[] {
  const r = readReport(stateDir, product);
  if (!r) return [];
  const fresh = r.findings.filter((f) => f.firstSeen > since);
  if (!fresh.length) return [];
  const shown = fresh.slice(0, 3).map((f) => f.text.slice(0, 90));
  const more = fresh.length > 3 ? ` (+${fresh.length - 3} more)` : "";
  return [`security: ${fresh.length} new finding(s): ${shown.join("; ")}${more}`];
}
