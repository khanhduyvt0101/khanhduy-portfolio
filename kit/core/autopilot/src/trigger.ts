/**
 * Event trigger of the urgent job (`docs/standards/autopilot.md` rule 14): an urgent watch issue starts the fix at
 * once instead of at the next scheduled tick. Every start path (the `listen` feed, `trigger` from any other push, the
 * scheduled safety net through `runJob`) goes through the same guard, so many events of one incident start one run:
 *
 *   kill switch   `<state>/PAUSED` (every product of the machine) or `<state>/PAUSED.<product>`;
 *                 `<state>/QUOTA` (written by a run whose agent stopped on model quota) holds starts the same way
 *   one run       lock `<state>/locks/<product>.<job>.pid`, held by `runJob` for the whole run
 *   dedupe        the same issue is not started again for `dedupeHours`
 *   cooldown      one start per product per `cooldownMin`; later events are kept as `pending` and re-checked with
 *                 the zero-token precheck when the cooldown is over (the next issue of the incident, if still open)
 *   rate          `maxPerHour` starts per product, `maxConcurrent` triggered runs per machine (counted together
 *                 with the machine's agent-session leases, capped by `maxAgentRuns` as well)
 *
 * Quiet hours never hold a fix: they hold messages only (`reporting.md`). No tokens are spent here.
 */
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { reportNoStart } from "./report.ts";
import type { Settings } from "./types.ts";
import { precheckToken, urgentPrecheck } from "./urgent-precheck.ts";

export type Reason =
  | "start"
  | "off"
  | "paused"
  | "quota"
  | "running"
  | "duplicate"
  | "cooldown"
  | "rate_limited"
  | "busy";
