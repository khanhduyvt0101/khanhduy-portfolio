/**
 * The two scanners behind the gate check and the daily `security` job: secrets (gitleaks) and known-vulnerable
 * dependencies (osv-scanner). Findings never carry a secret value: the gate asks gitleaks to redact, and the daily
 * job keeps only a sha256 of a value (to tell a live secret from an old one) in memory.
 *
 * Allowlists are the scanners' own files at the repo root, so a team that already uses them needs nothing new:
 * `.gitleaksignore` (finding fingerprints) / `.gitleaks.toml`, inline `gitleaks:allow`, and `osv-scanner.toml`
 * (`[[IgnoredVulns]]` with `reason` and `ignoreUntil`). osv-scanner sends package names and versions (never code) to
 * the public OSV API.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { runTool, sha256 } from "./tools.ts";

export type Run = typeof runTool;

/** Used when the repo has no `.gitleaks.toml` (gitleaks rules minus the vendored `kit/`). */
export const DEFAULT_GITLEAKS_CONFIG = join(import.meta.dir, "gitleaks.toml");

export interface SecretFinding {
  rule: string;
  file: string;
  line: number;
  commit: string;
  fingerprint: string;
  /** sha256 of the secret value; only when the caller asked for it (`hash: true`). */
  hash?: string;
}

/** Lockfile names osv-scanner reads (one per ecosystem the fleet or a buyer is likely to use). */
export const LOCKFILES = new Set([
  "bun.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "go.mod",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "requirements.txt",
  "Gemfile.lock",
  "composer.lock",
  "pubspec.lock",
  "Package.resolved",
  "gradle.lockfile",
  "mix.lock",
]);
export const isLockfile = (path: string) => LOCKFILES.has(basename(path));

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return dir;
}

/**
 * gitleaks over `args` (a `git` or `dir` scan of `cwd`); the JSON report goes to stdout (`-r -`), so no file ever
 * holds a finding. `hash` = keep the sha256 of each value (unredacted run, values only in this process's memory);
 * otherwise gitleaks redacts.
 */
