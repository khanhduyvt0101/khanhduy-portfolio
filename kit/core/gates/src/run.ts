import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hasPass, passDirectory, recordPass, sharedPassKey, stepKey, touches } from "./cache.ts";
import { matchesAny } from "./files.ts";
import { gitEnv } from "./git-env.ts";
import { isThinRepo } from "./pin.ts";
import { quoteArg, spawnShell } from "./shell.ts";

/** `extended` holds broad, slow or edge-case suites: never part of a merge or release, run nightly. */
export type GateName = "fast" | "full" | "deploy" | "extended";

export interface ResolvedStep {
  id: string;
  run: string;
  /** Repo-relative directory, "." for the root. */
  cwd: string;
  inputs?: string[];
  /** Repo-relative files or directories the step produces. A cached pass counts only while all of them exist. */
  outputs?: string[];
  /** Capabilities the step needs; the machine must have all of them. */
  host?: string | string[];
  /**
   * Capabilities the step uses without declaring them in `host` (a command or repo script that calls docker): never a
   * reason to skip it, only to place it. An offloaded gate runs it on the calling machine when that machine has them
   * (a build-queue lane may not), and a failure on a machine without them says so.
   */
  wants?: string[];
  timeoutSec?: number;
  /** Full ids of steps of this gate run that must pass first; unset = starts at once, in parallel. */
  after?: string[];
  /** Gate the step was declared in. */
  from: GateName;
  /** Pack the step comes from; unset for the product's own steps. */
  pack?: string;
  /** Set when the step could not be resolved (unknown `{package}`); it is reported as failed without running. */
  invalid?: string;
  /** Set when the product replaced this pack step's command (`gates.steps.<id>.run` in kit.config.ts). */
  replaced?: boolean;
  /**
   * Set when the product dropped the step's capabilities (`gates.steps.<id>.host: null`): its command places its own
   * remote job (a build queue client), or a product step declared `local: true`: an offloaded gate runs it on the
   * calling machine, never inside the job.
   */
  dispatch?: boolean;
  /** The capabilities the pack declared before the product dropped them (`host: null`): the step still needs them. */
  packHost?: string | string[];
}

export interface StepResult {
  id: string;
  status: "ok" | "cached" | "skipped" | "failed";
  seconds: number;
  reason?: string;
  /** Capabilities the machine lacks: the step was skipped, not passed. */
  needs?: string[];
  /** Set when the step ran through `gates.remote` because this machine lacks a capability it needs. */
  via?: "remote";
  /** Trimmed end of the output of a failed step. */
  tail?: string;
  log?: string;
}

export interface GateOptions {
  root: string;
  gate: GateName;
  steps: ResolvedStep[];
  /** Every non-ignored file of the tree. */
  files: string[];
  /** Changed files for affected-only selection, or null to consider every step affected. */
  changed: string[] | null;
  useCache: boolean;
  /** How many directories are checked at the same time. */
  jobs: number;
  /** Capabilities of this machine, or null when it can run every step. */
  hosts: string[] | null;
  /**
   * Optional command template (`gates.remote`) for a step needing a capability this machine lacks: `{needs}` becomes
   * the missing capabilities (comma separated), `{cmd}` the step's command as one quoted argument, `{cwd}` its
   * repo-relative directory, `{id}` its id. Unset: skipped.
   */
  remote?: string;
  /** Seconds added to the timeout of a step that runs through `remote` (queue wait). Default 1800. */
  remoteWaitSec?: number;
  /** Seconds between SIGTERM and SIGKILL of a timed-out step's process group. Default `KILL_GRACE_S`. */
  killGraceSec?: number;
  /** Inspect complete output lines as a remote or self-dispatching step runs. The failure log still gets all output. */
  onRemoteLine?: (step: ResolvedStep, line: string) => void;
  /** Called only for a step that actually starts, not for skips or cache hits. */
  onStepStart?: (step: ResolvedStep) => void;
}

export interface GateOutcome {
  ok: boolean;
  results: StepResult[];
  /** True when a step was skipped for a missing capability: nothing failed, yet not everything was checked. */
  incomplete: boolean;
  /** The missing capabilities, sorted. */
  needs: string[];
}

/** An operating system is a fact of the machine: judged from the real platform when no capability list is given. */
const OS_CAPS: Record<string, string> = { linux: "linux", macos: "darwin", windows: "win32" };

const TAIL_LINES = 30;
const TAIL_CHARS = 3000;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");

