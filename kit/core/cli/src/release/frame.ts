/**
 * `kit release`: the one release entry of a product (standard `release-contract.md` rule 7). A thin frame over the
 * runner's own release path: the same product release lock (`acquireReleaseLock`), the job's `deploy` / `verify`
 * from kit.config.ts, then what the runner did not have: a plan without side effects, the proof binding check, an
 * intent journal row before anything mutates, the `$KIT_RESULT` exit table (0/3/4/5 count only with evidence, all
 * else = hold), Watch `release.start` / `release.end` events and `reconcile` to clear a hold.
 *
 * Levels: T0 = the pack's release (`deploy: true`), T1 = the pack's release with typed options (`release.with`), T2 =
 * the product's own command (`deploy.run` + `verify` + `reason`). Kit never promotes or canaries on top of the command:
 * the command owns its switch and its restore; an unknown outcome is held for a person. One exception (rule 9): the
 * critical-flow smoke (`release.smoke`) runs after a release went live, and a failing flow runs `release.rollback`.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job, Settings } from "../../../autopilot/src/types.ts";
import { passDirectory } from "../../../gates/src/cache.ts";
import { productEnv, productKitCommand, releaseUrgency, runningPin } from "../../../gates/src/pin.ts";
import { commandNeeds } from "../commands/doctor-release.ts";
import { CLI_MAIN } from "../forge/open.ts";
import { type ProofParts, proofDiff, proofKey, proofParts, treeHash } from "../proof.ts";
import { reachStatus } from "./reach.ts";
import { cleanResult, judge, MAX_RESULT_BYTES, parseResult, type ReleaseResult, type Verdict } from "./result.ts";
import { type SmokeConfig, smokeAfterRelease, smokeErrors } from "./smoke.ts";
import { startProbe, type Tier, type TierConfig, takeTierALock, tierBreaches, tierErrors, tierOf } from "./tier.ts";

type Autopilot = {
  config: typeof import("../../../autopilot/src/config.ts");
  trigger: typeof import("../../../autopilot/src/trigger.ts");
  ledger: typeof import("../../../autopilot/src/ledger.ts");
  outbox: typeof import("../../../autopilot/src/outbox.ts");
};

/** The runner modules, loaded only when `kit release` runs (a product without the autopilot module has none). */
export async function autopilot(): Promise<Autopilot> {
  const base = "../../../autopilot/src";
  const dir = join(import.meta.dir, base);
  if (!existsSync(join(dir, "trigger.ts")))
    throw new Error("kit release needs the autopilot module (kit/core/autopilot): it shares the runner's release lock");
  const [config, trigger, ledger, outbox] = await Promise.all([
    import(`${base}/config.ts`),
    import(`${base}/trigger.ts`),
    import(`${base}/ledger.ts`),
    import(`${base}/outbox.ts`),
  ]);
  return { config, trigger, ledger, outbox } as Autopilot;
}

export type Level = "T0" | "T1" | "T2";

export interface ReleasePlan {
  product: string;
  job: string;
  level: Level;
  /** The command `kit release` runs (T0/T1: the pack release through the deploy gate). */
  command: string;
  timeoutS: number;
  verify: { url: string | null; run: string | null; timeoutS: number } | null;
  reason: string | null;
  proof: "gate" | "app";
  with: Record<string, string | number | boolean> | null;
  /** Frame stages, in order; `release` is the command, the rest is Kit. */
  stages: string[];
  /** Typed operations inside the pack release (T0/T1); a T2 command may call them per target. */
  packOps: string[];
  lock: string;
  journal: string;
  result: { env: "KIT_RESULT"; counted: number[] };
  /** Production downtime tier (tier.ts): A = real users (60 s cap, ready-before-drop, probe + auto-rollback). */
  tier: Tier;
  tierCommands: { backup: string; rollback: string; rollbackCheck: string } | null;
  /** Critical flows driven in a browser after the release (release.smoke, rule 9); a failure runs `rollback`. */
  smoke: string[];
  errors: string[];
  warnings: string[];
}

const FRAME_STAGES = ["plan", "proof", "lock", "journal", "release", "verify", "smoke", "close"];
const PACK_OPS = ["build", "verify", "stage", "promote", "observe", "rollback"];

/** The job `kit release` uses: `--job`, else the job named `release`, else the first job that deploys. */
export function releaseJob(s: Settings, id?: string): Job | null {
  if (id) return s.jobs.find((j) => j.id === id) ?? null;
  return s.jobs.find((j) => j.id === "release" && j.deploy) ?? s.jobs.find((j) => !!j.deploy) ?? null;
}

const ownRun = (job: Job) => (typeof job.deploy === "object" && job.deploy && "run" in job.deploy ? job.deploy : null);

