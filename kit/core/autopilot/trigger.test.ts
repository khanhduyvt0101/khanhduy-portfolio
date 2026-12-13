import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSettings } from "./src/config.ts";
import { runJob } from "./src/pipeline.ts";
import {
  acquireLock,
  acquireReleaseLock,
  catchUp,
  decide,
  listenerStale,
  loadState,
  lockPath,
  missingCommands,
  RELEASE_LOCK,
  runCommand,
  startedFromMtime,
  trigger,
} from "./src/trigger.ts";

const root = mkdtempSync(join(tmpdir(), "kit-trigger-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const settings = (name: string, product = "demo") => {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  return resolveSettings(
    {
      autopilot: {
        product,
        hostCaps: [],
        stateDir: join(root, `${name}-state`),
        jobs: [{ id: "bugfix-urgent", kind: "bugfix", precheck: "exit 1" }],
        trigger: { job: "bugfix-urgent" },
      },
    },
    repo,
    {},
  );
};
const DEAD = 2 ** 22 + 12345; // a pid no process holds: a started run that already ended

describe("urgent trigger guard", () => {
  const p = { job: "j", cooldownMin: 10, maxPerHour: 4, maxConcurrent: 2, dedupeHours: 6, projects: [] };
  const st = { starts: [] as number[], issues: {} as Record<string, number>, pending: false };
  const f = { paused: false, running: false, concurrent: 0 };

  test("decide: pause, one run, dedupe, cooldown, rate, machine cap", () => {
    const now = 10 * 3600_000;
    expect(decide(st, { issue: "A-1", now }, p, f)).toBe("start");
    expect(decide(st, { issue: "A-1", now }, p, { ...f, paused: true })).toBe("paused");
    expect(decide(st, { issue: "A-1", now }, p, { ...f, running: true })).toBe("running");
    expect(decide({ ...st, issues: { "A-1": now - 3600_000 } }, { issue: "A-1", now }, p, f)).toBe("duplicate");
    expect(decide({ ...st, starts: [now - 60_000] }, { issue: "A-2", now }, p, f)).toBe("cooldown");
    const four = [1, 2, 3, 4].map((m) => now - m * 11 * 60_000);
    expect(decide({ ...st, starts: four }, { issue: "A-2", now }, p, f)).toBe("rate_limited");
    expect(decide(st, { issue: "A-2", now }, p, { ...f, concurrent: 2 })).toBe("busy");
  });

  test("one incident starts one run; cooldown keeps the rest pending; PAUSED blocks", () => {
    const s = settings("incident");
    const started: string[][] = [];
    const start = (args: string[]) => (started.push(args), DEAD);
    const t = 50 * 3600_000;
    expect(trigger(s, { issue: "demo-7", now: t, dryRun: true, start }).reason).toBe("start");
    expect(started[0]).toEqual(["run", "bugfix-urgent", "--repo", s.repoDir, "--issue", "DEMO-7", "--dry-run"]);
    expect(trigger(s, { issue: "DEMO-7", now: t + 1000, start }).reason).toBe("duplicate");
    expect(trigger(s, { issue: "DEMO-8", now: t + 2000, start }).reason).toBe("cooldown");
    expect(loadState(s).pending).toBe(true);
    expect(started.length).toBe(1);
    expect(trigger(s, { issue: "DEMO-8", now: t + 11 * 60_000, start }).reason).toBe("start");
    expect(loadState(s).pending).toBe(false);
    writeFileSync(join(s.stateDir, "PAUSED.demo"), "");
    expect(trigger(s, { issue: "DEMO-9", now: t + 30 * 60_000, start }).reason).toBe("paused");
    // a quota pause holds like PAUSED, under its own reason (the owner's "no agent started: ..." names it)
    rmSync(join(s.stateDir, "PAUSED.demo"));
    writeFileSync(join(s.stateDir, "QUOTA"), String(Date.now() + 3600_000));
    expect(trigger(s, { issue: "DEMO-9", now: t + 31 * 60_000, start }).reason).toBe("quota");
    rmSync(join(s.stateDir, "QUOTA"));
    expect(started.length).toBe(2);
    expect(readFileSync(join(s.stateDir, "trigger", "demo.log"), "utf8")).toContain("DEMO-8 cooldown");
  });

  test("catch-up skips an urgent issue this host already started and starts the newer one behind it", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ issues: [{ short_id: "demo-3" }, { short_id: "DEMO-4" }] }),
    });
    try {
      const s = settings("catchup");
      s.watch.url = `http://127.0.0.1:${server.port}`;
      const env = { [s.watch.readTokenEnv]: "t" };
      const start = () => DEAD;
      const t = 70 * 3600_000;
      expect((await catchUp(s, { now: t, start }, env))?.issue).toBe("DEMO-3");
      // DEMO-3 is still unclaimed in watch (the run has not claimed it yet): the next look picks DEMO-4, not a duplicate
      const next = await catchUp(s, { now: t + 11 * 60_000, start }, env);
      expect([next?.issue, next?.reason]).toEqual(["DEMO-4", "start"]);
    } finally {
      server.stop(true);
    }
  });

  test("a live started run or held lock counts as running", () => {
    const s = settings("running");
    expect(trigger(s, { issue: "DEMO-1", now: 1e12, start: () => process.pid }).reason).toBe("start");
    expect(trigger(s, { issue: "DEMO-2", now: 1e12 + 3600_000, start: () => DEAD }).reason).toBe("running");
  });

  test("trigger.projects: defaults to the product's own; an issue of another followed project is claimed there", () => {
    expect(settings("own").trigger?.projects).toEqual(["demo"]);
    const s = settings("multi", "acme-platform");
    s.trigger = { ...(s.trigger ?? settings("own").trigger!), projects: ["acme-platform", "feedback"] };
    let args: string[] = [];
    const start = (a: string[]) => {
      args = a;
      return DEAD;
    };
    expect(trigger(s, { issue: "FEEDBACK-3", project: "feedback", now: 1e12, start }).reason).toBe("start");
    expect(args.slice(-3)).toEqual(["FEEDBACK-3", "--watch-project", "feedback"]);
    trigger(s, { issue: "ACME-1", project: "acme-platform", now: 1e12 + 3600_000, start });
    expect(args).not.toContain("--watch-project");
  });

  test("release lock: one release per product across jobs; waits, gives up, takes over a dead holder", async () => {
    const s = settings("release");
    const first = await acquireReleaseLock(s, 0, 60_000);
    expect(first).not.toBeNull();
    const t0 = Date.now();
    expect(await acquireReleaseLock(s, 150, 60_000)).toBeNull(); // another job's deploy waits, then gives up
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    const waiting = acquireReleaseLock(s, 5000, 60_000);
    setTimeout(() => first?.(), 100);
    const second = await waiting; // taken as soon as the first release ends
    expect(second).not.toBeNull();
    second?.();
    writeFileSync(lockPath(s, RELEASE_LOCK), String(DEAD));
    expect(await acquireReleaseLock(s, 0, 60_000)).not.toBeNull();
  });

  test("runJob: one run per job (lock), stale lock taken over, PAUSED skips", async () => {
    const s = settings("lock");
    const release = acquireLock(s, "bugfix-urgent");
    expect(release).not.toBeNull();
    expect(acquireLock(s, "bugfix-urgent")).toBeNull();
    const busy = await runJob(s, "bugfix-urgent", { env: {} });
    expect([busy.outcome, busy.exit]).toEqual(["already_running", 0]);
    release?.();
    writeFileSync(lockPath(s, "bugfix-urgent"), String(DEAD));
    const free = await runJob(s, "bugfix-urgent", { env: {} });
    expect(free.outcome).toBe("nothing_to_do");
    expect(existsSync(lockPath(s, "bugfix-urgent"))).toBe(false); // stale lock taken over, then released
    writeFileSync(join(s.stateDir, "PAUSED"), "");
    const paused = await runJob(s, "bugfix-urgent", { env: {} });
    expect([paused.status, paused.outcome]).toEqual(["skipped", "paused"]);
  });
});

