/**
 * State of the daily `security` job per product: `<stateDir>/security/<product>/`
 * - `state.json`: the last scanned commit, the session-log watermark, when each finding was first seen (so a finding
 *   is news once) and how often the agent was opened for each patch-level fix (capped).
 * - `report.json` / `report.md`: the newest scan, redacted (rule, file:line, package, advisory; never a value).
 * The owner's digest lists findings first seen since the last digest (`digestLines`, called by `report.ts`).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FindingKind = "secret" | "log-secret" | "vuln" | "host" | "tool" | "image" | "fixed";

export interface Finding {
  kind: FindingKind;
  /** Stable id of the finding (gitleaks fingerprint, advisory + package + version + lockfile, host check id). */
  fp: string;
  /** One redacted line for people and the agent. */
  text: string;
  /** vuln only: a fix the job applies on its own: same major.minor, or (`minor`) same major for High/Critical. */
  patch?: { name: string; from: string; to: string; source: string; minor?: true };
  /** secret only: the value equals a live secret of this host (hash match). */
  live?: boolean;
  /** image only: a running image of this product with fixable High/Critical packages (`images.ts`); `capped` = the
   * agent already had its sessions for this fix set this week (the line stays, the agent leaves it). */
  image?: {
    ref: string;
    services: string[];
    packages: { name: string; from: string; to: string; type: string; severity: string; id: string; held?: true }[];
    more: number;
    /** every fix is a new major of an app package: no session, `kit-sla` owns it */
    held?: true;
    capped?: boolean;
    /** no package with a fix: the image is older than the weekly rebuild age (`images.ts`) */
    rebuild?: true;
  };
  /** Kept out of the digest (another line already says it, e.g. the host part lists every image package). */
  quiet?: boolean;
}

export interface SecurityState {
  lastSha?: string;
  logsSince?: number;
  seen: Record<string, number>;
  attempts: Record<string, number[]>;
  /** First time each minor fix target (lockfile|package|from|to) was offered: the 72 h hold counts from it. */
  fixSeen?: Record<string, number>;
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

/** Scanner text and file paths are data: a newline or control character must never start a second report row. */
const oneLine = (t: string) =>
  [...t].map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? "_" : ch)).join("");

export function writeReport(stateDir: string, product: string, r: SecurityReport) {
  const dir = securityDir(stateDir, product);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(join(dir, "report.json"), r);
  const md = [
    `# Security scan ${new Date(r.at).toISOString()} (${product})`,
    "",
    "Values are never shown. `patch`, `image fix` and `image rebuild` lines are the only changes this job applies itself; `fixed` lines were already put back by the host.",
    "",
    ...r.findings.flatMap((f) => {
      const fix = f.image && !f.image.capped && !f.image.held;
      const head = `- [${f.kind}${f.patch ? (f.patch.minor ? " patch minor" : " patch") : ""}${fix ? (f.image?.rebuild ? " rebuild" : " fix") : f.image?.held ? " held" : ""}${f.live ? " LIVE" : ""}${f.firstSeen >= r.at ? " new" : ""}] ${oneLine(f.text)}`;
      if (!f.image) return [head];
      return [
        head,
        `  - services: ${f.image.services.join(", ") || "(none named)"}`,
        ...f.image.packages.map(
          (p) => `  - ${p.type} ${p.name} ${p.from} -> ${p.to} (${p.severity} ${p.id})${p.held ? " held: major" : ""}`,
        ),
        ...(f.image.more ? [`  - (+${f.image.more} more packages)`] : []),
      ];
    }),
    ...(r.notes.length ? ["", "Notes:", ...r.notes.map((n) => `- ${n}`)] : []),
    "",
  ];
  writeFileSync(join(dir, "report.md"), md.join("\n"), { mode: 0o600 });
}

/** Digest lines: findings first seen after `since` (at most 3 named, the rest counted). */
export function digestLines(stateDir: string, product: string, since: number): string[] {
  const r = readReport(stateDir, product);
  if (!r) return [];
  const all = r.findings.filter((f) => f.firstSeen > since && !f.quiet);
  const line = (head: string, xs: typeof all) =>
    `${head}: ${xs
      .slice(0, 3)
      .map((f) => f.text.slice(0, 90))
      .join("; ")}${xs.length > 3 ? ` (+${xs.length - 3} more)` : ""}`;
  const fixed = all.filter((f) => f.kind === "fixed");
  const fresh = all.filter((f) => f.kind !== "fixed");
  return [
    ...(fresh.length ? [line(`security: ${fresh.length} new finding(s)`, fresh)] : []),
    ...(fixed.length ? [line(`security: auto-fixed ${fixed.length}`, fixed)] : []),
  ];
}