/** The plan: what `kit release` would run and with which rules. Pure apart from reading the repo for scripts. */
export function planRelease(
  s: Settings,
  rawRelease:
    | ({ with?: Record<string, string | number | boolean>; discord?: unknown; smoke?: SmokeConfig } & TierConfig)
    | undefined,
  jobId?: string,
): ReleasePlan {
  const errors: string[] = [];
  const warnings: string[] = [];
  const job = releaseJob(s, jobId);
  const lock = join(s.stateDir, "locks", `${s.product}._release.pid`);
  const journal = join(s.stateDir, "ledger.db");
  const tier = tierOf(rawRelease);
  const tierCommands =
    tier === "A"
      ? {
          backup: rawRelease?.backup?.trim() ?? "",
          rollback: rawRelease?.rollback?.trim() ?? "",
          rollbackCheck: rawRelease?.rollbackCheck?.trim() ?? "",
        }
      : null;
  const base = {
    product: s.product,
    tier,
    tierCommands,
    smoke: (rawRelease?.smoke?.flows ?? []).map((f) => f.id),
    stages: FRAME_STAGES,
    lock,
    journal,
    result: { env: "KIT_RESULT" as const, counted: [0, 3, 4, 5] },
  };
  if (!job || !job.deploy) {
    errors.push(jobId ? `job ${jobId} has no deploy step` : "no autopilot job deploys: nothing for kit release to run");
    return {
      ...base,
      job: jobId ?? "",
      level: "T0",
      command: "",
      timeoutS: 0,
      verify: null,
      reason: null,
      proof: "gate",
      with: null,
      packOps: [],
      errors,
      warnings,
    };
  }
  const own = ownRun(job);
  const typed = rawRelease?.with && Object.keys(rawRelease.with).length ? rawRelease.with : null;
  const level: Level = own ? "T2" : typed || rawRelease?.discord ? "T1" : "T0";
  const platforms = typeof job.deploy === "object" && "platforms" in job.deploy ? job.deploy.platforms : [];
  const command = own
    ? own.run.trim()
    : `bun ${CLI_MAIN} gate deploy --strict${platforms.length ? ` --platform ${platforms.join(",")}` : ""}`;
  const reason = own?.reason?.trim() || null;
  const proof = own?.proof === "app" ? "app" : "gate";
  if (own) {
    if (!command) errors.push(`job ${job.id}: deploy.run is empty`);
    // checked as it will run: each host-lane Kit invocation mapped into the pin (thin vendoring has no copy here)
    const pin = runningPin();
    for (const script of commandNeeds(pin ? productKitCommand(command, pin, s.repoDir) : command).scripts)
      if (
        script.startsWith("/")
          ? pin !== null && script.startsWith(`${pin.KIT_HOME}/`) && !existsSync(script)
          : !existsSync(join(s.repoDir, script))
      )
        errors.push(`job ${job.id}: deploy.run names ${script}, which is not in the repo`);
    if (own.proof !== undefined && own.proof !== "gate" && own.proof !== "app")
      errors.push(`job ${job.id}: deploy.proof must be "gate" or "app"`);
    if (proof === "app" && !reason) errors.push(`job ${job.id}: deploy.proof "app" needs deploy.reason`);
    if (!reason) warnings.push(`job ${job.id}: own release command (T2) without deploy.reason`);
    if (own.timeoutS === undefined) warnings.push(`job ${job.id}: deploy.timeoutS not set (default 1800 s)`);
  } else warnings.push("pack release (T0/T1) writes no $KIT_RESULT yet: its outcome counts as unknown (hold)");
  if (!job.verify) warnings.push(`job ${job.id}: no verify (url or run) after the release`);
  errors.push(...tierErrors(tier, rawRelease, job.verify?.url));
  errors.push(...smokeErrors(rawRelease?.smoke, rawRelease?.rollback));
  // Every deploying job releases the same product: two different commands mean two release paths.
  const others = s.jobs
    .filter((j) => j.id !== job.id && j.deploy)
    .filter((j) => JSON.stringify(j.deploy) !== JSON.stringify(job.deploy))
    .map((j) => j.id);
  if (others.length) warnings.push(`jobs ${others.join(", ")} deploy differently from ${job.id}: one release path`);
  return {
    ...base,
    job: job.id,
    level,
    command,
    timeoutS: own?.timeoutS ?? 1800,
    verify: job.verify,
    reason,
    proof,
    with: typed,
    packOps: own ? [] : PACK_OPS,
    errors,
    warnings,
  };
}

export interface ProofState {
  /** `reused`: a complete full-gate proof of this exact tree, config, lockfile, toolchain and Kit exists here. */
  state: "reused" | "missing" | "app";
  key: string | null;
  parts: ProofParts | null;
  /** Parts that differ from the newest recorded full-gate proof (why it cannot be reused). */
  differs: string[];
}

/**
 * Is the working tree at `root` proven for a release here (proof.ts)? Read-only. Only a COMPLETE full-gate proof
 * counts (`full+complete`: every step ran or was reused, none skipped for a missing capability).
 */
