/**
 * `kit release` (release/frame.ts, standard release-contract.md rule 7): plan levels and `--check`, then the frame
 * end to end on a throw-away product with stub release commands: the exit table counts only with `$KIT_RESULT`
 * evidence, an unknown outcome holds the product until `reconcile`, a dead writer's open journal row is a hold, the
 * lock is the runner's, a dry run writes nothing and a missing proof runs the gate before anything mutates.
 */
import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSettings } from "../autopilot/src/config.ts";
import { Ledger } from "../autopilot/src/ledger.ts";
import { holdsOf, planRelease, reconcile, runRelease } from "./src/release/frame.ts";

const base = mkdtempSync(join(tmpdir(), "kit-release-"));
const state = join(base, "state");
process.env.KIT_AUTOPILOT_STATE = state;
process.env.KIT_AUTOPILOT_ENV = "";
afterAll(() => rmSync(base, { recursive: true, force: true }));

let n = 0;
/** A product repo with one release job running `release.sh` (the stub reads STUB from the environment). */
function product(deploy: string, extra = ""): string {
  const dir = join(base, `p${n++}`);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(
    join(dir, "kit.config.ts"),
    `export default { autopilot: { product: "acme", jobs: [{ id: "release", kind: "release", deploy: ${deploy} }] }${extra} };\n`,
  );
  writeFileSync(
    join(dir, "scripts/release.sh"),
    [
      "#!/bin/sh",
      'case "$STUB" in',
      `  ok) printf '{"state":"live","targets":[{"id":"web","previous":"v1","current":"v2"}]}' > "$KIT_RESULT"; exit 0;;`,
      "  silent) exit 0;;",
      `  from) echo "$KIT_LAST_DEPLOYED" > "$KIT_REPO_DIR/from.txt"; printf '{"state":"live","targets":[{"id":"web","previous":"v1","current":"v2"}]}' > "$KIT_RESULT"; exit 0;;`,
      `  restored) printf '{"state":"restored","targets":[{"id":"web","previous":"v1","current":"v2","restored":"v1"}]}' > "$KIT_RESULT"; exit 5;;`,
      `  liar) printf '{"state":"restored","targets":[{"id":"web","previous":"v1","current":"v2"}]}' > "$KIT_RESULT"; exit 5;;`,
      `  human) printf '{"state":"human","human":["approve in the store console"]}' > "$KIT_RESULT"; exit 3;;`,
      '  slow) sleep 30 & echo $! > "$KIT_REPO_DIR/child.pid"; wait;;',
      "  *) exit 1;;",
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(join(dir, "scripts/release.sh"), 0o755);
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: dir, stdout: "ignore", stderr: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-q", "-m", "one");
  return dir;
}
const T2 = '{ run: "sh scripts/release.sh", timeoutS: 5, reason: "own release tool" }';
const gateOk = async () => true;

beforeEach(() => rmSync(state, { recursive: true, force: true }));

test("plan: level, command, proof and the checks of --check", () => {
  const s = (deploy: unknown, _release?: unknown) =>
    resolveSettings(
      { autopilot: { product: "acme", jobs: [{ id: "release", kind: "release", deploy }] } } as never,
      base,
    );
  const t2 = planRelease(s({ run: "sh scripts/release.sh", timeoutS: 60, reason: "x" }), undefined);
  expect(t2).toMatchObject({ level: "T2", command: "sh scripts/release.sh", proof: "gate", timeoutS: 60 });
  // the script is not in `base`: the plan cannot run
  expect(t2.errors.join()).toContain("scripts/release.sh");
  expect(planRelease(s(true), undefined)).toMatchObject({ level: "T0", errors: [] });
  const t1 = planRelease(s(true), { with: { canary: 10 } });
  expect(t1).toMatchObject({ level: "T1", with: { canary: 10 } });
  expect(t1.packOps).toEqual(["build", "verify", "stage", "promote", "observe", "rollback"]);
  const app = planRelease(s({ run: "true", proof: "app" }), undefined);
  expect(app.errors.join()).toContain('proof "app" needs deploy.reason');
  expect(planRelease(s({ run: "true" }), undefined).warnings.join()).toContain("without deploy.reason");
  expect(planRelease(s(false), undefined).errors.join()).toContain("no autopilot job deploys");
});

test("exit 0 with evidence is released and closes the journal; 5 with restore evidence counts", async () => {
  const dir = product(T2);
  const r = await runRelease({ root: dir, dryRun: false, gate: gateOk, env: { ...process.env, STUB: "ok" } });
  expect(r).toMatchObject({ code: 0, outcome: "released", hold: false });
  expect(r.result?.targets?.[0]?.current).toBe("v2");
  expect(r.phases.frame).toBeLessThan(5);
  const back = await runRelease({ root: dir, dryRun: false, gate: gateOk, env: { ...process.env, STUB: "restored" } });
  expect(back).toMatchObject({ code: 5, outcome: "rolled_back", hold: false });
  const human = await runRelease({ root: dir, dryRun: false, gate: gateOk, env: { ...process.env, STUB: "human" } });
  expect(human).toMatchObject({ code: 3, outcome: "human_needed", hold: false });
  const l = Ledger.open(state);
  expect(l.unsettledReleases("acme")).toEqual([]);
  expect(l.getRelease(r.run_id)).toMatchObject({ state: "closed", exit_code: 0, outcome: "released" });
  l.close();
});

test("no evidence, a lying 5, exit 1 or a timeout hold the product until reconcile", async () => {
  for (const stub of ["silent", "liar", "boom", "slow"]) {
    const dir = product(stub === "slow" ? '{ run: "sh scripts/release.sh", timeoutS: 1, reason: "x" }' : T2);
    const r = await runRelease({ root: dir, dryRun: false, gate: gateOk, env: { ...process.env, STUB: stub } });
    expect(r).toMatchObject({ code: 1, outcome: "hold", hold: true });
    if (stub === "slow") {
      // the timeout stopped the command's whole process group, not only its shell
      const child = Number(readFileSync(join(dir, "child.pid"), "utf8"));
      expect(() => process.kill(child, 0)).toThrow();
    }
    // held: the next release refuses before the lock and before the command
    const next = await runRelease({ root: dir, dryRun: false, gate: gateOk, env: { ...process.env, STUB: "ok" } });
    expect(next).toMatchObject({ code: 3, outcome: "held" });
    const listed = await reconcile({ root: dir });
    expect(listed.code).toBe(3);
    expect(listed.holds.map((h) => h.run_id)).toEqual([r.run_id]);
    expect((await reconcile({ root: dir, clear: r.run_id })).code).toBe(1); // --live is required
    expect(await reconcile({ root: dir, clear: r.run_id, live: "web=v1", dryRun: true })).toMatchObject({
      cleared: null,
    });
    const cleared = await reconcile({ root: dir, clear: r.run_id, live: "web=v1" });
    expect(cleared).toMatchObject({ code: 0, cleared: r.run_id });
    // the hold's failed run is settled by the same proof: no failed run left open in the ledger (item SLA, hub)
    const settled = Ledger.open(state);
    expect(settled.getRun(`${r.run_id}.closed`)).toMatchObject({
      status: "ok",
      summary: "kit release reconcile: live web=v1",
    });
    settled.close();
    const again = await runRelease({ root: dir, dryRun: false, gate: gateOk, env: { ...process.env, STUB: "ok" } });
    expect(again.outcome).toBe("released");
  }
}, 60_000);

test("KIT_LAST_DEPLOYED is this release path's own last release, not a newer app release of the product", async () => {
  const dir = product(T2);
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: dir }).stdout.toString().trim();
  const l = Ledger.open(state);
  const at = Date.now();
  l.recordReleased(
    { run_id: "web0", product: "acme", job: "release", commit_sha: head, host: "h", target: "sh scripts/release.sh" },
    at - 2000,
  );
  l.recordReleased(
    { run_id: "app0", product: "acme", job: "app", commit_sha: "b".repeat(40), host: "h", target: "sh scripts/app.sh" },
    at - 1000,
  );
  l.close();
  const r = await runRelease({ root: dir, dryRun: false, gate: gateOk, env: { ...process.env, STUB: "from" } });
  expect(r.outcome).toBe("released");
  expect(readFileSync(join(dir, "from.txt"), "utf8").trim()).toBe(head);
  const after = Ledger.open(state);
  expect(after.getRelease(r.run_id)?.target).toBe("sh scripts/release.sh");
  expect(after.lastDeployed("acme", "sh scripts/app.sh")).toBe("b".repeat(40));
  after.close();
});