export interface Decision {
  start: boolean;
  reason: Reason;
  issue: string | null;
  pid?: number;
}
export interface TriggerState {
  starts: number[];
  issues: Record<string, number>;
  pending: boolean;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
const holder = (path: string): number | null => {
  const pid = Number.parseInt(existsSync(path) ? readFileSync(path, "utf8") : "", 10);
  return pid > 0 && alive(pid) ? pid : null;
};

/** The pause file in force, if any. Checked by every start path and by `runJob`. */
export function pausedBy(s: Settings): string | null {
  for (const f of ["PAUSED", `PAUSED.${s.product}`]) if (existsSync(join(s.stateDir, f))) return join(s.stateDir, f);
  return null;
}

/** Until when this machine starts no agent session because the model quota ran out (0 = not paused). */
export function quotaPausedUntil(s: Settings, now = Date.now()): number {
  const file = join(s.stateDir, "QUOTA");
  const until = Number(existsSync(file) ? readFileSync(file, "utf8") : 0) || 0;
  return until > now ? until : 0;
}

export const lockPath = (s: Settings, job: string) => join(s.stateDir, "locks", `${s.product}.${job}.pid`);

/**
 * One run per product job: exclusive create; returns the release. A lock is taken over when its process is gone
 * or when it is older than `maxAgeMs` (the holder is past its own hard time limit: hung, or its pid was reused after
 * a host restart). Takeover renames the old file away first, so two starters cannot both take it.
 */
export function acquireLock(s: Settings, job: string, pid = process.pid, maxAgeMs = Infinity): (() => void) | null {
  mkdirSync(join(s.stateDir, "locks"), { recursive: true });
  return takeFile(lockPath(s, job), pid, `${pid} ${Date.now()}`, (path) => {
    // The file is written once, at the start of the run: its mtime is the run's start (any lock format).
    const since = existsSync(path) ? statSync(path).mtimeMs : 0;
    return holder(path) !== null && Date.now() - since <= maxAgeMs;
  });
}

/** Lock name of the product-wide release (job ids are `[a-z0-9-]`, so it never names a job). */
export const RELEASE_LOCK = "_release";
export function releaseWaitS(): number {
  const seconds = Number(process.env.KIT_AUTOPILOT_RELEASE_WAIT_S ?? 1800);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : 1800;
}

/**
 * One release of a product at a time (deploy + verify), whichever job or person runs it: waits up to `waitMs` for
 * the holder, then gives up (null). A holder past `maxAgeMs` (hung) or gone is taken over, like the job lock.
 */
export async function acquireReleaseLock(
  s: Settings,
  waitMs: number,
  maxAgeMs: number,
  pid = process.pid,
): Promise<(() => void) | null> {
  const end = Date.now() + waitMs;
  for (;;) {
    const got = acquireLock(s, RELEASE_LOCK, pid, maxAgeMs);
    if (got || Date.now() >= end) return got;
    await Bun.sleep(Math.max(50, Math.min(2000, end - Date.now())));
  }
}

const leaseDir = (s: Settings) => join(s.stateDir, "leases");
/** A lease is `<pid> <until>`: live while its process runs and its own limit has not passed. */
const leaseLive = (path: string, now = Date.now()) =>
  holder(path) !== null && Number((existsSync(path) ? readFileSync(path, "utf8") : "").split(" ")[1] ?? 0) > now;

/**
 * One of `maxAgentRuns` machine-wide agent-session leases (`<state>/leases/<n>.pid` = `<pid> <until> <product>`, all
 * products and start paths), held until `release()` or `holdMs` (the run's hard limit) has passed. Null when all are
 * taken by live runs, or when this product already holds its share (`agentShare`). Every product tries every lease
 * of the host: a product with a smaller own number no longer sees only the low leases (it ended `busy` while the
 * leases above them were free).
 */
export function acquireLease(s: Settings, holdMs: number, pid = process.pid): (() => void) | null {
  mkdirSync(leaseDir(s), { recursive: true });
  if (productLeases(s) >= s.agentShare) return null;
  for (let n = 0; n < s.maxAgentRuns; n++) {
    const got = takeFile(join(leaseDir(s), `${n}.pid`), pid, `${pid} ${Date.now() + holdMs} ${s.product}`, (p) =>
      leaseLive(p),
    );
    if (!got) continue;
    // Two starts of the product may both have counted below the share: the later one gives its lease back.
    if (productLeases(s) > s.agentShare) {
      got();
      return null;
    }
    return got;
  }
  return null;
}

/** Live leases held by this product's runs (leases written before the product field count for the machine only). */
export function productLeases(s: Settings): number {
  if (!existsSync(leaseDir(s))) return 0;
  return readdirSync(leaseDir(s)).filter((f) => {
    const path = join(leaseDir(s), f);
    if (!f.endsWith(".pid") || !leaseLive(path)) return false;
    return (existsSync(path) ? readFileSync(path, "utf8") : "").trim().split(" ")[2] === s.product;
  }).length;
}

/** Live leases of this machine (the urgent trigger counts them with its own triggered runs). */
export function liveLeases(s: Settings): number {
  if (!existsSync(leaseDir(s))) return 0;
  return readdirSync(leaseDir(s)).filter((f) => f.endsWith(".pid") && leaseLive(join(leaseDir(s), f))).length;
}

/** Exclusive create of `path`; a file whose holder is not `live` any more is renamed away and taken over. */
function takeFile(path: string, pid: number, content: string, live: (path: string) => boolean): (() => void) | null {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(path, "wx");
      writeFileSync(fd, content);
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null;
      const seen = existsSync(path) ? readFileSync(path, "utf8") : "";
      if (live(path)) return null;
      const aside = `${path}.${pid}.stale`;
      try {
        renameSync(path, aside);
        // Between the read and the rename another starter may have taken it over: give its fresh lock back.
        if (readFileSync(aside, "utf8") !== seen) {
          linkSync(aside, path);
          rmSync(aside, { force: true });
          return null;
        }
        rmSync(aside, { force: true });
      } catch {
        // another starter took it over first: the next exclusive create decides
      }
    }
  }
  return null;
}

const dir = (s: Settings) => join(s.stateDir, "trigger");
const statePath = (s: Settings) => join(dir(s), `${s.product}.json`);
const startedPath = (s: Settings, product = s.product) => join(dir(s), "started", `${product}.pid`);

export function loadState(s: Settings): TriggerState {
  try {
    return { starts: [], issues: {}, pending: false, ...JSON.parse(readFileSync(statePath(s), "utf8")) };
  } catch {
    return { starts: [], issues: {}, pending: false };
  }
}
function saveState(s: Settings, st: TriggerState): void {
  mkdirSync(dir(s), { recursive: true });
  writeFileSync(`${statePath(s)}.tmp`, JSON.stringify(st));
  renameSync(`${statePath(s)}.tmp`, statePath(s));
}