test("listen refuses to start when the agent host or a sink is not on PATH", () => {
  const s = settings("path");
  s.agent.command = 'nohost-xyz -p {profile} -z "$(cat {prompt_file})"';
  s.report.sinks = [{ type: "command", run: "sh -c true" }];
  expect(missingCommands(s, { PATH: "/usr/bin:/bin" })).toEqual(["nohost-xyz"]);
  s.agent.command = "FOO=1 sh -c true";
  expect(missingCommands(s, { PATH: "/usr/bin:/bin" })).toEqual([]);
  expect(missingCommands(s, { PATH: "" })).toEqual(["sh"]);
});

test("a listener's runs read the host env files again: a value fixed after the listener started reaches the run", () => {
  const s = settings("envfresh");
  const envFile = join(root, "envfresh.env");
  // the listener started with the old value (its own process env)...
  writeFileSync(envFile, "HEAVY=/gone/heavy.sh\n");
  const listenerEnv = {
    ...process.env,
    HEAVY: "/gone/heavy.sh",
    KIT_ENV_FILES: `${envFile}:${join(root, "missing.env")}`,
  };
  // ...and the operator fixed the env file later, without restarting the listener
  writeFileSync(envFile, "HEAVY='heavy build'\n");
  const cmd = runCommand(s, ["run", "bugfix-urgent"], listenerEnv);
  expect(cmd.slice(-3)).toEqual([join(s.moduleDir, "src", "main.ts"), "run", "bugfix-urgent"]);
  // same command line with `bun` swapped for a probe that prints what the run would see
  const probe = cmd.map((a) => (a === "bun" ? "sh" : a));
  probe.splice(probe.indexOf("sh") + 1, 1, "-c", 'printf %s "$HEAVY"');
  const r = spawnSync(probe[0] as string, probe.slice(1), { env: listenerEnv, encoding: "utf8" });
  expect([r.status, r.stdout]).toEqual([0, "heavy build"]);
  // no env files exported (a laptop listener): the run starts exactly as before
  expect(runCommand(s, ["run", "x"], {})).toEqual(["bun", join(s.moduleDir, "src", "main.ts"), "run", "x"]);
});

test("a listener restarts itself once its Kit code or env files changed, but never while its job runs", () => {
  const s = settings("stale");
  const envFile = join(root, "stale.env");
  writeFileSync(envFile, "A=1\n");
  const env = { KIT_ENV_FILES: envFile };
  const since = startedFromMtime(s, env);
  expect(listenerStale(s, env, since)).toBe(false);
  // the operator fixes the env file (or the nightly sync rewrites the Kit code) after the listener started
  const later = new Date(since + 60_000);
  utimesSync(envFile, later, later);
  expect(listenerStale(s, env, since)).toBe(true);
  // an urgent run of this product is alive in the listener's service: wait, restarting would kill it
  const release = acquireLock(s, "bugfix-urgent");
  expect(release).not.toBeNull();
  expect(listenerStale(s, env, since)).toBe(false);
  release?.();
  expect(listenerStale(s, env, since)).toBe(true);
});