test("reconcile refuses a split live id; --commit records what production serves for the next diff", async () => {
  const dir = product(T2);
  const r = await runRelease({ root: dir, dryRun: false, gate: gateOk, env: { ...process.env, STUB: "boom" } });
  expect(r.outcome).toBe("hold");
  // a killed canary: traffic still divided, in any of the spellings people and tools use
  for (const live of ["api=4206773e@10+45f8d973@90", "api=split:10%-a/90%-b", "api=a@90+b@10 web=v1", "api"])
    expect((await reconcile({ root: dir, clear: r.run_id, live })).code).not.toBe(0);
  expect((await reconcile({ root: dir, clear: r.run_id, live: "api=a@90+b@10" })).why).toContain("mid-rollout");
  expect((await reconcile({ root: dir, clear: r.run_id, live: "web=v1", commit: "f".repeat(40) })).code).toBe(1);
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: dir }).stdout.toString().trim();
  const l = Ledger.open(state);
  expect(l.lastDeployed("acme")).toBeNull();
  l.close();
  // without --commit the journal's last release stays what it was (the hold's commit is not taken as live)
  expect(await reconcile({ root: dir, clear: r.run_id, live: "web=v1", dryRun: true })).toMatchObject({ code: 0 });
  const cleared = await reconcile({ root: dir, clear: r.run_id, live: "web=v1", commit: head.slice(0, 12) });
  expect(cleared).toMatchObject({ code: 0, cleared: r.run_id });
  const after = Ledger.open(state);
  expect(after.lastDeployed("acme")).toBe(head);
  expect(after.getRelease(r.run_id)).toMatchObject({ state: "reconciled" });
  after.close();
});