/** Last lines of a step's output without colour codes, capped so a failure never floods the reader. */
export function trimTail(output: string): string {
  const lines = output.replace(ANSI, "").replace(/\r/g, "").trimEnd().split("\n");
  const tail = lines.slice(-TAIL_LINES).join("\n");
  return tail.length > TAIL_CHARS ? tail.slice(-TAIL_CHARS) : tail;
}

/** Seconds between the SIGTERM and the SIGKILL of a timed-out step's process group (a remote client cancels its job). */
export const KILL_GRACE_S = 15;
const DRAIN_MS = 2000;

/** Kill a step and everything it started: its own process group on POSIX, the process tree on Windows. */
function killTree(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    Bun.spawnSync(["taskkill", "/pid", String(pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // the group is already gone
  }
}

/** Step process groups still running: a gate stopped from outside (Ctrl-C, a runner timeout) stops them too. */
const live = new Set<number>();
let guarded = false;
function guardExit(): void {
  if (guarded) return;
  guarded = true;
  for (const [sig, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)
    process.once(sig, () => {
      // SIGTERM, not SIGKILL: a remote client gets the chance to cancel its remote job on the way out
      for (const pid of live) killTree(pid, "SIGTERM");
      process.exit(code);
    });
}

/**
 * Steps an affected-only run must run although their own inputs are untouched:
 * - dependents of a step the change touches by its declared inputs (transitive): a step reads what the steps in its
 *   `after` produce, so a changed generator re-checks its consumers;
 * - dependencies an affected step needs that have nothing to do by their inputs but whose declared `outputs` are not
 *   in this tree (generated, ignored files of a fresh checkout or a sandbox copy): they run, because the dependent
 *   reads what they write. Transitive through such dependencies only.
 * Empty when every step is affected anyway.
 */
export function missingOutputDeps(
  steps: ResolvedStep[],
  changed: string[] | null,
  root: string,
  files: string[] = [],
): Set<string> {
  const forced = new Set<string>();
  if (!changed) return forced;
  const byId = new Map(steps.map((step) => [step.id, step]));
  const touched = (step: ResolvedStep) => Boolean(step.inputs?.length) && touches(root, step, files, changed);
  const downstream = new Set(steps.filter(touched).map((step) => step.id));
  for (let grew = true; grew; ) {
    grew = false;
    for (const step of steps)
      if (!downstream.has(step.id) && (step.after ?? []).some((id) => downstream.has(id))) {
        downstream.add(step.id);
        forced.add(step.id);
        grew = true;
      }
  }
  const affected = (step: ResolvedStep) => forced.has(step.id) || touches(root, step, files, changed);
  const visit = (id: string) => {
    const dep = byId.get(id);
    if (!dep || forced.has(id) || !dep.outputs?.length) return;
    if (dep.outputs.every((path) => existsSync(join(root, path)))) return;
    forced.add(id);
    for (const next of dep.after ?? []) visit(next);
  };
  for (const step of steps) if (affected(step)) for (const id of step.after ?? []) visit(id);
  return forced;
}

/** Capabilities a step needs that this machine lacks. */
function missingCaps(options: Pick<GateOptions, "hosts">, step: ResolvedStep): string[] {
  return [step.host ?? []]
    .flat()
    .filter((cap) =>
      options.hosts ? !options.hosts.includes(cap) : cap in OS_CAPS && OS_CAPS[cap] !== process.platform,
    );
}

/**
 * A step whose work runs on the build queue while this machine only waits: sent through `gates.remote`, a pack step
 * the product placed itself (`host: null`), or a build-queue client (`host: "buildq"`). It does not wait for the
 * local steps of its directory (they share no machine), only for the other build-queue steps there.
 */
export function onBuildQueue(options: GateOptions, step: ResolvedStep): boolean {
  if (missingCaps(options, step).length > 0 && Boolean(options.remote)) return true;
  return (step.dispatch === true && step.pack !== undefined) || [step.host ?? []].flat().includes("buildq");
}

/**
 * `bun test kit/core/<module>/contract.test.ts` in a thin-vendored repo without that file: the pinned revision's
 * contract test, run through the repo's launcher (`kit/core/config/bin/contract.ts` resolves the pin on whatever host
 * runs the step). Any other command, or a repo with the file, is unchanged.
 */
export function pinnedContract(root: string, cmd: string): string {
  const m = /^bun test (?:\.\/)?(kit\/core\/[a-z0-9][a-z0-9/-]*\/contract\.test\.ts)$/.exec(cmd.trim());
  if (!m || existsSync(join(root, m[1] as string)) || !isThinRepo(root)) return cmd;
  return `bun kit/core/config/bin/kit.ts kit/core/config/bin/contract.ts ${m[1]}`;
}

/** The step's command with `{changed}` filled in; null when it has no relevant changed file. */
function commandOf(options: Pick<GateOptions, "root" | "files" | "changed">, step: ResolvedStep): string | null {
  if (!step.run.includes("{changed}")) return pinnedContract(options.root, step.run);
  const { root, changed } = options;
  const pool = (changed ?? options.files).filter((f) => existsSync(join(root, f)));
  const relevant = step.inputs?.length ? pool.filter((f) => matchesAny(f, step.inputs ?? [])) : pool;
  if (relevant.length === 0) return null;
  return step.run.replaceAll("{changed}", relevant.map((f) => quoteArg(f)).join(" "));
}

/** A step without inputs always runs, except in the deploy gate for steps the full gate already passed on this tree. */
const cacheable = (gate: GateName, step: ResolvedStep) =>
  Boolean(step.inputs?.length) || (gate === "deploy" && step.from === "full");

type KeyOptions = Pick<GateOptions, "root" | "gate" | "files" | "changed">;

/**
 * Pass key of a step run on this tree without `gates.remote`, as a run here would record it. Null for a step another
 * machine's pass must not stand for: `{changed}` (that machine picks its own files) and declared `outputs` (they stay
 * there; an older build here would pass as this one).
 */
export function passKey(options: KeyOptions, step: ResolvedStep): string | null {
  if (step.invalid || step.run.includes("{changed}") || step.outputs?.length) return null;
  return stepKey(
    options.root,
    { run: pinnedContract(options.root, step.run), cwd: step.cwd, inputs: step.inputs },
    options.files,
  );
}

/**
 * Ids of the steps this machine already passed on this tree and can run (their outputs present, every capability
 * here): a run here would be a cache hit.
 */
export function cachedSteps(options: KeyOptions & Pick<GateOptions, "hosts">, steps: ResolvedStep[]): string[] {
  const dir = passDirectory(options.root);
  return steps
    .filter((step) => {
      const command = step.invalid ? null : commandOf(options, step);
      if (command === null || !cacheable(options.gate, step) || missingCaps(options, step).length) return false;
      const key = stepKey(options.root, { run: command, cwd: step.cwd, inputs: step.inputs }, options.files);
      const produced = (step.outputs ?? []).every((path) => existsSync(join(options.root, path)));
      return produced && hasPass(options.root, key, dir);
    })
    .map((step) => step.id);
}

/** Record passes another machine proved for this tree (keys taken before the tree was sent there). */
export function recordPasses(
  root: string,
  gate: GateName,
  passes: { id: string; key: string; seconds: number }[],
): void {
  const dir = passDirectory(root);
  for (const pass of passes) recordPass(root, pass.key, { step: pass.id, gate, seconds: pass.seconds }, dir);
}

/** Set by `stopSteps`: no further step starts in this process. */
let stopping = false;

/**
 * Stop the gate run: no further step starts, every running one gets SIGTERM (a remote client cancels its job), then
 * SIGKILL after the grace.
 */
export function stopSteps(graceSec = KILL_GRACE_S): void {
  stopping = true;
  const running = [...live];
  for (const pid of running) killTree(pid, "SIGTERM");
  setTimeout(() => {
    for (const pid of running) if (live.has(pid)) killTree(pid, "SIGKILL");
  }, graceSec * 1000).unref();
}

async function runStep(
  options: GateOptions,
  step: ResolvedStep,
  passDir: string,
  forced: Set<string> = new Set(),
): Promise<StepResult> {
  const { root, gate, changed } = options;
  const done = (status: StepResult["status"], reason?: string): StepResult => ({
    id: step.id,
    status,
    seconds: 0,
    ...(reason ? { reason } : {}),
  });
  if (step.invalid) return { ...done("failed", step.invalid), tail: step.invalid };
  if (stopping) return { ...done("failed", "stopped"), tail: "stopped" };
  const missing = missingCaps(options, step);
  const remote = missing.length > 0 && Boolean(options.remote);
  // an unaffected step needs no machine at all: a missing capability makes a run incomplete only for steps it must run
  if (changed && step.inputs?.length && !forced.has(step.id) && !touches(root, step, options.files, changed))
    return done("skipped", "unaffected");
  if (missing.length && !remote) return { ...done("skipped", `needs host: ${missing.join(", ")}`), needs: missing };

  let command = commandOf(options, step);
  if (command === null) return done("skipped", "no changed files");
  // Remote: the rewritten command is the cache key, so only a remote exit 0 counts as this step's pass.
  if (remote)
    command = (options.remote ?? "")
      .replaceAll("{needs}", missing.join(","))
      .replaceAll("{id}", quoteArg(step.id))
      .replaceAll("{cwd}", quoteArg(step.cwd || "."))
      .replaceAll("{cmd}", quoteArg(command));
  const via = remote ? { via: "remote" as const } : {};

  const key = stepKey(root, { run: command, cwd: step.cwd, inputs: step.inputs }, options.files);
  // Restore-or-rerun: the cache holds the pass, not the artifact, so a missing output means the step runs again.
  const produced = (step.outputs ?? []).every((path) => existsSync(join(root, path)));
  if (options.useCache && cacheable(gate, step) && produced && hasPass(root, key, passDir)) return done("cached");
  // a pure Kit module test another product proved on the same module files (fleet sync only)
  const shared = remote ? null : sharedPassKey(root, { ...step, run: command }, options.files);
  if (options.useCache && cacheable(gate, step) && shared && sharedPass(root, shared)) {
    recordPass(root, key, { step: step.id, gate, seconds: 0, proof: { shared: shared.key } }, passDir);
    return done("cached", "shared");
  }

  options.onStepStart?.(step);
  const started = performance.now();
  // Its own process group: a timeout must reach the whole tree. Killing only the shell left the remote client (and
  // its job) running, and the client kept the output pipe open, so the gate hung until the remote job ended.
  // Capture the shell's stderr, not just the last command (`install && check 2>&1` loses install errors).
  const child = spawnShell(command, {
    captureStderr: true,
    cwd: join(root, step.cwd),
    // steps check the tree (its vendored Kit included), never under the dispatcher's pin of the runner's own code.
    // KIT_GATE_STEP: parallel steps of one tree share node_modules; a tool with an on-disk cache there keys it by step
    // (vitest `fsModuleCachePath`), else one run prunes what another reads (ENOENT .vitest-cache/<hash>).
    env: gitEnv({ KIT_GATE: gate, KIT_GATE_STEP: step.id, NO_COLOR: "1", FORCE_COLOR: "0", KIT_PIN: "", KIT_HOME: "" }),
    detached: process.platform !== "win32",
  });
  live.add(child.pid);
  guardExit();
  // A remote step also waits for the remote runner (queue): its own timeout is sized for running only.
  const timeoutMs = ((step.timeoutSec ?? 1800) + (remote ? (options.remoteWaitSec ?? 1800) : 0)) * 1000;
  const graceMs = (options.killGraceSec ?? KILL_GRACE_S) * 1000;
  let timedOut = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  // Timeout: SIGTERM to the group first, so a remote client can cancel its remote job (build-run does), then SIGKILL.
  const stopped = new Promise<void>((resolve) => {
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killTree(child.pid, "SIGTERM");
        timers.push(
          setTimeout(() => {
            killTree(child.pid, "SIGKILL");
            resolve();
          }, graceMs),
        );
      }, timeoutMs),
    );
  });
  const chunks: string[] = [];
  const onLine = remote || step.dispatch ? options.onRemoteLine : undefined;
  // Keep the live line buffer bounded even if a step writes a large blob without newlines.
  const maxLine = 4096;
  const drain = async (stream: ReadableStream<Uint8Array<ArrayBuffer>>) => {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const part of stream) {
      const text = decoder.decode(part, { stream: true });
      chunks.push(text);
      if (!onLine) continue;
      const lines = text.split("\n");
      const last = lines.pop() ?? "";
      for (const line of lines) {
        if (pending.length + line.length <= maxLine) onLine(step, (pending + line).replace(/\r$/, ""));
        pending = "";
      }
      pending += last.slice(0, maxLine + 1 - pending.length);
    }
    chunks.push(decoder.decode());
  };
  const drained = Promise.all([child.stdout, child.stderr].map((stream) => stream && drain(stream).catch(() => {})));
  let exitCode = await Promise.race([child.exited, stopped.then(() => null)]);
  // Timed out: the rest of the group (a remote client cancelling its job) gets the grace to end and close the pipe.
  if (timedOut) await Promise.race([drained, stopped]);
  // after a SIGKILL of the group the shell is gone at once; a process that left the group is not waited for
  if (exitCode === null) exitCode = await Promise.race([child.exited, Bun.sleep(DRAIN_MS).then(() => 137)]);
  // A background process that kept the pipe open must not keep the gate waiting: read what is there and go on.
  await Promise.race([drained, Bun.sleep(DRAIN_MS)]);
  if (timedOut) killTree(child.pid, "SIGKILL");
  live.delete(child.pid);
  for (const timer of timers) clearTimeout(timer);
  const output = chunks.join("");
  const seconds = Math.round((performance.now() - started) / 100) / 10;

  if (exitCode === 0 && !timedOut) {
    recordPass(root, key, { step: step.id, gate, seconds }, passDir);
    if (shared)
      try {
        recordPass(root, shared.key, { step: step.id, gate, seconds }, shared.dir);
      } catch {}
    return { id: step.id, status: "ok", seconds, ...via };
  }
  const logDir = join(root, ".kit", "cache", "logs");
  mkdirSync(logDir, { recursive: true });
  // Reported path, same on every OS (forward slashes).
  const log = `.kit/cache/logs/${gate}-${step.id.replace(/[^A-Za-z0-9._-]/g, "_")}.log`;
  writeFileSync(join(root, log), output);
  const reason = timedOut ? `timed out after ${step.timeoutSec ?? 1800}s` : `exit ${exitCode}`;
  return { id: step.id, status: "failed", seconds, reason, ...via, tail: trimTail(output) || reason, log };
}