export function proofState(root: string, proof: "gate" | "app"): ProofState {
  if (proof === "app") return { state: "app", key: null, parts: null, differs: [] };
  const dir = passDirectory(root);
  const parts = proofParts(root, "full+complete", treeHash(root));
  const key = proofKey(parts);
  if (existsSync(join(dir, `${key}.json`))) return { state: "reused", key, parts, differs: [] };
  // the newest recorded complete full proof, to say which part moved
  let newest: { t: number; parts: ProofParts } | null = null;
  if (existsSync(dir))
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const rec = JSON.parse(readFileSync(join(dir, name), "utf8")) as { step?: string; proof?: ProofParts };
        if (!rec.proof || rec.proof.gate !== "full+complete") continue;
        const t = statSync(join(dir, name)).mtimeMs;
        if (!newest || t > newest.t) newest = { t, parts: rec.proof };
      } catch {}
    }
  return { state: "missing", key, parts, differs: newest ? proofDiff(newest.parts, parts) : ["no recorded proof"] };
}

interface Spawned {
  code: number | null;
  timedOut: boolean;
  seconds: number;
}

/** A process group still has a member. */
const groupAlive = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Run a shell command in the foreground (output inherited) in its OWN process group, so a timeout stops the deploy
 * tool's children too: SIGTERM to the group, SIGKILL after 10 s, and only then the verdict (unknown -> hold).
 */
function runCommand(
  command: string,
  cwd: string,
  env: Record<string, string>,
  timeoutS: number,
  started?: (pgid: number) => void,
): Promise<Spawned> {
  const t0 = performance.now();
  return new Promise((done) => {
    // the product's command runs its vendored Kit: a dispatch pin is for the Kit's own code (pin.ts productEnv)
    // host-lane Kit files the command runs by their vendored path: the dispatcher's pinned revision (thin vendoring has
    // no copy); mapped with this process's pin, run with the product env (which never carries it)
    const pin = runningPin();
    const child = spawn("/bin/sh", ["-c", pin ? productKitCommand(command, pin, cwd) : command], {
      cwd,
      env: productEnv(env),
      stdio: ["ignore", "inherit", "inherit"],
      detached: true,
    });
    if (child.pid) started?.(child.pid);
    let timedOut = false;
    const group = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      group("SIGTERM");
      setTimeout(() => group("SIGKILL"), 10_000).unref();
    }, timeoutS * 1000);
    const end = async (code: number | null) => {
      clearTimeout(timer);
      // the shell is gone; its children must be too before anyone else may release
      if (timedOut && child.pid) {
        for (let i = 0; i < 100 && groupAlive(child.pid); i++) await Bun.sleep(150);
        group("SIGKILL");
      }
      done({ code, timedOut, seconds: (performance.now() - t0) / 1000 });
    };
    child.on("error", () => void end(127));
    child.on("exit", (code) => void end(code));
  });
}

async function healthy(url: string, timeoutS: number): Promise<boolean> {
  for (const end = Date.now() + timeoutS * 1000; ; ) {
    // a brand-new host name may still be NXDOMAIN in the local resolver's cache: reachStatus falls back to public DoH
    const status = await reachStatus(url, 10_000);
    if (status >= 200 && status < 300) return true;
    if (Date.now() >= end) return false;
    await Bun.sleep(3000);
  }
}

export interface RunOptions {
  root: string;
  job?: string;
  /** The commit to release: must be the checkout's HEAD (the proof is of this working tree). */
  commit?: string;
  dryRun: boolean;
  /** Seconds to wait for a running release (default: the runner's `KIT_AUTOPILOT_RELEASE_WAIT_S`, 1800). */
  waitS?: number;
  env?: Record<string, string | undefined>;
  /** Runs the complete full gate when the proof is missing (tests replace it). */
  gate?: (root: string) => Promise<boolean>;
  /** The critical-flow runner (tests replace it; default: headless Chrome, smoke.ts). */
  smoke?: typeof import("./smoke.ts").runSmoke;
}

export interface RunReport {
  code: number;
  outcome: string;
  hold: boolean;
  why: string;
  run_id: string;
  commit: string;
  plan: ReleasePlan;
  proof: ProofState | null;
  verdict: Verdict | null;
  result: ReleaseResult | null;
  /** Seconds per phase; `frame` = everything that is not the command, the gate, verify or the lock wait. */
  phases: Record<string, number>;
  holds: { run_id: string; state: string; commit: string; opened_at: string; detail: string }[];
  /** Tier A only: what users saw during the command (outside probe) and the policy breaches. */
  downtime?: { downS: number; drops: number; dropsBeforeReady: number; breaches: string[] } | null;
}

const gitOut = (root: string, args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "ignore" });
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
};

/**
 * What the root-run gate wrote into a checkout of another user goes back to that user: its installs, builds and dev
 * servers leave root-owned directories, and the release command, which runs those tools as the owner, then stops with
 * EEXIST or a permission error. Links are not followed; a file with a second hard link is left alone (it is the
 * package manager's cache too; its directory is enough to replace it).
 */
