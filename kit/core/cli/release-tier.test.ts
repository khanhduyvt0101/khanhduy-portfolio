/**
 * Production downtime tiers (release/tier.ts, release-contract.md rule 8): Tier A plan checks, the outside probe and
 * its 30 s auto-rollback, the one-change-at-a-time fleet lock, and a Tier A `kit release run` end to end against a
 * local health server the stub command takes down (ready before the drop = released; down while building = incident).
 */
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSettings } from "../autopilot/src/config.ts";
import { planRelease, runRelease } from "./src/release/frame.ts";
import { DowntimeMeter, startProbe, takeTierALock, tierBreaches, tierErrors } from "./src/release/tier.ts";

const base = mkdtempSync(join(tmpdir(), "kit-tier-"));
const state = join(base, "state");
process.env.KIT_AUTOPILOT_STATE = state;
process.env.KIT_AUTOPILOT_ENV = "";
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("meter: one drop after ready within the cap is fine; before ready, twice or over 60 s is a breach", () => {
  const m = new DowntimeMeter();
  m.add(true, 0, false);
  m.add(false, 1000, true);
  m.add(false, 2000, true);
  m.add(true, 3000, true);
  expect(m.stats()).toEqual({ downS: 2, drops: 1, dropsBeforeReady: 0 });
  expect(tierBreaches(m.stats(), false)).toEqual([]);
  const early = new DowntimeMeter();
  early.add(false, 0, false);
  early.add(true, 1000, true);
  early.add(false, 2000, true);
  early.add(true, 3000, true);
  expect(tierBreaches(early.stats(), false)).toEqual([
    "down before the new version was ready (1 drop(s))",
    "2 drops in one change (one allowed)",
  ]);
  expect(tierBreaches({ downS: 61, drops: 1, dropsBeforeReady: 0 }, false)[0]).toContain("cap 60 s");
  expect(tierBreaches({ downS: 30, drops: 1, dropsBeforeReady: 0 }, true)[0]).toContain("rolled back");
});

test("plan: tier A needs a probe url, a backup, a rollback and a rollback check", () => {
  expect(tierErrors("B", undefined, null)).toEqual([]);
  expect(tierErrors("A", {}, null)).toHaveLength(4);
  expect(tierErrors("A", { backup: "b", rollback: "r", rollbackCheck: "c" }, "https://x/healthz")).toEqual([]);
  const s = resolveSettings(
    {
      autopilot: { product: "acme", jobs: [{ id: "release", kind: "release", deploy: { run: "true", reason: "x" } }] },
    } as never,
    base,
  );
  const plan = planRelease(s, { tier: "A" });
  expect(plan.tier).toBe("A");
  expect(plan.errors.join()).toContain("tier A needs verify.url");
  expect(planRelease(s, undefined).tier).toBe("B");
});

test("probe: failing for the rollback window in a row calls the breach once", async () => {
  let up = true;
  let breaches = 0;
  const probe = startProbe(
    "x",
    () => true,
    () => breaches++,
    async () => up,
    10,
    60,
  );
  await Bun.sleep(40);
  up = false;
  await Bun.sleep(200);
  const seen = await probe.stop();
  expect(breaches).toBe(1);
  expect(seen.drops).toBe(1);
});

test("fleet lock: one tier A change at a time; a dead holder is taken over", () => {
  const dir = join(base, "lockstate");
  const a = takeTierALock(dir, "alpha", () => true);
  expect(a.release).not.toBeNull();
  const b = takeTierALock(dir, "beta", () => true);
  expect([b.release, b.holder.split(" ")[1]]).toEqual([null, "alpha"]);
  expect(takeTierALock(dir, "beta", () => false).release).not.toBeNull();
  a.release?.();
});

/** A tier A product whose health server is down while `<dir>/down` exists; the stub command plays a scenario. */
function product(port: number): string {
  const dir = join(base, `p${port}-${Math.random().toString(36).slice(2, 6)}`);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(
    join(dir, "kit.config.ts"),
    `export default { autopilot: { product: "acme", jobs: [{ id: "release", kind: "release", deploy: { run: "sh scripts/release.sh", timeoutS: 30, reason: "x", proof: "app" }, verify: { url: "http://127.0.0.1:${port}/", timeoutS: 5 } }] },
  release: { tier: "A", backup: "sh scripts/step.sh backup", rollback: "sh scripts/step.sh rollback", rollbackCheck: "sh scripts/step.sh check" } };\n`,
  );
  writeFileSync(
    join(dir, "scripts/step.sh"),
    `#!/bin/sh\necho "$1" >> "$KIT_REPO_DIR/steps" 2>/dev/null || echo "$1" >> ${dir}/steps\n[ "$1" != "$FAIL_STEP" ]\n`,
  );
  const ok = `printf '{"state":"live","targets":[{"id":"api","previous":"v1","current":"v2"}]}' > "$KIT_RESULT"`;
  writeFileSync(
    join(dir, "scripts/release.sh"),
    [
      "#!/bin/sh",
      'case "$STUB" in',
      // build while serving, then ready, then one short drop for the switch
      `  ready) sleep 1.5; touch "$KIT_READY"; touch ${dir}/down; sleep 2; rm -f ${dir}/down; sleep 1.5; ${ok}; exit 0;;`,
      // down while still building: a breach even though the release went live
      `  early) touch ${dir}/down; sleep 2; rm -f ${dir}/down; sleep 1.5; touch "$KIT_READY"; ${ok}; exit 0;;`,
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

test("run: tier A releases with one drop after ready; down before ready is an incident (hold)", async () => {
  let dir = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: dir && existsSync(join(dir, "down")) ? 503 : 200 }),
  });
  try {
    dir = product(server.port as number);
    const good = await runRelease({ root: dir, dryRun: false, env: { ...process.env, STUB: "ready" } });
    expect([good.code, good.outcome]).toEqual([0, "released"]);
    expect(good.downtime?.drops).toBe(1);
    expect(good.downtime?.breaches).toEqual([]);
    expect(good.phases.tier_checks).toBeGreaterThanOrEqual(0);
    rmSync(state, { recursive: true, force: true });
    dir = product(server.port as number);
    const early = await runRelease({ root: dir, dryRun: false, env: { ...process.env, STUB: "early" } });
    expect([early.code, early.hold]).toEqual([1, true]);
    expect(early.why).toContain("tier A incident: down before the new version was ready");
    rmSync(state, { recursive: true, force: true });
    // a failed backup releases nothing (exit 4) and never runs the command
    dir = product(server.port as number);
    const nob = await runRelease({
      root: dir,
      dryRun: false,
      env: { ...process.env, STUB: "ready", FAIL_STEP: "backup" },
    });
    expect([nob.code, nob.outcome, nob.phases.command]).toEqual([4, "unchanged", undefined]);
  } finally {
    server.stop(true);
    rmSync(state, { recursive: true, force: true });
  }
}, 30_000);