function sharedPass(root: string, shared: { dir: string; key: string }): boolean {
  try {
    return hasPass(root, shared.key, shared.dir);
  } catch {
    return false;
  }
}

/** A dependency with nothing to do in an affected-only run: its last pass still holds, so it never blocks. */
const NOTHING_TO_DO = new Set(["unaffected", "no changed files"]);

/** A dependency result that holds back the steps ordered after it: failed, or skipped for any other reason. */
function blocks(dep: StepResult): boolean {
  if (dep.status === "ok" || dep.status === "cached") return false;
  return !(dep.status === "skipped" && !dep.needs && NOTHING_TO_DO.has(dep.reason ?? ""));
}

/**
 * Runs the steps as a dependency graph: a step starts as soon as every step it names in `after` has a result in this
 * run (not when a whole earlier group is done); steps without `after` start at once. Steps sharing a cwd run one at a
 * time, the first ready one in declared order next; at most `jobs` directories run local steps at once. Build-queue
 * steps (`onBuildQueue`) of a directory are a line of their own, outside the `jobs` limit: this machine only waits for
 * them, so they run beside its local steps (the build queue sizes and places them). A step whose dependency did not
 * pass (ok or cached) is skipped with the reason, except a dependency with nothing to do in an affected-only run
 * (`unaffected`, `no changed files`): its last pass still holds, so the step decides for itself whether it is
 * affected. A dependency that is not a step of this run, or a cycle, fails the step. Results keep the declared order.
 */