export function giveBackToOwner(
  root: string,
  uid = process.getuid?.() ?? -1,
  exec: (cmd: string[]) => void = (cmd) => void Bun.spawnSync(cmd, { stdout: "ignore", stderr: "inherit" }),
): boolean {
  const owner = statSync(root);
  if (uid !== 0 || owner.uid === 0) return false;
  const own = ["-user", "0", "(", "!", "-type", "f", "-o", "-links", "1", ")"];
  exec(["find", root, "-xdev", ...own, "-exec", "chown", "-h", `${owner.uid}:${owner.gid}`, "{}", "+"]);
  return true;
}

/** A complete full gate (every step run or reused, none skipped), no commit status: it records the tree's proof. */
const defaultGate = async (root: string) => {
  const r = Bun.spawnSync(["bun", CLI_MAIN, "gate", "full", "--no-status"], {
    cwd: root,
    // the release's qualifying gate: its build-queue jobs are urgent like the release command (users wait on it)
    env: { ...process.env, KIT_GATE_REQUIRE_COMPLETE: "1", ...releaseUrgency() },
    stdio: ["ignore", "inherit", "inherit"],
  });
  giveBackToOwner(root);
  return r.exitCode === 0;
};

type Row = import("../../../autopilot/src/ledger.ts").ReleaseRow;
/** The writer of an open row is still at work: its `kit release` process or its command's process group lives. */
const writing = (r: Row, host: string) =>
  r.state === "open" && r.host === host && (alive(r.pid) || (r.cmd_pid !== null && groupAlive(r.cmd_pid)));
/** Holds of the product: `hold` rows, and `open` rows whose writer is gone (runner death). */
export function holdsOf(rows: Row[], host: string): Row[] {
  return rows.filter((r) => r.state === "hold" || !writing(r, host));
}