export function gitleaks(
  bin: string,
  cwd: string,
  args: string[],
  opts: { hash?: boolean; timeoutMs?: number; run?: Run; ignoreAllow?: boolean } = {},
): { findings: SecretFinding[]; error: string | null } {
  const home = scratch("kit-gitleaks-");
  try {
    const flags = ["--no-banner", "-l", "error", "-f", "json", "-r", "-", "--exit-code", "0"];
    if (!opts.hash) flags.push("--redact");
    // an untrusted change must not allow its own secret with an inline `gitleaks:allow` comment
    if (opts.ignoreAllow) flags.push("--ignore-gitleaks-allow");
    const own = join(cwd, ".gitleaks.toml");
    flags.push("-c", existsSync(own) ? own : DEFAULT_GITLEAKS_CONFIG);
    if (existsSync(join(cwd, ".gitleaksignore"))) flags.push("-i", join(cwd, ".gitleaksignore"));
    const r = (opts.run ?? runTool)(bin, [...args, ...flags], { cwd, timeoutMs: opts.timeoutMs, home });
    if (r.code !== 0) return { findings: [], error: `gitleaks exit ${r.code}` };
    // strict (an untrusted change): no report at all is no proof of a clean scan
    if (opts.ignoreAllow && !r.stdout.trim()) return { findings: [], error: "gitleaks: empty report" };
    const rows = JSON.parse(r.stdout.trim() || "[]") as Record<string, unknown>[];
    return {
      findings: rows.map((x) => ({
        rule: String(x.RuleID ?? ""),
        file: String(x.File ?? ""),
        line: Number(x.StartLine ?? 0),
        commit: String(x.Commit ?? ""),
        fingerprint: String(x.Fingerprint ?? ""),
        ...(opts.hash && typeof x.Secret === "string" && x.Secret
          ? { hash: sha256(new TextEncoder().encode(x.Secret)) }
          : {}),
      })),
      error: null,
    };
  } catch {
    return { findings: [], error: "gitleaks: unreadable report" };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export interface Vuln {
  id: string;
  aliases: string[];
  ecosystem: string;
  name: string;
  version: string;
  source: string;
  /** Highest CVSS score osv-scanner reports for the group; null when it has none. */
  score: number | null;
  /** Lowest fixed version above `version`, or null. */
  fixed: string | null;
}

/** "1.2.3" > "1.2.10"? Numeric per dot part, prefix `v` dropped; a pre-release sorts before its release. */
export function cmpVersion(a: string, b: string): number {
  const norm = (v: string) => v.replace(/^v/, "").split(/[+]/)[0] ?? "";
  const [ma = "", pa] = norm(a).split("-", 2);
  const [mb = "", pb] = norm(b).split("-", 2);
  const xa = ma.split(".");
  const xb = mb.split(".");
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const na = Number.parseInt(xa[i] ?? "0", 10) || 0;
    const nb = Number.parseInt(xb[i] ?? "0", 10) || 0;
    if (na !== nb) return na < nb ? -1 : 1;
  }
  if (pa && !pb) return -1;
  if (!pa && pb) return 1;
  return (pa ?? "").localeCompare(pb ?? "");
}

/** Same major and minor: the only bump the daily job may apply on its own (`security.md`). */
export function patchLevel(from: string, to: string): boolean {
  const mm = (v: string) => v.replace(/^v/, "").split(".").slice(0, 2).join(".");
  return mm(from) === mm(to) && cmpVersion(to, from) > 0;
}

/** No major between them; a `0.x` minor counts as one (semver: anything may break). */
export function sameMajor(from: string, to: string): boolean {
  const [a = "", am = ""] = from.replace(/^v/, "").split(".");
  const [b = "", bm = ""] = to.replace(/^v/, "").split(".");
  return a === b && (a !== "0" || am === bm);
}

export const HIGH = 7;

type OsvPackage = {
  package?: { name?: string; version?: string; ecosystem?: string };
  vulnerabilities?: {
    id?: string;
    affected?: { package?: { name?: string; ecosystem?: string }; ranges?: { events?: Record<string, string>[] }[] }[];
  }[];
  groups?: { ids?: string[]; aliases?: string[]; max_severity?: string }[];
};

/** Parse `osv-scanner --format json` into one row per (vulnerability group, package). */
export function parseOsv(json: string): Vuln[] {
  const d = JSON.parse(json || "{}") as { results?: { source?: { path?: string }; packages?: OsvPackage[] }[] };
  const out: Vuln[] = [];
  for (const r of d.results ?? [])
    for (const p of r.packages ?? []) {
      const version = p.package?.version ?? "";
      for (const g of p.groups ?? []) {
        const ids = g.ids ?? [];
        const fixes = (p.vulnerabilities ?? [])
          .filter((v) => v.id && ids.includes(v.id))
          .flatMap((v) => v.affected ?? [])
          // only this package's ranges: an advisory can list sibling packages with their own fixes
          .filter((a) => !a.package?.name || a.package.name === p.package?.name)
          .flatMap((a) => a.ranges ?? [])
          .flatMap((rg) => rg.events ?? [])
          .map((e) => e.fixed)
          .filter((f): f is string => !!f && cmpVersion(f, version) > 0)
          .sort(cmpVersion);
        const score = Number.parseFloat(g.max_severity ?? "");
        out.push({
          id: ids[0] ?? "",
          aliases: g.aliases ?? [],
          ecosystem: p.package?.ecosystem ?? "",
          name: p.package?.name ?? "",
          version,
          source: r.source?.path ?? "",
          score: Number.isFinite(score) ? score : null,
          fixed: fixes[0] ?? null,
        });
      }
    }
  return out;
}

/**
 * osv-scanner over lockfiles (`-L` each) or a directory (`-r`). Exit 0 = none, 1 = found; anything else (no network,
 * a parse error) is an error the caller reports, never a finding.
 */
export function osv(
  bin: string,
  target: { lockfiles: string[] } | { dir: string },
  opts: { config?: string; timeoutMs?: number; run?: Run } = {},
): { vulns: Vuln[]; error: string | null } {
  const home = scratch("kit-osv-");
  try {
    const args = ["scan", "source", "--format", "json"];
    if (opts.config && existsSync(opts.config)) args.push("--config", opts.config);
    if ("dir" in target) args.push("-r", target.dir);
    else for (const f of target.lockfiles) args.push("-L", f);
    const r = (opts.run ?? runTool)(bin, args, { timeoutMs: opts.timeoutMs ?? 60_000, home });
    if (r.code !== 0 && r.code !== 1) {
      // "no package sources found" is not an error: nothing to scan
      if (/no package sources found/i.test(r.stderr)) return { vulns: [], error: null };
      return {
        vulns: [],
        error: `osv-scanner exit ${r.code}: ${r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 200)}`,
      };
    }
    return { vulns: parseOsv(r.stdout), error: null };
  } catch (e) {
    return { vulns: [], error: `osv-scanner: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Write `git show <rev>:<path>` for each path under `dir/<path>` (the name tells osv-scanner the format). */
export function checkoutFiles(
  git: (args: string[]) => string | null,
  rev: string,
  paths: string[],
  dir: string,
): string[] {
  const out: string[] = [];
  for (const p of paths) {
    const body = git(["show", `${rev}:${p}`]);
    if (body === null) continue;
    const file = join(dir, p);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
    out.push(file);
  }
  return out;
}

export const vulnKey = (v: Pick<Vuln, "id" | "name">) => `${v.id}|${v.name}`;
export const vulnLine = (v: Vuln) =>
  `${v.name}@${v.version} ${v.id}${v.aliases.find((a) => a.startsWith("CVE-")) ? ` (${v.aliases.find((a) => a.startsWith("CVE-"))})` : ""}` +
  `${v.score !== null ? ` cvss ${v.score}` : ""}${v.fixed ? `, fixed in ${v.fixed}` : ", no fix yet"}`;