export async function runGate(options: GateOptions): Promise<GateOutcome> {
  stopping = false;
  const passDir = passDirectory(options.root);
  const forced = missingOutputDeps(options.steps, options.changed, options.root, options.files);
  const byId = new Map<string, StepResult>();
  const ids = new Set(options.steps.map((step) => step.id));
  const failNow = (step: ResolvedStep, reason: string) =>
    byId.set(step.id, { id: step.id, status: "failed", seconds: 0, reason, tail: reason });
  let pending: ResolvedStep[] = [];
  for (const step of options.steps) {
    const unknown = (step.after ?? []).filter((id) => !ids.has(id));
    if (unknown.length) failNow(step, `after: ${unknown.join(", ")} is not a step of this gate`);
    else pending.push(step);
  }
  const lineOf = (step: ResolvedStep) => `${onBuildQueue(options, step) ? "queue" : "local"}:${step.cwd}`;
  const busy = new Set<string>();
  const running = new Set<Promise<void>>();
  const maxLocal = Math.max(1, options.jobs);
  let localBusy = 0;
  for (;;) {
    for (let changed = true; changed; ) {
      changed = false;
      for (const step of pending) {
        const blocker = (step.after ?? []).map((id) => byId.get(id)).find((dep) => dep && blocks(dep));
        if (!blocker) continue;
        byId.set(step.id, {
          id: step.id,
          status: "skipped",
          seconds: 0,
          reason: `after ${blocker.id}: ${blocker.status}`,
          // a dependency skipped for a missing capability leaves this step unchecked too (incomplete, --strict)
          ...(blocker.needs ? { needs: blocker.needs } : {}),
        });
        changed = true;
      }
      pending = pending.filter((step) => !byId.has(step.id));
    }
    const started = new Set<ResolvedStep>();
    for (const step of pending) {
      if (!(step.after ?? []).every((id) => byId.has(id))) continue;
      const line = lineOf(step);
      const local = line.startsWith("local:");
      if (busy.has(line) || (local && localBusy >= maxLocal)) continue;
      busy.add(line);
      if (local) localBusy++;
      started.add(step);
      const run: Promise<void> = runStep(options, step, passDir, forced).then((result) => {
        byId.set(step.id, result);
        busy.delete(line);
        if (local) localBusy--;
        running.delete(run);
      });
      running.add(run);
    }
    pending = pending.filter((step) => !started.has(step));
    // nothing runs and nothing could start: what is left waits on itself (a cycle)
    if (!running.size) break;
    await Promise.race(running);
  }
  for (const step of pending) failNow(step, `after: cycle among ${step.after?.join(", ")}`);
  const results = options.steps.flatMap((step) => byId.get(step.id) ?? []);
  const needs = [...new Set(results.flatMap((r) => r.needs ?? []))].sort();
  return { ok: results.every((r) => r.status !== "failed"), results, incomplete: needs.length > 0, needs };
}

