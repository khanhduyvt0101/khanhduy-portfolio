/**
 * Zero-token precheck of the daily `security` job (`prompts/security.md`, `gates.md` "Security check"). It scans, writes a redacted report for the digest and the agent, and opens an agent session only for
 * the one class the job fixes itself: a vulnerable dependency with a fix in the same major.minor.
 *
 *   bun kit/core/autopilot/src/security/precheck.ts
 *
 * Scans: secrets in the commits since the last run (first run: the tracked tree, not the whole history), secrets in
 * agent session logs changed since the last run (host setting `KIT_SECURITY_LOG_DIRS`; report only), every lockfile
 * (osv-scanner), and the host (`KIT_HOST_SECURITY_CHECK`, e.g. the host-security module's `--check --json`; only in
 * the product named by `KIT_SECURITY_HOST_OWNER`, or in every product when that is unset).
 *
 * A secret in git whose sha256 is in `KIT_SECURITY_SECRET_HASHES` (a file of hashes of this host's live secret
 * values, written by the host-security module; values are never read here) is a confirmed live leak: one urgent
 * message through the product's report sinks. Nothing is ever rotated or rewritten by this job.
 *
 * Exit 0 = a patch-level fix waits (agent session), 1 = nothing for an agent (findings go to the digest), 2 = cannot
 * tell (the runner treats it as a machine failure).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gitleaks, osv, patchLevel, type Run, vulnLine } from "../../../gates/src/security/scan.ts";
import { findTool } from "../../../gates/src/security/tools.ts";
import { loadSettings } from "../config.ts";
import { hostSetting } from "../keywords.ts";
import { Ledger } from "../ledger.ts";
import { deliver, reportUrgent } from "../report.ts";
import type { Settings } from "../types.ts";
import { type Finding, readState, writeReport, writeState } from "./state.ts";

export type PrecheckResult = { code: 0 | 1 | 2; line: string };

/** The agent gets at most this many sessions per patch fix in 7 days; then the fix stays a digest line. */
export const FIX_ATTEMPTS = 2;
/** Session logs scanned per run (oldest changed first); the rest waits for the next run. */
export const LOG_BYTES_PER_RUN = 50 * 1024 * 1024;

export interface PrecheckDeps {
  run?: Run;
  now?: number;
  /** Shell for the host check (tests). */
  hostCheck?: (cmd: string) => { code: number | null; stdout: string };
  urgent?: (s: Settings, u: { id: string; title: string; kind: string; what: string }) => Promise<boolean | unknown>;
}

function git(root: string, args: string[]): string | null {
  const p = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  return p.exitCode === 0 ? p.stdout.toString() : null;
}

function realHostCheck(cmd: string): { code: number | null; stdout: string } {
  const p = Bun.spawnSync(["sh", "-c", cmd], { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: 15_000 });
  return { code: p.exitCode, stdout: p.stdout.toString() };
}

/** One urgent message through the product's sinks: the ledger path, or straight to the sinks when an open urgent
 * incident would hold it back (a leaked live key must not wait for another incident's window). */
async function sendUrgent(s: Settings, u: { id: string; title: string; kind: string; what: string }): Promise<boolean> {
  const ledger = Ledger.open(s.stateDir);
  if (await reportUrgent(ledger, s, u)) return true;
  const text = `[${s.product}] urgent · ${u.title}: ${u.what}`.slice(0, s.report.maxChars);
  return deliver(s, {
    id: u.id,
    product: s.product,
    job: "urgent",
    key: `${s.product}|urgent|security`,
    severity: "failed",
    text,
    created_at: Date.now(),
    sent_at: null,
    repeats: 0,
  });
}

function liveHashes(env: Record<string, string | undefined>): Set<string> {
  const file = hostSetting("KIT_SECURITY_SECRET_HASHES", env);
  if (!file || !existsSync(file)) return new Set();
  return new Set(
    readFileSync(file, "utf8")
      .split("\n")
      .map((l) => l.trim().split(/\s+/)[0] ?? "")
      .filter((h) => /^[0-9a-f]{64}$/.test(h)),
  );
}

/** Files under `dirs` changed after `since`, oldest first, up to `budget` bytes. */
function changedLogs(dirs: string[], since: number, budget: number): { files: string[]; newest: number } {
  const all: { path: string; mtime: number; size: number }[] = [];
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth < 6) walk(p, depth + 1);
      } else if (st.isFile() && st.mtimeMs > since) all.push({ path: p, mtime: st.mtimeMs, size: st.size });
    }
  };
  for (const d of dirs) walk(d, 0);
  all.sort((a, b) => a.mtime - b.mtime);
  const files: string[] = [];
  let used = 0;
  let newest = since;
  for (const f of all) {
    if (used + f.size > budget && files.length) break;
    files.push(f.path);
    used += f.size;
    newest = f.mtime;
  }
  return { files, newest };
}

