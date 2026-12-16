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
});