/** `kit release run`: plan -> proof -> lock -> journal -> command -> verdict -> verify -> close. */
export async function runRelease(o: RunOptions): Promise<RunReport> {
  const t0 = performance.now();
  const env = o.env ?? process.env;
  const ap = await autopilot();
  const s = await ap.config.loadSettings(o.root);
  const raw = (await import(join(o.root, "kit.config.ts")).catch(() => ({ default: {} }))) as {
    default?: { release?: { with?: Record<string, string | number | boolean>; smoke?: SmokeConfig } & TierConfig };
  };
  const rel = raw.default?.release;
  const plan = planRelease(s, rel, o.job);
  const phases: Record<string, number> = {};
  const lap = (name: string, since: number) => {
    phases[name] = Math.round((performance.now() - since) / 10) / 100;
  };
  const head = gitOut(o.root, ["rev-parse", "HEAD"]) ?? "";
  const commit = o.commit ?? head;
  // One journal row per attempt, never reused; events ride the caller's run (runner) or this attempt's own run.
  const runId = ap.outbox.adhocRunId(s.product, Date.now());
  const eventRun = env.KIT_RUN_ID?.trim() || runId;
  const report = (code: number, outcome: string, why: string, extra: Partial<RunReport> = {}): RunReport => {
    phases.total = Math.round((performance.now() - t0) / 10) / 100;
    const busy =
      (phases.gate ?? 0) + (phases.command ?? 0) + (phases.verify ?? 0) + (phases.smoke ?? 0) + (phases.lock_wait ?? 0);
    phases.frame = Math.round((phases.total - busy) * 100) / 100;
    return {
      code,
      outcome,
      hold: false,
      why,
      run_id: runId,
      commit,
      plan,
      proof: null,
      verdict: null,
      result: null,
      phases,
      holds: [],
      ...extra,
    };
  };
  lap("plan", t0);
  if (plan.errors.length) return report(3, "plan_invalid", plan.errors.join("; "));
  if (!/^[0-9a-f]{40}$/.test(commit) || commit !== head)
    return report(3, "not_head", `the commit to release must be the checkout's HEAD (${head.slice(0, 12) || "none"})`);
  const ledgerFile = join(s.stateDir, "ledger.db");
  // a dry run never creates the runner's ledger
  const ledger = o.dryRun && !existsSync(ledgerFile) ? null : ap.ledger.Ledger.open(s.stateDir);
  const listHolds = () =>
    holdsOf(ledger?.unsettledReleases(s.product) ?? [], s.host).map((r) => ({
      run_id: r.run_id,
      state: r.state,
      commit: r.commit_sha,
      opened_at: new Date(r.opened_at).toISOString(),
      detail: r.detail || `${r.level} ${r.command}`.slice(0, 200),
    }));
  let deliver = false;
  let open = false;
  try {
    // A hold never expires: only `kit release reconcile` clears it. An open row whose writer still works is a
    // release going on; the lock below waits for it.
    const before = listHolds();
    if (before.length)
      return report(3, "held", `product on hold since ${before[0]?.opened_at}: kit release reconcile`, {
        holds: before,
      });
    // Proof: reuse only a complete proof bound to this tree, gate config, lockfile, toolchain and Kit; else gate.
    const tp = performance.now();
    let proof = proofState(o.root, plan.proof);
    lap("proof", tp);
    if (o.dryRun) {
      // the lock is only looked at: a dry run never waits or blocks a real release
      const holder = existsSync(plan.lock) ? readFileSync(plan.lock, "utf8").trim().split(" ")[0] : null;
      return report(0, "dry_run", holder ? `release lock held by pid ${holder}` : "", { proof, holds: before });
    }
    let gated = false;
    if (proof.state === "missing") {
      const tg = performance.now();
      gated = await (o.gate ?? defaultGate)(o.root);
      lap("gate", tg);
      if (!gated) return report(4, "gate_failed", "the full gate failed: nothing was released", { proof });
    }
    const tl = performance.now();
    const waitMs = (o.waitS ?? ap.trigger.releaseWaitS()) * 1000;
    // a live holder is never taken over before the runner's own longest hold (3 h, like `autopilot release`)
    const holdMs = Math.max(3 * 3600, plan.timeoutS + (plan.verify?.timeoutS ?? 300) + 1200) * 1000;
    const unlock = await ap.trigger.acquireReleaseLock(s, waitMs, holdMs);
    lap("lock_wait", tl);
    if (!unlock)
      return report(75, "lock_busy", "another release of this product is still going (lock busy)", { proof });
    const l = ledger as NonNullable<typeof ledger>;
    let out: RunReport;
    let tierUnlock: (() => void) | null = null;
    try {
      // Under the lock nobody else releases: a row still open belongs to a writer that died; any row = hold.
      for (const r of l.unsettledReleases(s.product).filter((r) => r.state === "open" && !writing(r, s.host)))
        l.closeRelease(r.run_id, "hold", {
          exit_code: null,
          outcome: "unknown",
          detail: `writer pid ${r.pid} on ${r.host} ended without a result (found by ${runId})`,
        });
      const held = listHolds();
      if (held.length || l.unsettledReleases(s.product).length)
        return report(3, "held", "an earlier release never finished: kit release reconcile", { proof, holds: held });
      // The tree must still be the one proven (nothing moved while this waited for the lock).
      if (gitOut(o.root, ["rev-parse", "HEAD"]) !== commit)
        return report(3, "moved", "HEAD moved while waiting for the lock: run again", { proof });
      if (plan.proof === "gate") {
        // a recorded proof of the tree as it is now, or the gate this run just passed on the very same tree
        const now = proofState(o.root, "gate");
        if (now.parts?.tree !== proof.parts?.tree || (now.state !== "reused" && !gated))
          return report(4, "unproven", `the tree changed since its proof (${now.differs.join(", ")}): run again`, {
            proof: now,
          });
        if (now.state === "reused") proof = now;
      }
      // Tier A: one change at a time across the fleet, a tested rollback and a fresh backup before anything moves.
      if (plan.tier === "A" && plan.tierCommands) {
        const t = takeTierALock(s.stateDir, s.product, alive);
        if (!t.release) return report(75, "tier_a_busy", `another tier A change is going (${t.holder})`, { proof });
        tierUnlock = t.release;
        const tc = performance.now();
        const pre = { ...(env as Record<string, string>), KIT_PRODUCT: s.product, KIT_COMMIT: commit };
        for (const [name, cmd] of [
          ["rollback check", plan.tierCommands.rollbackCheck],
          ["backup", plan.tierCommands.backup],
        ] as const) {
          const r = await runCommand(cmd, o.root, pre, 1800);
          if (r.code !== 0) {
            lap("tier_checks", tc);
            return report(4, "unchanged", `tier A ${name} failed (exit ${r.code}): nothing was released`, { proof });
          }
        }
        lap("tier_checks", tc);
      }
      const tj = performance.now();
      // this release path's own last-deployed marker (an app release's commit is not what the web release put live)
      const target = ap.ledger.releaseTarget(releaseJob(s, plan.job)?.deploy);
      if (
        !l.openRelease({
          run_id: runId,
          product: s.product,
          job: plan.job,
          commit_sha: commit,
          level: plan.level,
          command: plan.command,
          host: s.host,
          pid: process.pid,
          opened_at: Date.now(),
          target,
        })
      )
        return report(3, "journal", `journal row ${runId} exists: run again`, { proof });
      const lastDeployed = l.lastDeployed(s.product, target);
      queueEvent(ap, l, s, eventRun, runId, "release.start", {
        level: plan.level,
        commit,
        job: plan.job,
        from: lastDeployed,
      });
      lap("journal", tj);
      const dir = mkdtempSync(join(tmpdir(), "kit-release-"));
      const resultFile = join(dir, "result.json");
      const facts: Record<string, string> = {
        ...(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>),
        KIT_PRODUCT: s.product,
        KIT_JOB: plan.job,
        KIT_RUN_ID: eventRun,
        KIT_COMMIT: commit,
        KIT_REPO_DIR: s.repoDir,
        KIT_RELEASE_HOLDER: String(process.pid),
        KIT_PROOF: proof.key ?? proof.state,
        KIT_RESULT: resultFile,
        KIT_TIER: plan.tier,
        // tier A: the command touches this file once the new version is built, staged and verified ready to switch
        KIT_READY: join(dir, "ready"),
        // what is live: the command diffs from it (from-main-checkout.sh exports it as KIT_RELEASE_FROM)
        ...(lastDeployed ? { KIT_LAST_DEPLOYED: lastDeployed } : {}),
      };
      let verdict: Verdict;
      let result: ReleaseResult | null = null;
      let downtime: RunReport["downtime"] = null;
      let tierBreach: string[] = [];
      try {
        let pgid = 0;
        let breached = false;
        const probe =
          plan.tier === "A" && plan.verify?.url
            ? startProbe(
                plan.verify.url,
                () => existsSync(facts.KIT_READY as string),
                () => {
                  // users down 30 s in a row: stop the command, roll back once (no second try)
                  breached = true;
                  try {
                    if (pgid) process.kill(-pgid, "SIGTERM");
                  } catch {}
                },
              )
            : null;
        // the command's builds go ahead of background work in the build queue (not the proof gate, rollback or verify)
        const run = await runCommand(plan.command, o.root, { ...facts, ...releaseUrgency(env) }, plan.timeoutS, (g) => {
          pgid = g;
          l.releaseCommandStarted(runId, g);
        });
        phases.command = Math.round(run.seconds * 100) / 100;
        if (breached && plan.tierCommands) {
          const tr = performance.now();
          await runCommand(plan.tierCommands.rollback, o.root, facts, 900);
          lap("tier_rollback", tr);
        }
        if (probe) {
          const seen = await probe.stop();
          tierBreach = tierBreaches(seen, breached);
          downtime = { ...seen, breaches: tierBreach };
        }
        // a file far over the limit is not even read
        const size = existsSync(resultFile) ? statSync(resultFile).size : 0;
        const parsed = parseResult(
          size > 2 * MAX_RESULT_BYTES ? "x".repeat(MAX_RESULT_BYTES + 1) : size ? readFileSync(resultFile, "utf8") : "",
        );
        // judged on the full result; only the clipped contract fields are kept
        verdict = judge(run.code, parsed.result, run.timedOut);
        result = parsed.result ? cleanResult(parsed.result) : null;
        if (!verdict.counted && parsed.error && run.code !== null && [0, 3, 4, 5].includes(run.code))
          verdict = { ...verdict, why: `${verdict.why} (${parsed.error})` };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      // Tier A: a breach is an incident whatever the command said: held for a person (root fix before the next change)
      if (tierBreach.length)
        verdict = { counted: false, outcome: "unknown", why: `tier A incident: ${tierBreach.join("; ")}` };
      if (verdict.counted && (verdict.outcome === "released" || verdict.outcome === "submitted") && plan.verify) {
        const tv = performance.now();
        const v = plan.verify;
        let ok = true;
        if (v.run) ok = (await runCommand(v.run, o.root, facts, v.timeoutS)).code === 0;
        if (ok && v.url) ok = await healthy(v.url, v.timeoutS);
        lap("verify", tv);
        // The command switched traffic and owns its restore: Kit never rolls back a second time; a person decides.
        if (!ok) verdict = { counted: false, outcome: "unknown", why: "verify failed after the release went live" };
      }
      // Rule 9: the critical flows in a real browser; a failing flow puts the previous version back at once.
      let smokeWhy = "";
      if (verdict.counted && verdict.outcome === "released" && plan.smoke.length) {
        const ts = performance.now();
        const sm = await smokeAfterRelease(rel, {
          env: facts,
          evidenceDir: join(s.stateDir, "smoke", s.product),
          targets: result?.targets ?? [],
          runRollback: async (cmd, extra) => (await runCommand(cmd, o.root, { ...facts, ...extra }, 900)).code,
          log: (line) => console.error(line),
          ...(o.smoke ? { run: o.smoke } : {}),
        });
        lap("smoke", ts);
        smokeWhy = sm.why;
        if (sm.restored) {
          verdict = { counted: true, outcome: "rolled_back", why: "" };
          // release.rollback exited 0 after checking the live ids: every target is back on its previous id
          if (result)
            result = {
              ...result,
              state: "restored",
              targets: (result.targets ?? []).map((t) => ({ ...t, restored: t.previous ?? null })),
            };
        } else if (sm.failed) verdict = { counted: false, outcome: "unknown", why: sm.why };
      }
      const hold = !verdict.counted;
      const code = hold ? 1 : (EXIT_OF[verdict.outcome] ?? 0);
      l.closeRelease(runId, hold ? "hold" : "closed", {
        exit_code: code,
        outcome: verdict.outcome,
        detail: hold ? `hold: ${verdict.why}` : verdict.outcome,
        result: result ? JSON.stringify(result) : "",
      });
      out = report(code, hold ? "hold" : verdict.outcome, hold ? verdict.why : smokeWhy, {
        hold,
        proof,
        verdict,
        result,
        holds: hold ? listHolds() : [],
        downtime,
      });
      queueEvent(ap, l, s, eventRun, runId, "release.end", {
        level: plan.level,
        commit,
        job: plan.job,
        outcome: out.outcome,
        exit: code,
        hold,
        why: out.why.slice(0, 500),
        targets: result?.targets ?? [],
        phases: { ...phases, ...(result?.phases ? { command_phases: result.phases } : {}) },
      });
      if (!env.KIT_RUN_ID?.trim()) recordRun(ap, l, s, runId, out, t0);
      deliver = !ap.outbox.eventBlocker(s);
    } finally {
      tierUnlock?.();
      unlock();
    }
    // Delivery after the lock, bounded: the runner's outbox flush retries whatever is left.
    if (deliver && ledger) {
      const td = performance.now();
      const sent = await Promise.race([
        ap.outbox.flushOutbox(ledger, s, env).then(
          () => true,
          () => true,
        ),
        Bun.sleep(5000).then(() => false),
      ]);
      lap("deliver", td);
      // a flush still sending keeps the ledger open; the runner's next flush retries what is left
      if (!sent) open = true;
    }
    return out;
  } finally {
    if (!open) ledger?.close();
  }
}

const EXIT_OF: Record<string, number> = { human_needed: 3, unchanged: 4, rolled_back: 5 };

/** Watch release events ride the runner's outbox (production runner only: `eventBlocker`). */
function queueEvent(
  ap: Autopilot,
  ledger: InstanceType<Autopilot["ledger"]["Ledger"]>,
  s: Settings,
  eventRun: string,
  attempt: string,
  name: "release.start" | "release.end",
  props: Record<string, unknown>,
): void {
  if (ap.outbox.eventBlocker(s)) return;
  // the outbox sends a row with its run's product credentials: the id starts with that run's id
  const id = `${eventRun}:${name}:${attempt}`;
  ledger.enqueue(id, "watch-event", {
    items: [
      {
        type: "event",
        uuid: ap.outbox.uuidOf(id),
        name,
        distinct_id: String(props.job ?? "release"),
        ts: new Date().toISOString(),
        environment: "production",
        ...(typeof props.commit === "string" ? { release: props.commit.slice(0, 12) } : {}),
        props: { run_id: eventRun, attempt, product: s.product, ...props },
      },
    ],
  });
}

/** A standalone release is one ledger run (kind adhoc), so the hub sees it and its events leave with it. */
function recordRun(
  ap: Autopilot,
  ledger: InstanceType<Autopilot["ledger"]["Ledger"]>,
  s: Settings,
  runId: string,
  r: RunReport,
  t0: number,
): void {
  const started = Date.now() - Math.round(performance.now() - t0);
  ledger.upsertRun({
    run_id: runId,
    product: s.product,
    job: r.plan.job,
    kind: "adhoc",
    host: s.host,
    model: null,
    status: r.hold ? "failed" : "ok",
    outcome: r.outcome,
    detail: `kit release ${r.plan.level}${r.why ? `: ${r.why}` : ""}`.slice(0, 300),
    started_at: started,
    ended_at: Date.now(),
    timeout_s: r.plan.timeoutS,
    sessions: 0,
    turns: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
    pr_url: null,
    issues: [],
    phases: r.phases,
    summary: `kit release ${r.commit.slice(0, 12)}: ${r.outcome}`,
    action: r.hold ? `product on hold: ${r.why}; kit release reconcile` : "",
    commit: r.commit,
    release: r.outcome === "released" ? r.commit.slice(0, 12) : null,
  });
  ap.outbox.queueRunEvent(ledger, s, ledger.getRun(runId) ?? (null as never));
}

export interface ReconcileOptions {
  root: string;
  dryRun?: boolean;
  clear?: string;
  live?: string;
  /** The commit production serves now (after the lookup): recorded as released, so the next release diffs from it. */
  commit?: string;
}

/**
 * Problems of a `--live` value (pure): every entry is `<target>=<id>`, one id per target. A split id (a canary
 * `a@90+b@10`, `10%`, `split:...`) means traffic is still divided between two versions: the person restores or
 * finishes it first, a hold is never cleared over it.
 */
export function liveProblems(live: string): string[] {
  const problems: string[] = [];
  for (const entry of live.trim().split(/\s+/).filter(Boolean)) {
    const at = entry.indexOf("=");
    const target = at > 0 ? entry.slice(0, at) : "";
    const id = at > 0 ? entry.slice(at + 1) : "";
    if (!target || !id) problems.push(`"${entry}" is not <target>=<id>`);
    else if (/%|^split\b|@\d{1,3}\+|\+[^+]+@\d{1,3}$/i.test(id))
      problems.push(
        `${target} is mid-rollout (${id}): send all its traffic to one version (finish or restore it), then clear`,
      );
  }
  return problems;
}

/**
 * `kit release reconcile`: list the holds with what to look up per target; `--clear <run> --live "<ids>"` closes one
 * after a person matched the live state. Clearing takes the release lock first: the old writer is proven stopped.
 * A split live id refuses (exit 3). `--commit <sha>` records the commit production serves as released (the next
 * release diffs from it); without it the journal's last release stays what it was.
 */
export async function reconcile(o: ReconcileOptions): Promise<{
  code: number;
  why: string;
  holds: { run_id: string; state: string; commit: string; command: string; detail: string; lookup: string }[];
  cleared: string | null;
}> {
  const ap = await autopilot();
  const s = await ap.config.loadSettings(o.root);
  if (!existsSync(join(s.stateDir, "ledger.db"))) return { code: 0, why: "", holds: [], cleared: null };
  const ledger = ap.ledger.Ledger.open(s.stateDir);
  let keepOpen = false;
  try {
    const job = releaseJob(s);
    const lookup = job?.verify?.url
      ? `GET ${job.verify.url} (the live release id), then the provider's current version per target`
      : "the provider's current version per target (the command's own status or list command)";
    const holds = holdsOf(ledger.unsettledReleases(s.product), s.host).map((r) => ({
      run_id: r.run_id,
      state: r.state,
      commit: r.commit_sha,
      command: r.command,
      detail: r.detail,
      lookup,
    }));
    if (!o.clear)
      return { code: holds.length ? 3 : 0, why: holds.length ? `${holds.length} hold(s)` : "", holds, cleared: null };
    const row = ledger.getRelease(o.clear);
    if (!row || row.product !== s.product)
      return { code: 1, why: `no release ${o.clear} of ${s.product}`, holds, cleared: null };
    if (row.state === "closed" || row.state === "reconciled")
      return { code: 0, why: `${o.clear} is already ${row.state}`, holds, cleared: null };
    if (!o.live?.trim())
      return { code: 1, why: '--live "<target>=<id> ..." is required: what is live now', holds, cleared: null };
    const problems = liveProblems(o.live);
    if (problems.length) return { code: 3, why: problems.join("; "), holds, cleared: null };
    // --commit: what production serves, as a full sha of this repo (the next release's diff starts there)
    let commit: string | null = null;
    if (o.commit?.trim()) {
      commit = gitOut(o.root, ["rev-parse", "--verify", "--quiet", `${o.commit.trim()}^{commit}`]);
      if (!commit || !/^[0-9a-f]{40}$/.test(commit))
        return { code: 1, why: `--commit ${o.commit.trim()} is not a commit of this repository`, holds, cleared: null };
    }
    if (writing(row, s.host) || (row.cmd_pid !== null && row.host === s.host && groupAlive(row.cmd_pid)))
      return {
        code: 3,
        why: `the release is still running (pid ${row.pid}, command group ${row.cmd_pid ?? "-"})`,
        holds,
        cleared: null,
      };
    if (o.dryRun)
      return {
        code: 0,
        why: `dry run: would clear ${o.clear} (live ${o.live.trim()}${commit ? `, released ${commit.slice(0, 12)}` : ""})`,
        holds,
        cleared: null,
      };
    const unlock = await ap.trigger.acquireReleaseLock(s, 0, 3 * 3600_000);
    if (!unlock) return { code: 75, why: "a release holds the lock: try again after it", holds, cleared: null };
    try {
      ledger.closeRelease(o.clear, "reconciled", {
        exit_code: null,
        outcome: "reconciled",
        detail: `${row.detail} | reconciled: live ${o.live.trim()}${commit ? ` at ${commit}` : ""}`.slice(0, 2000),
      });
      // A reconciled row never says what is live by itself (the hold's commit may not be): only --commit does.
      if (commit)
        ledger.recordReleased({
          run_id: `${o.clear}.live`,
          product: s.product,
          job: row.job,
          commit_sha: commit,
          host: s.host,
          target: row.target ?? "",
        });
      // The hold's failed run is settled by the same proof (the live ids a person matched): without its `.closed`
      // row the run stays failed in the ledger, the item SLA and the hub until some later run of the job hides it.
      const run = ledger.getRun(o.clear);
      if (run && run.status !== "ok" && !ledger.getRun(`${o.clear}.closed`))
        ap.outbox.closeDecision(
          ledger,
          s,
          o.clear,
          `kit release reconcile: live ${o.live.trim()}${commit ? ` at ${commit.slice(0, 12)}` : ""}`,
        );
    } finally {
      unlock();
    }
    // the hub reads Watch: deliver the closing event now, bounded (the runner's next flush retries what is left)
    if (!ap.outbox.eventBlocker(s)) {
      const sent = await Promise.race([
        ap.outbox.flushOutbox(ledger, s).then(
          () => true,
          () => true,
        ),
        Bun.sleep(5000).then(() => false),
      ]);
      if (!sent) keepOpen = true;
    }
    return { code: 0, why: "", holds: holds.filter((h) => h.run_id !== o.clear), cleared: o.clear };
  } finally {
    if (!keepOpen) ledger.close();
  }
}