export async function securityPrecheck(
  s: Settings,
  env: Record<string, string | undefined>,
  deps: PrecheckDeps = {},
): Promise<PrecheckResult> {
  const now = deps.now ?? Date.now();
  const st = readState(s.stateDir, s.product);
  const found: Finding[] = [];
  const notes: string[] = [];
  let urgentSent = 0;
  const hashes = liveHashes(env);
  const leaks = findTool("gitleaks", env);
  const scanner = findTool("osv-scanner", env);
  for (const [name, bin] of [
    ["gitleaks", leaks],
    ["osv-scanner", scanner],
  ] as const)
    if (!bin)
      found.push({
        kind: "tool",
        fp: `tool|${name}`,
        text: `${name} is not installed: run \`bun kit/core/gates/src/security/tools.ts install\``,
      });

  // 1. secrets in git: commits since the last run; the first run reads the tracked tree (bounded time)
  const head = git(s.repoDir, ["rev-parse", "HEAD"])?.trim() ?? null;
  if (leaks && head) {
    const incremental = st.lastSha && git(s.repoDir, ["merge-base", "--is-ancestor", st.lastSha, head]) !== null;
    let r: ReturnType<typeof gitleaks>;
    if (incremental) {
      r =
        st.lastSha === head
          ? { findings: [], error: null }
          : gitleaks(leaks, s.repoDir, ["git", ".", `--log-opts=${st.lastSha}..${head}`], {
              hash: true,
              run: deps.run,
              timeoutMs: 40_000,
            });
    } else {
      const tree = mkdtempSync(join(tmpdir(), "kit-sec-tree-"));
      try {
        const x = Bun.spawnSync(["sh", "-c", `git archive HEAD | tar -x -C '${tree}'`], {
          cwd: s.repoDir,
          stderr: "pipe",
        });
        r =
          x.exitCode === 0
            ? gitleaks(leaks, tree, ["dir", "."], { hash: true, run: deps.run, timeoutMs: 40_000 })
            : { findings: [], error: `git archive failed: ${x.stderr.toString().trim().slice(0, 120)}` };
      } finally {
        rmSync(tree, { recursive: true, force: true });
      }
    }
    const previous = st.lastSha;
    if (r.error) notes.push(`secrets: ${r.error}`);
    else st.lastSha = head;
    const liveNow: Finding[] = [];
    for (const f of r.findings) {
      const live = !!f.hash && hashes.has(f.hash);
      found.push({
        kind: "secret",
        fp: `secret|${f.fingerprint}`,
        live,
        text: `${live ? "LIVE secret" : "secret"} (${f.rule}) in ${f.file}:${f.line}${f.commit ? ` commit ${f.commit.slice(0, 8)}` : ""}`,
      });
      if (live && !st.seen[`secret|${f.fingerprint}`]) liveNow.push(found[found.length - 1] as Finding);
    }
    // a confirmed live secret in git: urgent at once, before anything slow; if it cannot be queued, the commits are
    // scanned again next run (the cursor stays) so the alert is never lost
    if (liveNow.length) {
      const send = deps.urgent ?? sendUrgent;
      const sent = await send(s, {
        id: `security-${now}`,
        title: "live secret in git",
        kind: "security",
        what: `${liveNow.map((f) => f.text).join("; ")}: rotate it (the job never rotates or rewrites history)`,
      }).catch(() => false);
      if (sent === false) {
        notes.push("urgent message not delivered: retried next run");
        st.lastSha = previous;
        for (const f of liveNow) f.fp = `${f.fp}|unsent`;
      } else urgentSent = liveNow.length;
    }
  }

  // 2. host-wide parts (session logs, host check): once per host
  const owner = hostSetting("KIT_SECURITY_HOST_OWNER", env);
  const hostPart = !owner || owner === s.product;
  const logDirs = (hostSetting("KIT_SECURITY_LOG_DIRS", env) ?? "").split(/[\s:,]+/).filter(Boolean);
  if (hostPart && leaks && logDirs.length) {
    // the first run starts a day back instead of reading every log ever written
    const since = st.logsSince ?? now - 86400_000;
    const { files, newest } = changedLogs(logDirs, since, LOG_BYTES_PER_RUN);
    if (files.length) {
      const farm = mkdtempSync(join(tmpdir(), "kit-sec-logs-"));
      const names = new Map<string, string>();
      try {
        files.forEach((f, i) => {
          const link = `${i}.log`;
          names.set(link, f);
          symlinkSync(f, join(farm, link));
        });
        const r = gitleaks(leaks, farm, ["dir", ".", "--follow-symlinks"], { run: deps.run, timeoutMs: 25_000 });
        if (r.error) notes.push(`session logs: ${r.error}`);
        else st.logsSince = newest;
        // session logs are JSON full of ids and keys of keys ("context_key": "..."): only provider-specific rules
        // count there; the generic rule found 100+ ids and no secret in the first production scan
        for (const f of r.findings.filter((x) => x.rule !== "generic-api-key")) {
          const file = names.get(f.file.replace(/^\.\//, "")) ?? f.file;
          found.push({
            kind: "log-secret",
            fp: `log|${f.rule}|${file}|${f.line}`,
            text: `secret (${f.rule}) printed in session log ${file}:${f.line}`,
          });
        }
      } finally {
        rmSync(farm, { recursive: true, force: true });
      }
    }
  }
  const hostCmd = hostSetting("KIT_HOST_SECURITY_CHECK", env);
  if (hostPart && hostCmd) {
    const r = (deps.hostCheck ?? realHostCheck)(`${hostCmd} --check --json`);
    try {
      const d = JSON.parse(r.stdout) as { installed?: boolean; items?: { id: string; ok: boolean; text: string }[] };
      if (d.installed === false)
        found.push({ kind: "host", fp: "host|not-installed", text: "host: the host-security module is not installed" });
      for (const i of d.items ?? [])
        if (!i.ok) found.push({ kind: "host", fp: `host|${i.id}|${i.text}`, text: `host: ${i.text}` });
    } catch {
      notes.push(`host check gave no JSON (exit ${r.code})`);
    }
  }

  // 3. dependencies: every lockfile of the product
  if (scanner) {
    const r = osv(
      scanner,
      { dir: s.repoDir },
      { config: join(s.repoDir, "osv-scanner.toml"), run: deps.run, timeoutMs: 25_000 },
    );
    if (r.error) notes.push(`dependencies: ${r.error}`);
    for (const v of r.vulns) {
      const source = relative(s.repoDir, v.source) || v.source;
      const patch =
        v.fixed && patchLevel(v.version, v.fixed) ? { name: v.name, from: v.version, to: v.fixed, source } : undefined;
      found.push({
        kind: "vuln",
        fp: `vuln|${source}|${v.id}|${v.name}|${v.version}`,
        text: `${vulnLine(v)} (${source})`,
        ...(patch ? { patch } : {}),
      });
    }
  }

  // a scan that could not run is a finding too (the digest shows it), never a silent skip
  for (const n of notes)
    found.push({ kind: "tool", fp: `tool|${n.split(":")[0]}`, text: `scan incomplete: ${n.slice(0, 160)}` });

  // bookkeeping: first-seen times (a finding that went away and came back is news again)
  const seen: Record<string, number> = {};
  for (const f of found) seen[f.fp] = st.seen[f.fp] ?? now;
  st.seen = seen;
  const fresh = found.filter((f) => seen[f.fp] === now);

  // agent only for patch-level fixes, at most FIX_ATTEMPTS sessions per fix in 7 days
  const week = now - 7 * 86400_000;
  const fixes = found.filter((f) => f.patch && (st.attempts[f.fp] ?? []).filter((t) => t > week).length < FIX_ATTEMPTS);
  const attempts: Record<string, number[]> = {};
  for (const f of found.filter((x) => x.patch)) attempts[f.fp] = (st.attempts[f.fp] ?? []).filter((t) => t > week);
  for (const f of fixes) attempts[f.fp] = [...(attempts[f.fp] ?? []), now];
  st.attempts = attempts;
  // a capped fix stays in the report without its `patch` mark, so the agent never works on it
  const eligible = new Set(fixes.map((f) => f.fp));
  for (const f of found) if (f.patch && !eligible.has(f.fp)) delete f.patch;

  mkdirSync(join(s.stateDir, "security"), { recursive: true });
  writeReport(s.stateDir, s.product, {
    at: now,
    findings: found.map((f) => ({ ...f, firstSeen: seen[f.fp] ?? now })),
    notes,
  });
  writeState(s.stateDir, s.product, st);
  const summary = `security precheck: ${found.length} finding(s), ${fresh.length} new, ${fixes.length} patch fix(es)${
    urgentSent ? `, ${urgentSent} LIVE secret(s) (urgent sent)` : ""
  }${notes.length ? `; ${notes.join("; ").slice(0, 200)}` : ""}`;
  return { code: fixes.length ? 0 : 1, line: summary };
}

if (import.meta.main) {
  const r = await loadSettings(process.cwd())
    .then((s) => securityPrecheck(s, process.env))
    .catch((e: unknown): PrecheckResult => ({ code: 2, line: `security precheck: ${String(e)}` }));
  (r.code === 2 ? console.error : console.log)(r.line);
  process.exit(r.code);
}
