/**
 * The gate's `security` check (`kit gate full`, on the calling machine before anything is offloaded, like the
 * lockfile check; `docs/standards/gates.md`). It looks only at what the change adds, so a product never fails on an
 * old finding:
 *
 * - secrets: gitleaks over the commits `base..HEAD` (every commit, so a key added then removed still counts: it is
 *   in the history the merge lands). A finding of a provider-specific rule fails the gate; `generic-api-key` warns.
 * - dependencies: only when a lockfile changed. osv-scanner on that lockfile at `HEAD`; a vulnerability
 *   at `HEAD` that the base lockfile did not have fails the gate only when it is high or critical (CVSS >= 7) AND a fix exists in the same
 *   major.minor (the agent can always take that one). Other new ones are warning lines.
 *
 * A missing scanner, no base branch or no network is a warning line, never a failure (the daily job reports a
 * missing scanner). A pass is cached per (base, HEAD, pins) in the Git common directory.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { checkoutFiles, gitleaks, HIGH, isLockfile, osv, patchLevel, type Run, vulnKey, vulnLine } from "./scan.ts";
import { findTool, toolFile } from "./tools.ts";

export interface GateSecurity {
  /** One line per finding or warning; the first line is the summary. */
  lines: string[];
  /** Set when the gate must fail: what to do, one line. */
  failure: string | null;
  cached: boolean;
}

export interface GateSecurityDeps {
  env?: Record<string, string | undefined>;
  run?: Run;
  git?: (root: string, args: string[]) => string | null;
  /** the commit to scan instead of `HEAD` (the autopilot runner scans a sandboxed run's branch from the base tree) */
  head?: string;
  /**
   * An untrusted change (autopilot, `security.md` rule 13): no pass cache, inline `gitleaks:allow` comments ignored, a
   * missing scanner, a scanner error or a timeout fails instead of warning, and `KIT_GATE_SECURITY=0` is ignored.
   */
  strict?: boolean;
}

function realGit(root: string, args: string[]): string | null {
  const p = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  return p.exitCode === 0 ? p.stdout.toString() : null;
}

/** The merge base the change is measured against: `--base`, else origin's default branch, main, master. */
export function securityBase(root: string, baseRef: string | undefined, git = realGit, at = "HEAD"): string | null {
  const head = git(root, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"])?.trim();
  const refs = baseRef ? [baseRef] : [...(head ? [head] : []), "origin/main", "origin/master", "main", "master"];
  for (const ref of refs) {
    const found = git(root, ["merge-base", at, ref])?.trim();
    if (found) return found;
  }
  return null;
}

/**
 * The lockfile text names `name` at exactly `version` (`name@version`, or the name with the version within the next 3
 * lines: package-lock puts them apart). Used to tell a finding the base already had (old) from a new one.
 */
export function knownIn(lines: string[], name: string, version: string): boolean {
  const exact = new RegExp(`(^|[^0-9A-Za-z.])${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^0-9A-Za-z.])`);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (!line.includes(name)) continue;
    if (line.includes(`${name}@${version}`) || lines.slice(i, i + 4).some((l) => exact.test(l))) return true;
  }
  return false;
}