test("an open journal row of a dead writer is a hold; the runner's lock is shared", async () => {
  const dir = product(T2);
  const l = Ledger.open(state);
  l.openRelease({
    run_id: "DEAD",
    product: "acme",
    job: "release",
    commit_sha: "0".repeat(40),
    level: "T2",
    command: "sh scripts/release.sh",
    host: resolveSettings({ autopilot: { product: "acme" } } as never, dir).host,
    pid: 2 ** 22 + 12345,
    opened_at: Date.now() - 60_000,
  });
  expect(holdsOf(l.unsettledReleases("acme"), "elsewhere").length).toBe(1);
  l.close();
  const r = await runRelease({ root: dir, dryRun: false, gate: gateOk, env: { ...process.env, STUB: "ok" } });
  expect(r).toMatchObject({ code: 3, outcome: "held" });
  expect((await reconcile({ root: dir, clear: "DEAD", live: "web=v1" })).code).toBe(0);
  // a live holder of the product release lock (another release, the runner): busy after the wait
  const sleeper = Bun.spawn(["sleep", "30"]);
  mkdirSync(join(state, "locks"), { recursive: true });
  writeFileSync(join(state, "locks", "acme._release.pid"), `${sleeper.pid} ${Date.now()}`);
  try {
    const busy = await runRelease({
      root: dir,
      dryRun: false,
      waitS: 0,
      gate: gateOk,
      env: { ...process.env, STUB: "ok" },
    });
    expect(busy).toMatchObject({ code: 75, outcome: "lock_busy" });
  } finally {
    sleeper.kill();
    rmSync(join(state, "locks", "acme._release.pid"), { force: true });
  }
});

test("only the checkout's HEAD is released; a dry run creates no ledger", async () => {
  const dir = product(T2);
  const other = await runRelease({
    root: dir,
    commit: "f".repeat(40),
    dryRun: false,
    gate: gateOk,
    env: { ...process.env, STUB: "ok" },
  });
  expect(other).toMatchObject({ code: 3, outcome: "not_head" });
  const dry = await runRelease({ root: dir, dryRun: true, gate: gateOk, env: { ...process.env } });
  expect(dry.outcome).toBe("dry_run");
  expect(existsSync(join(state, "ledger.db"))).toBe(false);
});

test("dry run writes nothing; a missing proof runs the gate first and a red gate releases nothing", async () => {
  const dir = product(T2);
  let gated = 0;
  const dry = await runRelease({
    root: dir,
    dryRun: true,
    gate: async () => (gated++, true),
    env: { ...process.env, STUB: "boom" },
  });
  expect(dry).toMatchObject({ code: 0, outcome: "dry_run" });
  expect(dry.proof).toMatchObject({ state: "missing", differs: ["no recorded proof"] });
  expect(dry.proof?.parts?.toolchain).toContain("bun ");
  expect(gated).toBe(0);
  const red = await runRelease({
    root: dir,
    dryRun: false,
    gate: async () => false,
    env: { ...process.env, STUB: "ok" },
  });
  expect(red).toMatchObject({ code: 4, outcome: "gate_failed" });
  const l = Ledger.open(state);
  expect(l.db.query("select count(*) n from releases").get()).toEqual({ n: 0 });
  l.close();
});