/** Triggered runs of every product of this machine that are still alive. */
function liveStarted(s: Settings): number {
  const d = join(dir(s), "started");
  if (!existsSync(d)) return 0;
  return readdirSync(d).filter((f) => f.endsWith(".pid") && holder(join(d, f)) !== null).length;
}

/** Pure: what one event does, given the state and the facts. */
export function decide(
  st: TriggerState,
  e: { issue: string | null; now: number },
  p: NonNullable<Settings["trigger"]>,
  f: { paused: boolean; running: boolean; concurrent: number },
): Reason {
  if (f.paused) return "paused";
  if (f.running) return "running";
  const seen = e.issue ? st.issues[e.issue] : undefined;
  if (seen !== undefined && e.now - seen < p.dedupeHours * 3600_000) return "duplicate";
  const last = Math.max(0, ...st.starts);
  if (e.now - last < p.cooldownMin * 60_000) return "cooldown";
  if (st.starts.filter((t) => e.now - t < 3600_000).length >= p.maxPerHour) return "rate_limited";
  if (f.concurrent >= p.maxConcurrent) return "busy";
  return "start";
}

export interface TriggerOptions {
  issue?: string | null;
  /** watch project of the issue (one of `trigger.projects`); the run claims it there. Default: the product's own. */
  project?: string;
  dryRun?: boolean;
  now?: number;
  /** Starts the run and returns its pid (tests pass a fake). */
  start?: (args: string[], log: string) => number;
}

/**
 * The command of a started run. A listener lives for days: the host env files it was started with
 * (`KIT_ENV_FILES`, colon-separated, exported by the host's unit) are read again for every run, so a fixed wrapper
 * path, git identity or token reaches the next run instead of the values the listener started with (a deploy kept
 * calling a deleted wrapper and a push went to the wrong git host until the listener was restarted).
 */
export function runCommand(s: Settings, args: string[], env: Record<string, string | undefined>): string[] {
  // A pinned listener (started by `kit-release exec`) starts each run through the same launcher, which reads the
  // product's pin again: a pin moved since the listener started takes effect at the next run, a missing one stops it.
  const launcher = env.KIT_PIN ? env.KIT_RELEASE_LAUNCHER : undefined;
  const main = launcher
    ? [launcher, "exec", "--repo", s.repoDir, "--", ...args]
    : ["bun", join(s.moduleDir, "src", "main.ts"), ...args];
  const files = (env.KIT_ENV_FILES ?? "").split(":").filter(Boolean);
  if (!files.length) return main;
  const q = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
  const reload = files.map((f) => `if [ -r ${q(f)} ]; then . ${q(f)}; fi`).join("; ");
  return ["bash", "-c", `set -a; ${reload}; set +a; exec "$@"`, "kit-run", ...main];
}

function startRun(s: Settings, args: string[], log: string): number {
  const out = openSync(log, "a");
  const [cmd, ...rest] = runCommand(s, args, process.env);
  const child = spawn(cmd as string, rest, {
    cwd: s.repoDir,
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env },
  });
  child.unref();
  closeSync(out);
  return child.pid ?? 0;
}