/** `passed, incomplete (2 steps need: simulator)`: a gate with skipped capabilities never reads as a plain pass. */
export function verdict(outcome: GateOutcome): string {
  if (!outcome.ok) return "failed";
  const steps = outcome.results.filter((r) => r.needs?.length).length;
  return outcome.incomplete
    ? `passed, incomplete (${steps} step${steps === 1 ? "" : "s"} need: ${outcome.needs.join(", ")})`
    : "passed";
}

/**
 * Steps skipped for a missing capability that a strict run must not accept. Without `platforms`: all of them. With
 * `platforms` (the packs being released): those packs' steps and the product's own; other packs stay incomplete only.
 */
export function unproven(steps: ResolvedStep[], results: StepResult[], platforms?: string[]): StepResult[] {
  const packOf = new Map(steps.map((step) => [step.id, step.pack]));
  return results.filter((r) => {
    const pack = packOf.get(r.id);
    return r.needs?.length && (!platforms?.length || pack === undefined || platforms.includes(pack));
  });
}

/**
 * Capabilities this run was placed for: the build-queue job's own (`BUILDQ_CAPS`, which the queue agent sets from
 * the job's `--cap` list; version suffixes such as `node>=24` dropped) plus `KIT_GATE_REQUIRE_CAPS`.
 */
