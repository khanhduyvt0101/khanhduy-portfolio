import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gateSecurity } from "../gates/src/security/gate-check.ts";
import { cmpVersion, parseOsv, patchLevel } from "../gates/src/security/scan.ts";
import { toolFile } from "../gates/src/security/tools.ts";
import { securityPrecheck } from "./src/security/precheck.ts";
import { digestLines, readReport } from "./src/security/state.ts";
import type { Settings } from "./src/types.ts";

// Why these tests (testing.md rule 2): the gate must fail on a new leaked secret / fixable critical dependency and
// never on an old finding or a missing scanner (fleet merges stop otherwise); the daily job must open an agent only
// for a patch-level fix and send the urgent message only for a confirmed live secret.

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "kit-sec-test-"));
  dirs.push(d);
  return d;
};

/** A bin dir holding the pinned tool names (empty files: the fake runner answers for them). */
function binDir(tools = ["gitleaks", "osv-scanner"] as const) {
  const d = scratch();
  for (const t of tools) writeFileSync(join(d, toolFile(t)), "");
  return d;
}

const leak = (file: string, commit = "abcdef1234567890", secret = "s3cr3t-value-xyz") => ({
  RuleID: "aws-access-token",
  File: file,
  StartLine: 3,
  Commit: commit,
  Fingerprint: `${commit}:${file}:aws-access-token:3`,
  Secret: secret,
});

const osvJson = (source: string, pkgs: { name: string; version: string; id: string; score: string; fixed: string }[]) =>
  JSON.stringify({
    results: [
      {
        source: { path: source },
        packages: pkgs.map((p) => ({
          package: { name: p.name, version: p.version, ecosystem: "npm" },
          vulnerabilities: [
            { id: p.id, affected: [{ ranges: [{ events: [{ introduced: "0" }, { fixed: p.fixed }] }] }] },
          ],
          groups: [{ ids: [p.id], aliases: [], max_severity: p.score }],
        })),
      },
    ],
  });

/** Fake scanner runner: gitleaks writes `leaks` to its -r file; osv answers per lockfile path via `osvFor`. */
function fakeRun(o: { leaks?: unknown[]; osvFor?: (lockfiles: string[]) => string; calls?: string[][] }) {
  return (bin: string, args: string[]) => {
    o.calls?.push([bin, ...args]);
    if (bin.includes("gitleaks")) {
      expect(args[args.indexOf("-r") + 1]).toBe("-"); // the report never touches a file
      return { code: 0, stdout: JSON.stringify(o.leaks ?? []), stderr: "" };
    }
    const files = args.flatMap((a, i) => (args[i - 1] === "-L" || args[i - 1] === "-r" ? [a] : []));
    const out = o.osvFor?.(files) ?? "{}";
    return { code: out.includes('"packages"') ? 1 : 0, stdout: out, stderr: "" };
  };
}

/** Fake git for the gate: base/head shas, changed files, file bodies per rev. */
function fakeGit(changed: string[], bodies: Record<string, string> = {}) {
  return (_root: string, args: string[]): string | null => {
    const [cmd] = args;
    if (cmd === "symbolic-ref") return "origin/main\n";
    if (cmd === "merge-base") return "b".repeat(40);
    if (cmd === "rev-parse" && args[1] === "HEAD") return "h".repeat(40);
    if (cmd === "rev-parse" && args[1] === "--git-common-dir") return null;
    if (cmd === "rev-list") return "2\n";
    if (cmd === "diff") return changed.join("\n");
    if (cmd === "show") return bodies[args[1] as string] ?? null;
    return null;
  };
}