/** One event: decide, record, start the job detached. Never waits for the run. */
export function trigger(s: Settings, o: TriggerOptions = {}): Decision {
  const issue = o.issue?.trim().toUpperCase() || null;
  const p = s.trigger;
  if (!p) return { start: false, reason: "off", issue };
  const now = o.now ?? Date.now();
  mkdirSync(join(dir(s), "started"), { recursive: true });
  const st = loadState(s);
  st.starts = st.starts.filter((t) => now - t < 3600_000);
  for (const [k, t] of Object.entries(st.issues)) if (now - t >= p.dedupeHours * 3600_000) delete st.issues[k];
  const running = holder(lockPath(s, p.job)) !== null || holder(startedPath(s)) !== null;
  // Triggered runs per machine and agent sessions per machine are one limit: the smaller cap, the larger count.
  const cap = { ...p, maxConcurrent: Math.min(p.maxConcurrent, s.maxAgentRuns) };
  let reason = decide(st, { issue, now }, cap, {
    paused: !!pausedBy(s) || quotaPausedUntil(s, now) > 0,
    running,
    concurrent: Math.max(liveStarted(s), liveLeases(s)),
  });
  if (reason === "paused" && !pausedBy(s)) reason = "quota";
  const d: Decision = { start: reason === "start", reason, issue };
  if (d.start) {
    st.starts.push(now);
    if (issue) st.issues[issue] = now;
    st.pending = false;
    const args = [
      "run",
      p.job,
      "--repo",
      s.repoDir,
      ...(issue ? ["--issue", issue] : []),
      ...(o.project && o.project !== s.watch.project ? ["--watch-project", o.project] : []),
      ...(o.dryRun ? ["--dry-run"] : []),
    ];
    d.pid = (o.start ?? ((a, l) => startRun(s, a, l)))(args, join(dir(s), `${s.product}.log`));
    writeFileSync(startedPath(s), String(d.pid));
  } else if (["running", "cooldown", "rate_limited", "busy"].includes(reason)) st.pending = true;
  saveState(s, st);
  const line = `${new Date(now).toISOString()} ${s.product} ${issue ?? "-"} ${reason}${d.pid ? ` pid ${d.pid}` : ""}\n`;
  writeFileSync(join(dir(s), `${s.product}.log`), line, { flag: "a" });
  return d;
}

/** Zero-token look at watch: start the job when an unclaimed urgent issue waits (lost events, pending cooldowns). */
export async function catchUp(s: Settings, o: TriggerOptions = {}, env = process.env): Promise<Decision | null> {
  // The oldest urgent issue may be one this host already started (dedupe): take the first one not started within
  // `dedupeHours`, so a newer urgent issue waiting behind it (in this or another followed project) is not held back.
  const st = loadState(s);
  const hours = s.trigger?.dedupeHours ?? 0;
  const now = o.now ?? Date.now();
  let first: { project: string; issue: string | null } | null = null;
  for (const project of o.project ? [o.project] : (s.trigger?.projects ?? [s.watch.project])) {
    const r = await urgentPrecheck({ ...s.watch, project, token: precheckToken(s, env) }, []);
    if (r.code !== 0) continue;
    const fresh = (r.issues ?? []).find((id) => {
      const at = st.issues[id.trim().toUpperCase()]; // state keys are upper case, as `trigger` writes them
      return !(at !== undefined && now - at < hours * 3600_000);
    });
    if (fresh) return trigger(s, { ...o, project, issue: fresh });
    first ??= { project, issue: r.issue ?? null };
  }
  return first ? trigger(s, { ...o, ...first }) : null;
}

/**
 * Programs the agent command and the command sinks start, not found on `env.PATH`. A host service often starts with
 * a bare PATH: `listen` fails at start (the host shows it) instead of on the first urgent issue.
 */