export function placedCaps(env: Record<string, string | undefined> = process.env): string[] {
  const list = `${env.BUILDQ_CAPS ?? ""},${env.KIT_GATE_REQUIRE_CAPS ?? ""}`;
  return [
    ...new Set(
      list
        .split(/[,\s]+/)
        .map((cap) => cap.replace(/[<>=].*$/, "").trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Required steps that did not run: skipped for a capability this run was placed for (`placedCaps`). The placement
 * and this machine disagree (a queue lane lists `chrome` but has no Chromium that loads an extension), so the step
 * the caller asked for was never checked: a failed gate, never "passed, incomplete".
 */
export function skippedRequired(
  results: StepResult[],
  env: Record<string, string | undefined> = process.env,
): StepResult[] {
  const placed = new Set(placedCaps(env));
  if (!placed.size) return [];
  return results.filter((r) => r.status === "skipped" && r.needs?.some((cap) => placed.has(cap)));
}

/** One line per step; a failed step is followed by its trimmed output. */
export function formatResults(results: StepResult[]): string[] {
  const lines: string[] = [];
  for (const r of results) {
    const label = { ok: "ok  ", cached: "hit ", skipped: "skip", failed: "FAIL" }[r.status];
    const detail = r.status === "ok" ? `${r.seconds}s` : r.status === "cached" ? "cached" : (r.reason ?? "");
    lines.push(`${label} ${r.id}  ${detail}${r.via ? ` (${r.via})` : ""}`.trimEnd());
    if (r.status === "failed" && r.tail) lines.push(r.tail, r.log ? `(full log: ${r.log})` : "");
  }
  return lines.filter((line) => line !== "");
}
