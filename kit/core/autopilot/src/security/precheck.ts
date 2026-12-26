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
 * values, written by the host-security module; values are never read here) is a confirmed live leak. With the host
 * setting `KIT_SECURITY_ROTATE` (a command that reads the hashes on stdin, e.g. the host-security module's `rotate
 * leaks`) a secret the host issues itself is rotated at once and becomes one auto-fixed digest line; every other one
 * is one urgent message through the product's report sinks, with the step the command names. Git history is never
 * rewritten.
 *
 * Images: the host-security module's daily image scan (`KIT_SECURITY_VULNS_REPORT`, default its `vulns.json`) names
 * the images this product runs (compose project `<product>` / `<product>-*` or the host's `vulns.owners`); an image
 * with fixable High/Critical packages is one finding the agent fixes through the product's release (`images.ts`); an
 * image older than KIT_SECURITY_IMAGE_MAX_AGE_DAYS (default 7, 0 = off) with none is a weekly `image rebuild` finding.
 *
 * Also applied by the job: same-major minor bumps for High/Critical advisories (held 72 h after the fixed version
 * was first offered, one package per run in every lockfile and version it sits in, 2 sessions per target in total,
 * never code changes); a major is one digest line on its first day and then a `kit-sla`
 * item an agent run works (it never opens a session here, in a lockfile or in an image). Host items the host-security module already put back (`fixed`, e.g. drift heal) become one "auto-fixed"
 * digest line; urgent host items carry their own step.
 *
 * Exit 0 = a patch-level or image fix waits (agent session), 1 = nothing for an agent (findings go to the digest), 2 = cannot
 * tell (the runner treats it as a machine failure).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { cmpVersion, gitleaks, HIGH, osv, patchLevel, type Run, vulnLine } from "../../../gates/src/security/scan.ts";
import { findTool } from "../../../gates/src/security/tools.ts";
import { loadSettings } from "../config.ts";
import { hostSetting } from "../keywords.ts";
import { Ledger } from "../ledger.ts";
import { deliver, reportUrgent } from "../report.ts";
import type { Settings } from "../types.ts";
import { IMAGE_MAX_AGE_DAYS, imageFindings, readVulnsReport, VULNS_REPORT } from "./images.ts";
import { type Finding, readState, writeReport, writeState } from "./state.ts";

export type PrecheckResult = { code: 0 | 1 | 2; line: string };

/** The agent gets at most this many sessions per patch fix in 7 days; then the fix stays a digest line. */
export const FIX_ATTEMPTS = 2;
/** A same-major (minor) upgrade waits this long after it was first seen: a fresh "fixed" release is a supply-chain
 * risk, and it goes to deploy without a person. */
export const MINOR_HOLD_MS = 72 * 3600_000;
/** Sessions per minor upgrade (package + fixed version) in total, not per week: one that cannot land stays a digest
 * line until a newer fixed version appears. */
export const MINOR_ATTEMPTS = 2;

/** Same major, higher minor; `0.x` minors are majors (semver: anything may break). */
export function minorLevel(from: string, to: string): boolean {
  // plain numeric x.y.z only: a pre-release, build tag or odd scheme stays a person's call
  const p = (v: string) => /^v?([1-9]\d*)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number) ?? null;
  const a = p(from);
  const b = p(to);
  return !!a && !!b && a[0] === b[0] && (b[1] as number) > (a[1] as number);
}

/** Session logs scanned per run (oldest changed first); the rest waits for the next run. */
export const LOG_BYTES_PER_RUN = 50 * 1024 * 1024;

export interface PrecheckDeps {
  run?: Run;
  now?: number;
  /** Shell for the host check (tests). */
  hostCheck?: (cmd: string) => { code: number | null; stdout: string };
  urgent?: (s: Settings, u: { id: string; title: string; kind: string; what: string }) => Promise<boolean | unknown>;
  /** The host's rotation command (tests). */
  rotate?: (cmd: string, hashes: string[]) => Map<string, RotateAnswer>;
}

/** One answer of `KIT_SECURITY_ROTATE` (e.g. the host-security module's `rotate leaks`) per leaked hash. */
export type RotateAnswer = { rotated: boolean; text: string };

/** Runs the rotation command with the hashes on stdin (never values); JSON lines `{hash, rotated, text}` back. A
 * command that fails or says nothing leaves the hash to the urgent message (fail safe: a person hears of it). */
function realRotate(cmd: string, hashes: string[]): Map<string, RotateAnswer> {
  const out = new Map<string, RotateAnswer>();
  const p = Bun.spawnSync(["sh", "-c", cmd], {
    stdin: Buffer.from(`${hashes.join("\n")}\n`),
    stdout: "pipe",
    stderr: "ignore",
    timeout: 15 * 60_000,
  });
  for (const line of p.stdout.toString().split("\n"))
    try {
      const j = JSON.parse(line) as { hash?: string; rotated?: boolean; text?: string };
      if (j.hash && typeof j.text === "string")
        out.set(j.hash, { rotated: j.rotated === true, text: j.text.slice(0, 300) });
    } catch {}
  return out;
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
  let urgentHost = 0;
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
    const liveHash = new Map<Finding, string>();
    for (const f of r.findings) {
      const live = !!f.hash && hashes.has(f.hash);
      found.push({
        kind: "secret",
        fp: `secret|${f.fingerprint}`,
        live,
        text: `${live ? "LIVE secret" : "secret"} (${f.rule}) in ${f.file}:${f.line}${f.commit ? ` commit ${f.commit.slice(0, 8)}` : ""}`,
      });
      if (live && !st.seen[`secret|${f.fingerprint}`]) {
        liveNow.push(found[found.length - 1] as Finding);
        liveHash.set(found[found.length - 1] as Finding, f.hash as string);
      }
    }
    // a secret the host's rotation command owns is rotated now (new value verified, old refused) and becomes one
    // auto-fixed digest line; for the rest the command names the issuer's step for the urgent message
    const steps = new Map<Finding, string>();
    const rotateCmd = hostSetting("KIT_SECURITY_ROTATE", env);
    if (liveNow.length && rotateCmd) {
      const answers = (deps.rotate ?? realRotate)(rotateCmd, [...new Set(liveHash.values())]);
      for (const f of [...liveNow]) {
        const a = answers.get(liveHash.get(f) ?? "");
        if (!a) continue;
        if (a.rotated) {
          // a dead value is no finding of its own: one auto-fixed line names where it was and the evidence
          liveNow.splice(liveNow.indexOf(f), 1);
          found.splice(found.indexOf(f), 1);
          found.push({
            kind: "fixed",
            fp: `fixed|rotate|${f.fp}`,
            text: `${f.text.replace(/^LIVE secret /, "secret ")}: ${a.text}`,
          });
        } else steps.set(f, a.text);
      }
    }
    // a confirmed live secret in git: urgent at once, before anything slow; if it cannot be queued, the commits are
    // scanned again next run (the cursor stays) so the alert is never lost
    if (liveNow.length) {
      const send = deps.urgent ?? sendUrgent;
      const sent = await send(s, {
        id: `security-${now}`,
        title: "live secret in git",
        kind: "security",
        what: liveNow.map((f) => (steps.has(f) ? `${f.text}: ${steps.get(f)}` : `${f.text}: rotate it`)).join("; "),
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
      const d = JSON.parse(r.stdout) as {
        installed?: boolean;
        items?: { id: string; ok: boolean; text: string; urgent?: boolean; fixed?: boolean }[];
      };
      if (d.installed === false)
        found.push({ kind: "host", fp: "host|not-installed", text: "host: the host-security module is not installed" });
      const liveHost: Finding[] = [];
      for (const i of d.items ?? []) {
        // the host module put something back on its own: one digest line (id carries the time: news once)
        if (i.ok && i.fixed === true) found.push({ kind: "fixed", fp: `fixed|${i.id}`, text: `host ${i.text}` });
        if (!i.ok) {
          const f: Finding = { kind: "host", fp: `host|${i.id}|${i.text}`, text: `host: ${i.text}` };
          found.push(f);
          // a confirmed live leak the host module found (e.g. a served .env whose values match live secret hashes):
          // urgent once, like a live secret in git; not delivered = asked again next run
          if (i.urgent === true && !st.seen[f.fp]) liveHost.push(f);
        }
      }
      // each urgent item names its own step (rotate, close a port, check renewal); what does not fit in one message
      // stays unsent and goes in the next run's message (never marked seen unsent)
      const batch: Finding[] = [];
      let len = 0;
      for (const f of liveHost)
        if (!batch.length || len + f.text.length + 2 <= 400) {
          batch.push(f);
          len += f.text.length + 2;
        }
      for (const f of liveHost) if (!batch.includes(f)) f.fp = `${f.fp}|unsent`;
      if (batch.length) {
        const send = deps.urgent ?? sendUrgent;
        const sent = await send(s, {
          id: `security-host-${now}`,
          title: "host security",
          kind: "security",
          what: batch
            .map((f) => f.text)
            .join("; ")
            .slice(0, 400),
        }).catch(() => false);
        if (sent === false) {
          notes.push("urgent message not delivered: retried next run");
          for (const f of batch) f.fp = `${f.fp}|unsent`;
        } else urgentHost += batch.length;
      }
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
      // patch level: always; same-major minor: only High/Critical (the job's one wider bump, no code change)
      const minor = !!v.fixed && (v.score ?? 0) >= HIGH && minorLevel(v.version, v.fixed);
      const patch =
        v.fixed && (patchLevel(v.version, v.fixed) || minor)
          ? { name: v.name, from: v.version, to: v.fixed, source, ...(minor ? { minor: true as const } : {}) }
          : undefined;
      found.push({
        kind: "vuln",
        fp: `vuln|${source}|${v.id}|${v.name}|${v.version}`,
        text: `${vulnLine(v)} (${source})`,
        ...(patch ? { patch } : {}),
      });
    }
  }

  // 4. images this product runs (the host scan's report; nothing scanned here)
  {
    const file = hostSetting("KIT_SECURITY_VULNS_REPORT", env) ?? VULNS_REPORT;
    const age = Number(hostSetting("KIT_SECURITY_IMAGE_MAX_AGE_DAYS", env) ?? IMAGE_MAX_AGE_DAYS);
    const r = imageFindings(
      readVulnsReport(file),
      s.product,
      hostPart,
      now,
      Number.isFinite(age) ? age : IMAGE_MAX_AGE_DAYS,
    );
    if (r.note) notes.push(`images: ${r.note}`);
    found.push(...r.findings);
  }

  // a scan that could not run is a finding too (the digest shows it), never a silent skip
  for (const n of notes)
    found.push({ kind: "tool", fp: `tool|${n.split(":")[0]}`, text: `scan incomplete: ${n.slice(0, 160)}` });

  // bookkeeping: first-seen times (a finding that went away and came back is news again)
  const seen: Record<string, number> = {};
  for (const f of found) seen[f.fp] = st.seen[f.fp] ?? now;
  st.seen = seen;
  const fresh = found.filter((f) => seen[f.fp] === now);

  // agent only for patch-level and image fixes, at most FIX_ATTEMPTS sessions per fix in 7 days
  const week = now - 7 * 86400_000;
  // minor upgrades: capped per fixed version in total, held MINOR_HOLD_MS after first seen, one package per run
  // (highest score first: a failure is attributable)
  // one unit per package + lockfile: every advisory of it fixed by its highest fixed version (cross-spawn with three
  // advisories is one session, not three); the hold counts from the newest of them
  const minorScore = (f: Finding) => Number(/\bcvss (\d+(?:\.\d+)?)/.exec(f.text)?.[1] ?? 0);
  const groups = new Map<string, Finding[]>();
  for (const f of found)
    if (f.patch?.minor) {
      const g = `${f.patch.source}|${f.patch.name}|${f.patch.from}`;
      groups.set(g, [...(groups.get(g) ?? []), f]);
    }
  const groupTo = new Map<string, string>();
  for (const [g, fs] of groups)
    groupTo.set(
      g,
      fs
        .map((f) => f.patch?.to ?? "")
        .sort(cmpVersion)
        .pop() ?? "",
    );
  const groupOf = (f: Finding) => `${f.patch?.source}|${f.patch?.name}|${f.patch?.from}`;
  const minorKey = (f: Finding) => `minor|${groupOf(f)}|${groupTo.get(groupOf(f))}`;
  // the hold counts from when THIS fixed version was first offered (an old advisory that just got a fix, or a newer
  // fixed version, starts the clock again)
  const fixSeen: Record<string, number> = {};
  for (const g of groups.keys()) {
    const k = `${g}|${groupTo.get(g)}`;
    fixSeen[k] = st.fixSeen?.[k] ?? now;
  }
  st.fixSeen = fixSeen;
  const due = [...groups.entries()]
    .filter(
      ([g, fs]) =>
        now - (fixSeen[`${g}|${groupTo.get(g)}`] ?? now) >= MINOR_HOLD_MS &&
        (st.attempts[minorKey(fs[0] as Finding)] ?? []).length < MINOR_ATTEMPTS,
    )
    .sort(([, a], [, b]) => Math.max(...b.map(minorScore)) - Math.max(...a.map(minorScore)));
  // the same package in other lockfiles or at other versions rides along (two exact pins of one library and a second
  // lockfile were three days of runs before); each target keeps its own hold and session count
  // (same kind of lockfile only: an npm and a python package may share a name)
  const pkg = (fs: Finding[] | undefined) => `${fs?.[0]?.patch?.name}|${basename(fs?.[0]?.patch?.source ?? "")}`;
  const picked = due.map(([, fs]) => fs).filter((fs) => pkg(fs) === pkg(due[0]?.[1]));
  const minors = picked.flat();
  for (const f of minors) if (f.patch) f.patch.to = groupTo.get(groupOf(f)) ?? f.patch.to;
  const fixes = [
    ...found.filter(
      (f) =>
        ((f.image && !f.image.held) || (f.patch && !f.patch.minor)) &&
        (st.attempts[f.fp] ?? []).filter((t) => t > week).length < FIX_ATTEMPTS,
    ),
    ...minors,
  ];
  const attempts: Record<string, number[]> = {};
  for (const f of found.filter((x) => x.image || (x.patch && !x.patch.minor)))
    attempts[f.fp] = (st.attempts[f.fp] ?? []).filter((t) => t > week);
  // minor counters outlive a scan that missed the package (90 days), so a flaky scan never resets the cap
  for (const [k, ts] of Object.entries(st.attempts))
    if (k.startsWith("minor|") && ts.some((t) => t > now - 90 * 86400_000)) attempts[k] = ts;
  for (const f of fixes.filter((x) => !x.patch?.minor)) attempts[f.fp] = [...(attempts[f.fp] ?? []), now];
  for (const [f] of picked) if (f) attempts[minorKey(f)] = [...(attempts[minorKey(f)] ?? []), now];
  st.attempts = attempts;
  // a capped fix stays in the report without its fix mark, so the agent never works on it
  const eligible = new Set(fixes.map((f) => f.fp));
  for (const f of found)
    if (!eligible.has(f.fp)) {
      if (f.patch) delete f.patch;
      if (f.image && !f.image.held) f.image.capped = true;
    }

  mkdirSync(join(s.stateDir, "security"), { recursive: true });
  writeReport(s.stateDir, s.product, {
    at: now,
    findings: found.map((f) => ({ ...f, firstSeen: seen[f.fp] ?? now })),
    notes,
  });
  writeState(s.stateDir, s.product, st);
  const imageFixes = fixes.filter((f) => f.image && !f.image.rebuild).length;
  const rebuilds = fixes.filter((f) => f.image?.rebuild).length;
  const summary = `security precheck: ${found.length} finding(s), ${fresh.length} new, ${fixes.length - imageFixes - rebuilds} patch fix(es)${
    imageFixes ? `, ${imageFixes} image fix(es)` : ""
  }${rebuilds ? `, ${rebuilds} image rebuild(s)` : ""}${urgentSent ? `, ${urgentSent} LIVE secret(s) (urgent sent)` : ""}${
    urgentHost ? `, ${urgentHost} urgent host item(s) sent` : ""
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