export function missingCommands(s: Settings, env: Record<string, string | undefined> = process.env): string[] {
  const cmds = [s.agent.command, ...s.report.sinks.map((k) => (k.type === "command" ? k.run : null))];
  const bins = cmds
    .map((c) => c?.trim().match(/^(?:\w+=\S*\s+)*([^\s{}'"$;|&]+)/)?.[1])
    .filter((b) => b && b !== "exec");
  return [...new Set(bins as string[])].filter((b) => !Bun.which(b, { PATH: env.PATH ?? "" }));
}

/**
 * Follow watch's urgent feed (`GET /v1/stream?urgent=1`, outbound, the product's read token) and trigger on every
 * `urgent` event. A catch-up check runs on each (re)connect and once a minute while an event is pending.
 * Reconnects with back-off 3 s doubling to 60 s; a silent stream (no ping for 30 s) is reopened.
 */
/** Newest change (ms) of what a listener was started from: its own Kit code and the host env files (`KIT_ENV_FILES`). */
export function startedFromMtime(s: Settings, env: Record<string, string | undefined>): number {
  const src = join(s.moduleDir, "src");
  const files = [
    ...(env.KIT_ENV_FILES ?? "").split(":").filter(Boolean),
    ...(existsSync(src) ? readdirSync(src).map((n) => join(src, n)) : []),
    // pinned: the product's pin (an installed revision never changes; a moved pin restarts onto the new one)
    ...(env.KIT_PIN ? [join(s.repoDir, ".kit", "manifest.json")] : []),
  ];
  let newest = 0;
  for (const f of files)
    try {
      newest = Math.max(newest, statSync(f).mtimeMs);
    } catch {}
  return newest;
}

/**
 * A listener lives for days and keeps the Kit code and env it was started with; the nightly Kit sync and env fixes do
 * not reach it. True when either changed since `since` and no run of this product's job is alive (its runs share the
 * listener's service, so restarting would stop them): the listener then exits and its service manager starts it again.
 */
export function listenerStale(s: Settings, env: Record<string, string | undefined>, since: number): boolean {
  if (!s.trigger || startedFromMtime(s, env) <= since) return false;
  return holder(lockPath(s, s.trigger.job)) === null && holder(startedPath(s)) === null;
}

export async function listen(
  s: Settings,
  o: { dryRun?: boolean; signal?: AbortSignal; log?: (line: string) => void; onStale?: () => void } = {},
  env = process.env,
): Promise<void> {
  const log = o.log ?? ((l: string) => console.log(l));
  const since = startedFromMtime(s, env);
  const base = s.watch.url?.replace(/\/+$/, "");
  const token = precheckToken(s, env);
  if (!s.trigger) throw new Error("autopilot.trigger is not set in kit.config.ts");
  if (!base || !token) throw new Error("watch url or read token not set");
  const missing = missingCommands(s, env);
  if (missing.length)
    throw new Error(`not on PATH of this service: ${missing.join(", ")} (set PATH in the host's unit)`);
  const say = (d: Decision | null, why: string) => {
    if (!d) return;
    log(`${why}: ${d.issue ?? "-"} ${d.reason}`);
    // Held by the guard (pause, quota, caps): the owner hears it once per incident; a started run reports itself.
    if (!o.dryRun) reportNoStart(s, d).catch((e) => log(`report: ${e}`));
  };
  const pendingTimer = setInterval(() => {
    if (listenerStale(s, env, since)) {
      log("restart: the Kit code or a host env file changed since this listener started");
      (o.onStale ?? (() => process.exit(0)))();
      return;
    }
    if (loadState(s).pending)
      catchUp(s, o, env).then(
        (d) => say(d, "pending"),
        (e) => log(`catch-up: ${e}`),
      );
  }, 60_000);
  try {
    // One outbound stream per followed project (a platform follows each hosted service's project).
    await Promise.all((s.trigger.projects ?? [s.watch.project]).map((project) => follow(project)));
  } finally {
    clearInterval(pendingTimer);
  }

  async function follow(project: string): Promise<void> {
    const url = `${base}/v1/stream?urgent=1&project=${encodeURIComponent(project)}`;
    let wait = 3000;
    while (!o.signal?.aborted) {
      const ac = new AbortController();
      const stop = () => ac.abort();
      o.signal?.addEventListener("abort", stop);
      let idle: ReturnType<typeof setTimeout> | undefined;
      const kick = () => {
        clearTimeout(idle);
        idle = setTimeout(stop, 30_000);
      };
      try {
        const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
        if (!res.ok || !res.body) throw new Error(`watch stream answered ${res.status}`);
        log(`listening: ${project} urgent feed`);
        wait = 3000;
        kick();
        say(await catchUp(s, { ...o, project }, env), "catch-up");
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          kick();
          buf += value;
          for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (!/^event: urgent$/m.test(frame)) continue;
            const data = frame.match(/^data: (.*)$/m)?.[1];
            const ev = data ? (JSON.parse(data) as { kind?: string; short_id?: string }) : {};
            if (ev.kind === "urgent")
              say(trigger(s, { issue: ev.short_id ?? null, project, dryRun: o.dryRun }), "event");
          }
        }
      } catch (e) {
        if (!o.signal?.aborted) log(`stream: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        clearTimeout(idle);
        o.signal?.removeEventListener("abort", stop);
      }
      if (o.signal?.aborted) break;
      await Bun.sleep(wait);
      wait = Math.min(60_000, wait * 2);
    }
  }
}