export function gateSecurity(root: string, baseRef: string | undefined, deps: GateSecurityDeps = {}): GateSecurity {
  const t0 = performance.now();
  const env = deps.env ?? process.env;
  const git = deps.git ?? realGit;
  const took = () => `${(Math.round((performance.now() - t0) / 100) / 10).toFixed(1)} s`;
  const strict = deps.strict === true;
  if (env.KIT_GATE_SECURITY === "0" && !strict)
    return { lines: ["security: off (KIT_GATE_SECURITY=0)"], failure: null, cached: false };
  const head = git(root, ["rev-parse", deps.head ?? "HEAD"])?.trim();
  const base = head ? securityBase(root, baseRef, git, head) : null;
  if (!head || !base)
    return strict
      ? { lines: ["security: no base to compare with"], failure: "security: no base to compare with", cached: false }
      : { lines: ["security: no base branch to compare with: skipped"], failure: null, cached: false };
  if (base === head) return { lines: ["security: no new commits"], failure: null, cached: false };
  const common = git(root, ["rev-parse", "--git-common-dir"])?.trim();
  const cacheDir = common ? join(resolve(root, common), "kit-gate", "security") : null;
  const pins = `${toolFile("gitleaks")}+${toolFile("osv-scanner")}`;
  // the allowlists are part of the verdict: an edited .gitleaksignore must not reuse a pass made without it
  const policy = new Bun.CryptoHasher("sha256");
  for (const f of [".gitleaks.toml", ".gitleaksignore", "osv-scanner.toml"])
    policy.update(existsSync(join(root, f)) ? readFileSync(join(root, f)) : "-");
  const cacheFile = cacheDir
    ? join(cacheDir, `${base.slice(0, 12)}-${head.slice(0, 12)}-${pins}-${policy.digest("hex").slice(0, 12)}`)
    : null;
  if (cacheFile && !strict && existsSync(cacheFile)) return { lines: ["security: hit"], failure: null, cached: true };

  const warn: string[] = [];
  const fail: string[] = [];
  let complete = true;
  const commits = (git(root, ["rev-list", "--count", `${base}..${head}`]) ?? "?").trim();

  // secrets in every new commit
  const leaks = findTool("gitleaks", env);
  if (!leaks) {
    complete = false;
    warn.push("gitleaks is not installed (`bun kit/core/gates/src/security/tools.ts install`): secrets not scanned");
  } else {
    const r = gitleaks(leaks, root, ["git", ".", `--log-opts=${base}..${head}`], {
      run: deps.run,
      timeoutMs: strict ? 120_000 : 30_000,
      ignoreAllow: strict,
    });
    if (r.error) {
      complete = false;
      warn.push(r.error);
    }
    // the generic rule matches any long token next to a word like "key" (ids, public keys): a warning, not a stop
    for (const f of r.findings)
      (f.rule === "generic-api-key" ? warn : fail).push(
        `secret (${f.rule}) in ${f.file}:${f.line}, commit ${f.commit.slice(0, 8)}; fingerprint ${f.fingerprint}`,
      );
  }

  // dependencies, only when a lockfile changed
  const changed = (git(root, ["diff", "--name-only", base, head]) ?? "").split("\n").filter(isLockfile);
  if (changed.length) {
    const scanner = findTool("osv-scanner", env);
    if (!scanner) {
      complete = false;
      warn.push("osv-scanner is not installed: changed lockfiles not scanned");
    } else {
      const tmp = realpathSync(mkdtempSync(join(tmpdir(), "kit-gate-osv-")));
      try {
        const show = (args: string[]) => git(root, args);
        const cfg = join(root, "osv-scanner.toml");
        const now = checkoutFiles(show, head, changed, join(tmp, "head"));
        // one scan of the head lockfiles; a vulnerable version the base lockfile already had is old (daily job)
        const after = osv(scanner, { lockfiles: now }, { config: cfg, run: deps.run, timeoutMs: 20_000 });
        const baseLines = new Map(changed.map((p) => [p, (show(["show", `${base}:${p}`]) ?? "").split("\n")]));
        const before = {
          vulns: after.vulns.filter((v) =>
            knownIn(baseLines.get(relative(join(tmp, "head"), v.source)) ?? [], v.name, v.version),
          ),
          error: null,
        };
        const error = after.error ?? before.error;
        if (error) {
          complete = false;
          warn.push(error);
        } else {
          const old = new Set(before.vulns.map(vulnKey));
          for (const v of after.vulns.filter((x) => !old.has(vulnKey(x)))) {
            const blocking = (v.score ?? 0) >= HIGH && v.fixed !== null && patchLevel(v.version, v.fixed);
            (blocking ? fail : warn).push(`new vulnerable dependency: ${vulnLine(v)}`);
          }
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  }

  const head1 = `security: ${commits} commit(s), ${changed.length ? `${changed.length} lockfile(s)` : "no lockfile change"}, ${
    fail.length ? `${fail.length} finding(s)` : "clean"
  }${warn.length ? `, ${warn.length} warning(s)` : ""} (${took()})`;
  const lines = [head1, ...fail.map((l) => `  ${l}`), ...warn.map((l) => `  warning: ${l}`)];
  // an untrusted change is not let through on a scan that could not finish (no scanner, an error, a timeout)
  if (strict && !complete && !fail.length)
    return {
      lines,
      failure: `security: the scan of this change did not finish: ${warn[0] ?? "unknown"}`,
      cached: false,
    };
  if (fail.length)
    return {
      lines,
      failure:
        "security: a secret or a fixable high/critical vulnerability is new in this change: remove the secret from the " +
        "branch's commits (rewrite them before the merge) and treat it as leaked; take the fixed version of the " +
        "dependency. A false positive: add its fingerprint to .gitleaksignore / an [[IgnoredVulns]] entry with a reason " +
        "to osv-scanner.toml.",
      cached: false,
    };
  if (complete && !strict && cacheFile && cacheDir)
    try {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(cacheFile, "ok\n");
    } catch {}
  return { lines, failure: null, cached: false };
}