describe("versions", () => {
  test("patch level is the same major.minor and higher", () => {
    expect(cmpVersion("1.2.10", "1.2.9")).toBe(1);
    expect(cmpVersion("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(patchLevel("4.17.15", "4.17.21")).toBe(true);
    expect(patchLevel("7.0.6", "7.1.0")).toBe(false);
    expect(patchLevel("1.2.3", "1.2.3")).toBe(false);
  });
  test("osv groups become one row with the lowest fix above the version", () => {
    const v = parseOsv(
      osvJson("/x/bun.lock", [{ name: "ws", version: "8.21.0", id: "GHSA-1", score: "7.5", fixed: "8.23.0" }]),
    );
    expect(v).toEqual([
      {
        id: "GHSA-1",
        aliases: [],
        ecosystem: "npm",
        name: "ws",
        version: "8.21.0",
        source: "/x/bun.lock",
        score: 7.5,
        fixed: "8.23.0",
      },
    ]);
  });
});

test("a fix listed for a sibling package in the same advisory is not this package's fix", () => {
  const json = JSON.stringify({
    results: [
      {
        source: { path: "/x/bun.lock" },
        packages: [
          {
            package: { name: "a", version: "1.2.3", ecosystem: "npm" },
            vulnerabilities: [
              {
                id: "GHSA-s",
                affected: [
                  { package: { name: "a-sibling" }, ranges: [{ events: [{ introduced: "0" }, { fixed: "1.2.4" }] }] },
                  { package: { name: "a" }, ranges: [{ events: [{ introduced: "0" }, { fixed: "1.3.0" }] }] },
                ],
              },
            ],
            groups: [{ ids: ["GHSA-s"], aliases: [], max_severity: "9" }],
          },
        ],
      },
    ],
  });
  expect(parseOsv(json)[0]?.fixed).toBe("1.3.0");
});

describe("gate security check", () => {
  test("a secret in a new commit fails the gate; the line names file and rule, never the value", () => {
    const r = gateSecurity("/repo", undefined, {
      env: { KIT_SECURITY_BIN: binDir() },
      git: fakeGit(["src/a.ts"]),
      run: fakeRun({ leaks: [leak("src/a.ts")] }),
    });
    expect(r.failure).toContain("secret");
    expect(r.lines.join("\n")).toContain("aws-access-token) in src/a.ts:3");
    expect(r.lines.join("\n")).not.toContain("s3cr3t");
  });

  test("no lockfile change: dependencies are not scanned", () => {
    const calls: string[][] = [];
    const r = gateSecurity("/repo", undefined, {
      env: { KIT_SECURITY_BIN: binDir() },
      git: fakeGit(["src/a.ts"]),
      run: fakeRun({ calls }),
    });
    expect(r.failure).toBeNull();
    expect(calls.some((c) => (c[0] as string).includes("osv"))).toBe(false);
  });

  test("lockfile: only a NEW high vulnerability with a same major.minor fix fails; old and minor-fix ones do not", () => {
    const run = (head: { name: string; version: string }[], base: string) =>
      gateSecurity("/repo", undefined, {
        env: { KIT_SECURITY_BIN: binDir() },
        git: fakeGit(["bun.lock"], { [`${"h".repeat(40)}:bun.lock`]: "head", [`${"b".repeat(40)}:bun.lock`]: base }),
        run: fakeRun({ osvFor: (files) => osvJson(files[0] as string, head as never) }),
      });
    const crit = { name: "minimist", version: "1.2.5", id: "GHSA-c", score: "9.8", fixed: "1.2.6" };
    const minorFix = { name: "ws", version: "8.21.0", id: "GHSA-w", score: "7.5", fixed: "8.23.0" };
    expect(run([crit], '"minimist@1.2.6"').failure).toContain("vulnerab");
    expect(run([crit], '"minimist@1.2.5", {}').failure).toBeNull(); // already on main: the daily job reports it, the gate does not
    const warned = run([minorFix], "");
    expect(warned.failure).toBeNull();
    expect(warned.lines.join("\n")).toContain("warning: new vulnerable dependency: ws@8.21.0");
  });

  test("a missing scanner is a warning, never a failure", () => {
    const r = gateSecurity("/repo", undefined, {
      env: { KIT_SECURITY_BIN: scratch(), HOME: scratch() },
      git: fakeGit(["bun.lock"]),
      run: fakeRun({}),
    });
    expect(r.failure).toBeNull();
    expect(r.lines.join("\n")).toContain("gitleaks is not installed");
  });
});

describe("the runner's scan of an untrusted change (strict)", () => {
  test("a scan that cannot finish holds; inline allow comments are ignored; the named head is scanned", () => {
    const missing = gateSecurity("/repo", undefined, {
      env: { KIT_SECURITY_BIN: scratch(), HOME: scratch(), KIT_GATE_SECURITY: "0" },
      git: fakeGit(["src/a.ts"]),
      run: fakeRun({}),
      strict: true,
    });
    expect(missing.failure).toContain("did not finish");
    const calls: string[][] = [];
    const seen: string[][] = [];
    const git = fakeGit(["src/a.ts"]);
    const clean = gateSecurity("/repo", undefined, {
      env: { KIT_SECURITY_BIN: binDir() },
      git: (root, args) => (
        seen.push(args), args[0] === "rev-parse" && args[1] === "c".repeat(40) ? args[1] : git(root, args)
      ),
      run: fakeRun({ calls }),
      strict: true,
      head: "c".repeat(40),
    });
    expect(clean.failure).toBeNull();
    expect(calls.some((c) => c.includes("--ignore-gitleaks-allow"))).toBe(true);
    expect(seen.some((a) => a[0] === "merge-base" && a[1] === "c".repeat(40))).toBe(true);
  });
});

describe("daily precheck", () => {
  function product() {
    const repo = scratch();
    const sh = (cmd: string) => Bun.spawnSync(["sh", "-c", cmd], { cwd: repo });
    sh(
      "git init -q && git config user.email a@b && git config user.name a && echo x > a.txt && git add . && git commit -qm init",
    );
    const stateDir = scratch();
    const s = { product: "acme", repoDir: repo, stateDir } as unknown as Settings;
    return { s, repo, stateDir };
  }

  test("agent only for a patch-level fix; findings reach the digest once; capped after 2 sessions a week", async () => {
    const { s, stateDir } = product();
    const env = { KIT_SECURITY_BIN: binDir(), KIT_HOST_ENV: "/dev/null" };
    const patch = { name: "terser", version: "5.51.2", id: "GHSA-t", score: "5.3", fixed: "5.51.3" };
    const minor = { name: "ws", version: "8.21.0", id: "GHSA-w", score: "7.5", fixed: "8.23.0" };
    const run = fakeRun({ osvFor: (f) => osvJson(join(s.repoDir, "bun.lock"), f.length ? [patch, minor] : []) });
    const t0 = 1_800_000_000_000;
    const first = await securityPrecheck(s, env, { run, now: t0 });
    expect(first.code).toBe(0);
    expect(readFileSync(join(stateDir, "security", "acme", "report.md"), "utf8")).toContain(
      "[vuln patch new] terser@5.51.2",
    );
    expect(digestLines(stateDir, "acme", t0 - 1)[0]).toContain("2 new finding(s)");
    expect((await securityPrecheck(s, env, { run, now: t0 + 86400_000 })).code).toBe(0);
    expect(digestLines(stateDir, "acme", t0)).toEqual([]); // nothing new since the first digest
    expect((await securityPrecheck(s, env, { run, now: t0 + 2 * 86400_000 })).code).toBe(1); // cap: 2 sessions
    const noPatch = fakeRun({ osvFor: () => osvJson(join(s.repoDir, "bun.lock"), [minor]) });
    const { s: s2 } = product();
    expect((await securityPrecheck(s2, env, { run: noPatch, now: t0 })).code).toBe(1);
  });

  test("a High fix in a later minor: held 72 h, one per run, 2 sessions per fixed version in total; 0.x and majors never", async () => {
    const { s, stateDir } = product();
    const env = { KIT_SECURITY_BIN: binDir(), KIT_HOST_ENV: "/dev/null" };
    const ws = { name: "ws", version: "8.21.0", id: "GHSA-w", score: "7.5", fixed: "8.23.0" };
    const undici = { name: "undici", version: "6.20.0", id: "GHSA-u", score: "9.1", fixed: "6.29.1" };
    const low = { name: "qs", version: "6.1.0", id: "GHSA-q", score: "5.0", fixed: "6.4.0" };
    const zero = { name: "zod-ish", version: "0.3.0", id: "GHSA-z", score: "9.8", fixed: "0.4.0" };
    const major = { name: "tar", version: "6.2.1", id: "GHSA-m", score: "9.8", fixed: "8.0.2" };
    const run = fakeRun({ osvFor: () => osvJson(join(s.repoDir, "bun.lock"), [ws, undici, low, zero, major]) });
    const t0 = 1_800_000_000_000;
    const h = 3600_000;
    expect((await securityPrecheck(s, env, { run, now: t0 })).code).toBe(1); // fresh "fixed" release: held
    const md = () => readFileSync(join(stateDir, "security", "acme", "report.md"), "utf8");
    expect(md()).not.toContain("patch minor");
    expect((await securityPrecheck(s, env, { run, now: t0 + 72 * h })).code).toBe(0);
    // only the highest score this run; low score, 0.x and the major are never marked
    expect(md().match(/patch minor/g)?.length).toBe(1);
    expect(md()).toContain("fixed in 6.29.1");
    expect(md()).toContain("[vuln patch minor] undici@6.20.0");
    for (const n of ["qs@", "zod-ish@", "tar@"]) expect(md()).not.toMatch(new RegExp(`patch[^\\]]*\\] ${n}`));
    expect((await securityPrecheck(s, env, { run, now: t0 + 73 * h })).code).toBe(0); // undici 2nd try
    expect((await securityPrecheck(s, env, { run, now: t0 + 74 * h })).code).toBe(0); // ws 1st
    expect((await securityPrecheck(s, env, { run, now: t0 + 75 * h })).code).toBe(0); // ws 2nd
    // both capped in total (not per week): a person's digest line from now on
    expect((await securityPrecheck(s, env, { run, now: t0 + 30 * 24 * h })).code).toBe(1);
  });

  test("several advisories of one package are one minor fix to the highest fixed version", async () => {
    const { s, stateDir } = product();
    const env = { KIT_SECURITY_BIN: binDir(), KIT_HOST_ENV: "/dev/null" };
    const a = { name: "cross-spawn", version: "7.0.6", id: "GHSA-a", score: "9.2", fixed: "7.1.0" };
    const b = { name: "cross-spawn", version: "7.0.6", id: "GHSA-b", score: "8.1", fixed: "7.1.1" };
    const run = fakeRun({ osvFor: () => osvJson(join(s.repoDir, "bun.lock"), [a, b]) });
    const t0 = 1_800_000_000_000;
    await securityPrecheck(s, env, { run, now: t0 });
    expect((await securityPrecheck(s, env, { run, now: t0 + 72 * 3600_000 })).code).toBe(0);
    const r = readReport(stateDir, "acme");
    expect(r?.findings.filter((f) => f.patch?.minor).map((f) => f.patch?.to)).toEqual(["7.1.1", "7.1.1"]);
    await securityPrecheck(s, env, { run, now: t0 + 73 * 3600_000 });
    expect((await securityPrecheck(s, env, { run, now: t0 + 74 * 3600_000 })).code).toBe(1); // 2 sessions, not 4
  });

  test("one package at two versions and in two lockfiles is one minor run; another package waits", async () => {
    const { s, stateDir } = product();
    const env = { KIT_SECURITY_BIN: binDir(), KIT_HOST_ENV: "/dev/null" };
    const at = (version: string) => ({ name: "ws", version, id: "GHSA-w", score: "7.5", fixed: "8.23.0" });
    const other = { name: "undici", version: "6.20.0", id: "GHSA-u", score: "7.1", fixed: "6.29.1" };
    const root = JSON.parse(osvJson(join(s.repoDir, "bun.lock"), [at("8.21.0"), at("8.22.0"), other]));
    const video = JSON.parse(osvJson(join(s.repoDir, "video/bun.lock"), [at("8.21.0")]));
    const python = JSON.parse(osvJson(join(s.repoDir, "tools/uv.lock"), [at("8.21.0")]));
    const both = JSON.stringify({ ...root, results: [...root.results, ...video.results, ...python.results] });
    const run = fakeRun({ osvFor: () => both });
    const t0 = 1_800_000_000_000;
    const h = 3600_000;
    const picked = () => readReport(stateDir, "acme")?.findings.flatMap((f) => (f.patch ? [f.patch] : [])) ?? [];
    await securityPrecheck(s, env, { run, now: t0 });
    expect(picked()).toEqual([]);
    for (const at of [72, 73]) {
      expect((await securityPrecheck(s, env, { run, now: t0 + at * h })).code).toBe(0);
      expect(picked().map((p) => `${p.source} ${p.name}@${p.from}`)).toEqual([
        "bun.lock ws@8.21.0",
        "bun.lock ws@8.22.0",
        "video/bun.lock ws@8.21.0",
      ]);
    }
    // every npm ws target used its 2 sessions: the python package of the same name is its own run, then the other one
    for (const [at, next] of [
      [74, "tools/uv.lock ws"],
      [76, "bun.lock undici"],
    ] as const) {
      expect((await securityPrecheck(s, env, { run, now: t0 + at * h })).code).toBe(0);
      if (at === 74) await securityPrecheck(s, env, { run, now: t0 + 75 * h });
      expect(picked().map((p) => `${p.source} ${p.name}`)).toEqual([next]);
    }
  });

  test("a host item the module already put back (fixed) is one auto-fixed digest line, once", async () => {
    const { s, stateDir } = product();
    const env = { KIT_SECURITY_BIN: binDir(), KIT_HOST_ENV: "/dev/null", KIT_HOST_SECURITY_CHECK: "host-check" };
    const items = [
      { id: "heal.sshd.5", ok: true, fixed: true, text: "auto-fixed: sshd drop-in changed -> confirmed copy restored" },
      { id: "ssh.pq", ok: true, text: "ssh pq" },
    ];
    const hostCheck = () => ({ code: 0, stdout: JSON.stringify({ installed: true, items }) });
    await securityPrecheck(s, env, { run: fakeRun({}), hostCheck, now: 10 });
    expect(digestLines(stateDir, "acme", 9)).toEqual([
      "security: auto-fixed 1: host auto-fixed: sshd drop-in changed -> confirmed copy restored",
    ]);
    await securityPrecheck(s, env, { run: fakeRun({}), hostCheck, now: 20 });
    expect(digestLines(stateDir, "acme", 10)).toEqual([]);
  });

  test("urgent only for a secret whose hash is a live secret of this host; the value is never stored", async () => {
    const { s, stateDir } = product();
    const live = "live-secret-value-123456";
    const hashes = join(scratch(), "hashes");
    writeFileSync(hashes, `${new Bun.CryptoHasher("sha256").update(live).digest("hex")} STRIPE_KEY\n`);
    const env = { KIT_SECURITY_BIN: binDir(), KIT_HOST_ENV: "/dev/null", KIT_SECURITY_SECRET_HASHES: hashes };
    const sent: string[] = [];
    const urgent = async (_s: Settings, u: { what: string }) => {
      sent.push(u.what);
    };
    const run = fakeRun({ leaks: [leak("old.ts", "", "not-live-value-0000"), leak("src/pay.ts", "", live)] });
    await securityPrecheck(s, env, { run, now: 1, urgent });
    const stored = readFileSync(join(stateDir, "security", "acme", "report.json"), "utf8");
    expect(stored).not.toContain(live);
    expect(readReport(stateDir, "acme")?.findings.filter((f) => f.live).length).toBe(1);
    await securityPrecheck(s, env, { run, now: 2, urgent });
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain("src/pay.ts");
    expect(sent[0]).not.toContain("old.ts");
  });

  test("a live secret the host's rotation command owns is rotated (digest line, no urgent); others get its step", async () => {
    const { s, stateDir } = product();
    const owned = "owned-secret-value-123456";
    const vendor = "vendor-secret-value-654321";
    const h = (v: string) => new Bun.CryptoHasher("sha256").update(v).digest("hex");
    const hashes = join(scratch(), "hashes");
    writeFileSync(hashes, `${h(owned)} CASHBOOK_SECRET\n${h(vendor)} STRIPE_KEY\n`);
    const env = {
      KIT_SECURITY_BIN: binDir(),
      KIT_HOST_ENV: "/dev/null",
      KIT_SECURITY_SECRET_HASHES: hashes,
      KIT_SECURITY_ROTATE: "rotate leaks",
    };
    const asked: string[][] = [];
    const rotate = (_cmd: string, hs: string[]) => {
      asked.push(hs);
      return new Map([
        [h(owned), { rotated: true, text: "auto-rotated acme-client: new accepted (200), old refused (401)" }],
        [h(vendor), { rotated: false, text: "STRIPE_KEY (not in the rotate registry): roll it in the dashboard" }],
      ]);
    };
    const sent: string[] = [];
    const urgent = async (_s: Settings, u: { what: string }) => {
      sent.push(u.what);
    };
    const run = fakeRun({ leaks: [leak("a.ts", "", owned), leak("b.ts", "", vendor)] });
    await securityPrecheck(s, env, { run, now: 1, urgent, rotate });
    expect(asked[0]?.sort()).toEqual([h(owned), h(vendor)].sort()); // hashes only, never values
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain("b.ts");
    expect(sent[0]).toContain("roll it in the dashboard");
    expect(sent[0]).not.toContain("a.ts");
    const lines = digestLines(stateDir, "acme", 0);
    expect(lines.join("\n")).toContain("auto-fixed 1: secret (aws-access-token) in a.ts:3: auto-rotated");
    expect(lines.join("\n")).not.toContain("LIVE secret (aws-access-token) in a.ts"); // the dead value is no new finding
    // the command fails: the leak stays urgent (a person hears of it)
    const p2 = product();
    const sent2: string[] = [];
    await securityPrecheck(p2.s, env, {
      run,
      now: 1,
      urgent: async (_s: Settings, u: { what: string }) => {
        sent2.push(u.what);
      },
      rotate: () => new Map(),
    });
    expect(sent2[0]).toContain("a.ts");
    expect(sent2[0]).toContain("rotate it");
  });

  test("session logs: only provider-specific rules count (ids in JSON are not secrets)", async () => {
    const { s, stateDir } = product();
    const logs = scratch();
    writeFileSync(join(logs, "s.json"), "{}\n");
    const env = { KIT_SECURITY_BIN: binDir(), KIT_HOST_ENV: "/dev/null", KIT_SECURITY_LOG_DIRS: logs };
    const generic = { ...leak("0.log"), RuleID: "generic-api-key" };
    await securityPrecheck(s, env, { run: fakeRun({ leaks: [generic, leak("0.log")] }), now: Date.now() });
    const logLines = (readReport(stateDir, "acme")?.findings ?? []).filter((f) => f.kind === "log-secret");
    expect(logLines.map((f) => f.text)).toEqual([
      `secret (aws-access-token) printed in session log ${join(logs, "s.json")}:3`,
    ]);
  });

  test("host findings only in the product that owns the host part", async () => {
    const { s } = product();
    const hostEnv = scratch();
    mkdirSync(hostEnv, { recursive: true });
    const env = {
      KIT_SECURITY_BIN: binDir(),
      KIT_HOST_ENV: "/dev/null",
      KIT_HOST_SECURITY_CHECK: "host-check",
      KIT_SECURITY_HOST_OWNER: "other",
    };
    let asked = 0;
    const hostCheck = () => {
      asked++;
      return { code: 1, stdout: JSON.stringify({ items: [{ id: "x", ok: false, text: "drift" }] }) };
    };
    await securityPrecheck(s, env, { run: fakeRun({}), hostCheck });
    expect(asked).toBe(0);
    await securityPrecheck(s, { ...env, KIT_SECURITY_HOST_OWNER: "acme" }, { run: fakeRun({}), hostCheck });
    expect(asked).toBe(1);
  });

  test("a host item marked urgent (live secret served publicly) is sent once; an unsent one is asked again", async () => {
    const { s } = product();
    const env = { KIT_SECURITY_BIN: binDir(), KIT_HOST_ENV: "/dev/null", KIT_HOST_SECURITY_CHECK: "host-check" };
    const items = [
      {
        id: "surface.exposed.acme.example/.env",
        ok: false,
        urgent: true,
        text: "surface: acme.example/.env holds LIVE secrets",
      },
      { id: "surface.hsts", ok: false, text: "surface: names without HSTS" },
    ];
    const hostCheck = () => ({ code: 1, stdout: JSON.stringify({ installed: true, items }) });
    const sent: string[] = [];
    let deliver = false;
    const urgent = async (_s: Settings, u: { what: string }) => {
      if (!deliver) return false;
      sent.push(u.what);
    };
    await securityPrecheck(s, env, { run: fakeRun({}), hostCheck, now: 1, urgent });
    expect(sent).toEqual([]);
    deliver = true;
    await securityPrecheck(s, env, { run: fakeRun({}), hostCheck, now: 2, urgent });
    await securityPrecheck(s, env, { run: fakeRun({}), hostCheck, now: 3, urgent });
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain(".env");
    expect(sent[0]).not.toContain("HSTS");
  });

  test("image fixes: only this product's images (project or mapped owner) open the agent; text is re-sanitised; capped", async () => {
    const { s, stateDir } = product();
    const t0 = 1_800_000_000_000;
    const hit = (where: string, name: string, fixed: string, severity = "High") => ({
      where,
      name,
      version: "1.0",
      type: "deb",
      id: "CVE-1",
      severity,
      fixed,
      kev: false,
    });
    const report = join(scratch(), "vulns.json");
    const write = (at: number) =>
      writeFileSync(
        report,
        JSON.stringify({
          at,
          hits: [
            hit("acme/api:1", "openssl", "1.1"),
            hit("acme/api:1", "openssl", "1.2", "Critical"),
            hit("acme/api:1", "zlib`$(curl evil)", "2.0"),
            hit("other/web:2", "curl", "8.23"),
            hit("@host", "sudo", "1.9"),
          ],
          images: [
            { ref: "acme/api:1", owners: ["acme-staging"], services: ["acme-staging/api"] },
            { ref: "other/web:2", owners: ["other"], services: ["other/web"] },
          ],
        }),
      );
    write(t0);
    const env = {
      KIT_SECURITY_BIN: binDir(),
      KIT_HOST_ENV: "/dev/null",
      KIT_SECURITY_VULNS_REPORT: report,
      KIT_SECURITY_HOST_OWNER: "other",
    };
    const first = await securityPrecheck(s, env, { run: fakeRun({}), now: t0 });
    expect(first.code).toBe(0);
    expect(first.line).toContain("1 image fix(es)");
    const md = readFileSync(join(stateDir, "security", "acme", "report.md"), "utf8");
    expect(md).toContain(
      "[image fix new] image acme/api:1 (acme-staging/api): 2 package(s) with a fix, worst Critical",
    );
    expect(md).toContain("deb openssl 1.0 -> 1.2 (Critical CVE-1)");
    expect(md).not.toContain("$(");
    expect(md).not.toContain("other/web");
    expect(md).not.toContain("sudo");
    expect(digestLines(stateDir, "acme", t0 - 1)[0]).toContain("image acme/api:1");
    expect((await securityPrecheck(s, env, { run: fakeRun({}), now: t0 + 1000 })).code).toBe(0);
    // third session in a week: the line stays, without the fix mark
    expect((await securityPrecheck(s, env, { run: fakeRun({}), now: t0 + 2000 })).code).toBe(1);
    expect(readFileSync(join(stateDir, "security", "acme", "report.md"), "utf8")).toContain("[image] image acme/api:1");
    // a stale report (the scan timer died) is never acted on
    write(t0 - 40 * 3600_000);
    const { s: s2 } = product();
    expect((await securityPrecheck(s2, env, { run: fakeRun({}), now: t0 })).code).toBe(1);
  });

  test("image fixes: the host owner takes images nobody owns, kept out of its digest (the host part lists them)", async () => {
    const { s, stateDir } = product();
    const report = join(scratch(), "vulns.json");
    const t0 = 1_800_000_000_000;
    writeFileSync(
      report,
      JSON.stringify({
        at: t0,
        hits: [
          { where: "moby/buildkit:1", name: "x", version: "1", type: "apk", id: "C", severity: "High", fixed: "2" },
        ],
        images: [{ ref: "moby/buildkit:1", owners: [], services: ["buildx_buildkit_0"] }],
      }),
    );
    const env = { KIT_SECURITY_BIN: binDir(), KIT_HOST_ENV: "/dev/null", KIT_SECURITY_VULNS_REPORT: report };
    expect(
      (await securityPrecheck(s, { ...env, KIT_SECURITY_HOST_OWNER: "other" }, { run: fakeRun({}), now: t0 })).code,
    ).toBe(1);
    expect(
      (await securityPrecheck(s, { ...env, KIT_SECURITY_HOST_OWNER: "acme" }, { run: fakeRun({}), now: t0 + 1 })).code,
    ).toBe(0);
    expect(digestLines(stateDir, "acme", 0).join("")).not.toContain("buildkit");
  });

  test("weekly rebuild: an old image of this product with no fix line opens the agent once per build", async () => {
    const { s, stateDir } = product();
    const report = join(scratch(), "vulns.json");
    const t0 = 1_800_000_000_000;
    const day = 86400_000;
    const write = (built: number) =>
      writeFileSync(
        report,
        JSON.stringify({
          at: t0,
          hits: [{ where: "acme/web:2", name: "x", version: "1", type: "apk", id: "C", severity: "High", fixed: "2" }],
          images: [
            { ref: "acme/api:1", owners: ["acme"], services: ["acme/api"], built: new Date(built).toISOString() },
            { ref: "acme/web:2", owners: ["acme"], services: ["acme/web"], built: new Date(built).toISOString() },
            { ref: "acme/db:3", owners: ["acme"], services: ["acme/db"], built: new Date(t0 - day).toISOString() },
            { ref: "moby/buildkit:1", owners: [], services: ["b"], built: new Date(built).toISOString() },
          ],
        }),
      );
    const env = {
      KIT_SECURITY_BIN: binDir(),
      KIT_HOST_ENV: "/dev/null",
      KIT_SECURITY_VULNS_REPORT: report,
      KIT_SECURITY_HOST_OWNER: "acme",
    };
    write(t0 - 9 * day);
    const r = await securityPrecheck(s, env, { run: fakeRun({}), now: t0 });
    expect(r.code).toBe(0);
    expect(r.line).toContain("1 image fix(es), 1 image rebuild(s)");
    const md = readFileSync(join(stateDir, "security", "acme", "report.md"), "utf8");
    // the old image without a fix: rebuild; the one with a fix: only its fix line; young and unowned images: nothing
    expect(md).toContain("[image rebuild new] image acme/api:1 (acme/api): built 9 days ago, weekly rebuild due");
    expect(md).not.toContain("acme/web:2 (acme/web): built");
    expect(md).not.toContain("acme/db:3");
    expect(md).not.toContain("buildkit:1 (b): built");
    // off by host setting
    const { s: s2 } = product();
    expect(
      (await securityPrecheck(s2, { ...env, KIT_SECURITY_IMAGE_MAX_AGE_DAYS: "0" }, { run: fakeRun({}), now: t0 }))
        .line,
    ).not.toContain("rebuild");
  });

  test("a major in an image opens no session under any tag and is news once; the rest of the image still does", async () => {
    const { s, stateDir } = product();
    const t0 = 1_800_000_000_000;
    const report = join(scratch(), "vulns.json");
    const npm = { name: "domlib", version: "3.2.2", type: "npm", id: "GHSA-1", severity: "High", fixed: "4.1.0" };
    const apk = { name: "zlib", version: "1.3", type: "apk", id: "CVE-2", severity: "High", fixed: "2.0" };
    const run = (ref: string, hits: (typeof npm)[], now: number) => {
      const images = [{ ref, owners: ["acme"], services: ["acme/api"], built: new Date(now - 3600_000).toISOString() }];
      writeFileSync(report, JSON.stringify({ at: now, hits: hits.map((h) => ({ ...h, where: ref })), images }));
      const env = {
        KIT_SECURITY_BIN: binDir(),
        KIT_HOST_ENV: "/dev/null",
        KIT_SECURITY_VULNS_REPORT: report,
        KIT_SECURITY_HOST_OWNER: "other",
      };
      return securityPrecheck(s, env, { run: fakeRun({}), now });
    };
    const md = () => readFileSync(join(stateDir, "security", "acme", "report.md"), "utf8");
    expect((await run("acme/api:a1", [npm], t0)).code).toBe(1);
    expect(md()).toContain("[image held new] image acme/api:a1");
    expect(md()).toContain("npm domlib 3.2.2 -> 4.1.0 (High GHSA-1) held: major");
    expect(digestLines(stateDir, "acme", t0 - 1)).toHaveLength(1);
    // a release retags the image: still no session, and no second digest line
    expect((await run("acme/api:b2", [npm], t0 + 86400_000)).code).toBe(1);
    expect(digestLines(stateDir, "acme", t0 + 1)).toEqual([]);
    // an OS package of the same image is this job's fix; the held one stays marked
    expect((await run("acme/api:b2", [npm, apk], t0 + 2 * 86400_000)).code).toBe(0);
    expect(md()).toContain("[image fix new] image acme/api:b2");
    expect(md()).toContain("held: major");
  });
});

test("fixed-time kind defaults start at a minute of the product's own; an own schedule is kept", async () => {
  const { resolveSettings } = await import("./src/config.ts");
  const dir = mkdtempSync(join(tmpdir(), "kit-spread-"));
  try {
    const env = { KIT_HOST_ENV: join(dir, "none"), KIT_AUTOPILOT_STATE: join(dir, "state") };
    const jobs = (product: string) =>
      resolveSettings(
        {
          autopilot: {
            product,
            jobs: [
              { id: "security", kind: "security" },
              { id: "growth", kind: "growth" },
              { id: "scan2", kind: "security", schedule: "daily 05:20" },
              { id: "bugfix", kind: "bugfix" },
            ],
          },
        } as never,
        dir,
        env,
      ).jobs;
    const a = jobs("acme");
    const b = jobs("widget");
    const by = (js: typeof a, id: string) => js.find((j) => j.id === id)?.schedule;
    // same hour and weekday as the kind default, minute from the product id, stable run to run
    expect(by(a, "security")).toMatch(/^\d{1,2} 5 \* \* \*$/);
    expect(by(a, "growth")).toMatch(/^\d{1,2} 6 \* \* 1$/);
    expect(by(a, "security")).not.toBe(by(b, "security"));
    expect(jobs("acme").map((j) => j.schedule)).toEqual(a.map((j) => j.schedule));
    // a job's own schedule and cron-form defaults stay as they are
    expect(by(a, "scan2")).toBe("daily 05:20");
    expect(by(a, "bugfix")).toBe("13 */6 * * *");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