test("proof app skips the gate; the command gets the release facts", async () => {
  const dir = product('{ run: "sh scripts/facts.sh", timeoutS: 5, reason: "own receipt", proof: "app" }');
  writeFileSync(
    join(dir, "scripts/facts.sh"),
    `printf '{"state":"noop","note":"%s %s %s %s urgent=%s"}' "$KIT_PRODUCT" "$KIT_JOB" "$KIT_PROOF" "$(printf %.7s "$KIT_COMMIT")" "$BUILDQ_URGENT" > "$KIT_RESULT"\n`,
  );
  const { BUILDQ_URGENT: _, ...base } = process.env;
  const r = await runRelease({ root: dir, dryRun: false, gate: async () => false, env: base });
  expect(r).toMatchObject({ code: 0, outcome: "noop" });
  // the release command's builds go ahead of background work in the build queue
  expect(r.result?.note).toMatch(/^acme release app [0-9a-f]{7} urgent=1$/);
  // ... unless the caller keeps the normal priority
  const off = await runRelease({
    root: dir,
    dryRun: false,
    gate: async () => false,
    env: { ...base, BUILDQ_URGENT: "0" },
  });
  expect(off.result?.note).toMatch(/ urgent=0$/);
});

test("what to deploy is diffed from the last DEPLOYED commit, not the checkout an earlier run fast-forwarded", async () => {
  // The sequence that shipped nothing: A released; B merged; a first run fast-forwarded the release checkout to B and
  // deployed nothing (diff against the checkout's previous HEAD = B..B, empty); the next release must still ship A..B.
  const dir = product(T2);
  const git = (cwd: string, ...a: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.email=t@example.test", "-c", "user.name=t", ...a], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout.toString().trim();
  };
  const script = join(import.meta.dir, "..", "autopilot", "scripts", "from-main-checkout.sh");
  writeFileSync(
    join(dir, "kit.config.ts"),
    `export default { autopilot: { product: "acme", jobs: [{ id: "release", kind: "release", deploy: { run: "bash ${script} sh scripts/diff.sh", timeoutS: 30, reason: "x" } }] } };\n`,
  );
  // the release command: deploys `git diff $KIT_RELEASE_FROM HEAD` and reports it
  writeFileSync(
    join(dir, "scripts/diff.sh"),
    `files=$(git diff --name-only "$KIT_RELEASE_FROM" HEAD | tr '\\n' ' ')\nprintf '{"state":"live","targets":[{"id":"web","previous":"%s","current":"%s"}],"note":"%s"}' "$KIT_RELEASE_FROM" "$(git rev-parse HEAD)" "$files" > "$KIT_RESULT"\n`,
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "A");
  git(dir, "branch", "-M", "main");
  const origin = join(base, `origin${n}.git`);
  git(base, "init", "-q", "--bare", "--initial-branch=main", origin);
  git(dir, "remote", "add", "origin", origin);
  git(dir, "push", "-q", "origin", "main");
  const a = git(dir, "rev-parse", "HEAD");
  const env = { ...process.env, KIT_MAIN_CHECKOUT: dir };
  const first = await runRelease({ root: dir, dryRun: false, gate: gateOk, env });
  expect(first.outcome).toBe("released");
  // B lands on origin from another clone
  const other = join(base, `other${n}`);
  git(base, "clone", "-q", "-b", "main", origin, other);
  writeFileSync(join(other, "site.txt"), "new page\n");
  git(other, "add", "site.txt");
  git(other, "commit", "-q", "-m", "B");
  git(other, "push", "-q", "origin", "main");
  // a first run fast-forwarded the release checkout to B and deployed nothing
  git(dir, "fetch", "-q", "origin");
  git(dir, "merge", "-q", "--ff-only", "origin/main");
  const b = git(dir, "rev-parse", "HEAD");
  const r = await runRelease({ root: dir, dryRun: false, gate: gateOk, env });
  expect(r.outcome).toBe("released");
  // diffed from what is live (A), not from B (the fast-forwarded HEAD): the new page ships
  expect(r.result?.targets?.[0]).toMatchObject({ previous: a, current: b });
  expect(r.result?.note).toContain("site.txt");
});
