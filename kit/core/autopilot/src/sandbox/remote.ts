// The RUNNER side of a contained run's gate phase on the build queue (standard `security.md` rule 13): the host lever
// `KIT_SANDBOX_GATE_REMOTE` (`*` or product ids) sends a product's gate phases (the change's gates and the base-red
// check) to a build-queue host as an isolated job instead of a local box. The job (`remote-job.ts`, from the runner's
// pinned revision) holds the box's guarantees in its own VM: no network, no credential, the tree's code as an
// unprivileged uid, only a bounded git bundle + its output + a result file come back. What comes back goes through the
// same `takeBundle` + `importWork` as a local box's. No verdict from the queue (no room, no capable host, the job's
// setup failed, a result that is not this plan's) = the caller runs the local box, or parks the run when too little
// of the phase's time is left: a gate never passes or fails on a guess.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostSetting } from "../keywords.ts";
import { safeGitEnv } from "../trust/git-guard.ts";
import type { Exec } from "../types.ts";
import { type BoxConfig, cloneAt, kitHomeBind, remoteToolsSet, worktreePinBind } from "./box.ts";
import type { JobResult, Plan } from "./remote-job.ts";

/** Less than this left of a phase after the queue gave no verdict: the run parks (`gate_queue`), no local box. */
export const GATE_FLOOR_S = 120;
/** Longest wait for the build queue to START the job before the local box takes the phase. */
export const QUEUE_WAIT_S = 600;
/** Output files of the job read back (the gate's JSON verdict is on stdout). */
const MAX_OUTPUT = 8 * 1024 * 1024;

/**
 * Whether this product's gate phases go to the build queue: "" = yes, else why not (then the local box runs them).
 * Host toolchains bound into the local box (`KIT_SANDBOX_BINDS` / `KIT_SANDBOX_ENV`) exist only on this host: such a
 * box goes only when the host also names their build-queue replacement (`KIT_SANDBOX_REMOTE_*`, `box.ts
 * remoteTools`). A runner not started from a pinned revision has no copy of its own code on the build hosts.
 */
export function remoteGateOff(
  c: Pick<BoxConfig, "binds" | "gateEnv" | "remote">,
  product: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const want = (hostSetting("KIT_SANDBOX_GATE_REMOTE", env) ?? "").split(/[\s,]+/).filter(Boolean);
  if (!want.includes("*") && !want.includes(product)) return "not enabled for this product (KIT_SANDBOX_GATE_REMOTE)";
  if (c.remote?.problem) return `the build-queue toolchain setting is refused: ${c.remote.problem}`;
  if ((c.binds.length || Object.keys(c.gateEnv ?? {}).length) && !remoteToolsSet(c.remote))
    return "the box binds host toolchains (KIT_SANDBOX_BINDS/ENV) and names no build-queue replacement (KIT_SANDBOX_REMOTE_CAPS/ENV/SETUP)";
  if (!kitHomeBind(env) || !import.meta.dir.startsWith(`${kitHomeBind(env)}/`))
    return "the runner does not run from a pinned Kit revision";
  return "";
}

export interface RemoteVerdict {
  code: number;
  stdout: string;
  stderr: string;
  /** the job's bundle in a private file of the runner ("" = no new commits) */
  bundle: string;
  job: string;
  host: string;
  secs: number;
  note: string;
}

export interface RemoteGate {
  exec: Exec;
  repoDir: string;
  worktree: string;
  baseBranch: string;
  product: string;
  runId: string;
  warmCommand: string;
  /** the phase's environment as the local box would get it (`phaseEnv`) */
  env: Record<string, string>;
  head: string;
  base: string;
  fork: string;
  depth: number;
  command: string;
  commitMessage: string | null;
  timeoutS: number;
  /** RAM to ask for, in GB (0 = the queue's default and what it learned for the label) */
  memGb: number;
  nitroCache?: boolean;
  tmpSize?: string;
  /** where the bundle is copied to (a private dir of the runner) */
  into: string;
  /** build-queue capabilities beyond `linux,root` (host KIT_SANDBOX_REMOTE_CAPS) */
  caps?: string[];
  /** the trusted toolchain setup run before the gate (host KIT_SANDBOX_REMOTE_SETUP) */
  setup?: string;
}

/** `8G` -> 8 (GB, at least 2 and at most 16; an unreadable value asks 8). */
export function memGb(v: string): number {
  const m = /^(\d+(?:\.\d+)?)([KMGT]?)$/i.exec(v.trim());
  if (!m) return 8;
  const f = { "": 1 / 1024 ** 3, K: 1 / 1024 ** 2, M: 1 / 1024, G: 1, T: 1024 }[(m[2] ?? "").toUpperCase()] ?? 1;
  return Math.min(16, Math.max(2, Math.ceil(Number(m[1]) * f)));
}

/** The job's result file checked against the plan: a verdict, or why there is none. */
export function checkResult(raw: string, plan: Pick<Plan, "nonce" | "head">): { code: number } | { none: string } {
  let r: JobResult;
  try {
    r = JSON.parse(raw) as JobResult;
  } catch {
    return { none: "the job wrote no readable result" };
  }
  if (r?.v !== 1 || r.nonce !== plan.nonce || r.head !== plan.head) return { none: "the result is not this plan's" };
  if (r.phase !== "ran" || !Number.isInteger(r.code))
    return { none: `the job's setup failed: ${String(r.error ?? "unknown").slice(0, 300)}` };
  return { code: r.code as number };
}

/** Run one gate phase as a build-queue job. A verdict, or `{ none }` (nothing ran or nothing usable came back). */
export async function remoteGate(g: RemoteGate): Promise<RemoteVerdict | { none: string; job?: string }> {
  const t0 = Date.now();
  const tmp = mkdtempSync(join(tmpdir(), "kit-boxgate-"));
  let job = "";
  try {
    const home = kitHomeBind();
    if (!home) return { none: "no pinned Kit revision" };
    const gitEnv = { ...safeGitEnv({}), GIT_TERMINAL_PROMPT: "0" };
    const git = (cwd: string, ...a: string[]) => g.exec(["git", ...a], { cwd, env: gitEnv, timeoutS: 600 });
    const deps = (await git(g.worktree, "rev-parse", "HEAD")).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(deps)) return { none: "the host worktree has no commit" };
    // the copy the job gets: head + base (as the local box's) and the dependency commit, shallow, as one bundle
    const repo = join(tmp, "repo");
    await cloneAt(g.exec, g.repoDir, repo, {
      head: g.head,
      base: g.base,
      baseBranch: g.baseBranch,
      depth: g.depth,
      timeoutS: 600,
    });
    // the dependency commit (the host worktree's: usually an ancestor of the base, so already in the copy). Fetched only
    // when missing, as deep as head and base: a shallower fetch would cut the history the gate sees
    if ((await git(repo, "cat-file", "-e", `${deps}^{commit}`)).code !== 0) {
      const extra = await g.exec(
        [
          "git",
          "-C",
          repo,
          "-c",
          "protocol.file.allow=always",
          "fetch",
          "-q",
          "--no-tags",
          "--depth",
          String(Math.max(200, g.depth)),
          `file://${g.repoDir}`,
          deps,
        ],
        { env: { ...gitEnv, GIT_CONFIG_GLOBAL: join(tmp, "gitconfig") }, timeoutS: 600 },
      );
      if (extra.code !== 0) return { none: `cannot copy the dependency commit: ${extra.stderr.trim().slice(-200)}` };
    }
    for (const [ref, sha] of [
      ["kit-head", g.head],
      ["kit-base", g.base],
      ["kit-deps", deps],
    ] as const)
      await git(repo, "update-ref", `refs/heads/${ref}`, sha);
    const input = join(tmp, "in");
    mkdirSync(input, { mode: 0o755 });
    const b = await git(
      repo,
      "bundle",
      "create",
      "-q",
      join(input, "repo.bundle"),
      "refs/heads/kit-head",
      "refs/heads/kit-base",
      "refs/heads/kit-deps",
    );
    if (b.code !== 0) return { none: `cannot bundle the copy: ${b.stderr.trim().slice(-200)}` };
    if (existsSync(join(repo, ".git", "shallow"))) copyFileSync(join(repo, ".git", "shallow"), join(input, "shallow"));
    const pin = worktreePinBind(g.worktree);
    const plan: Plan = {
      v: 1,
      nonce: randomBytes(16).toString("hex"),
      head: g.head,
      base: g.base,
      deps,
      fork: g.fork,
      baseBranch: g.baseBranch,
      depth: g.depth,
      worktree: g.worktree,
      command: g.command,
      env: g.env,
      commitMessage: g.commitMessage,
      // the job's own clock: what is left of the phase once it starts the gate (queue and install count)
      deadline: t0 + g.timeoutS * 1000 - 30_000,
      warmCommand: g.warmCommand,
      baseKit: true,
      kitHomes: [home, ...(pin ? [pin] : [])],
      ...(g.nitroCache ? { nitroCache: true } : {}),
      ...(g.tmpSize ? { tmpSize: g.tmpSize } : {}),
      ...(g.setup ? { setup: g.setup } : {}),
    };
    writeFileSync(join(input, "plan.json"), JSON.stringify(plan), { mode: 0o644 });
    // queued with its own id first (`--detach`), so a phase that runs out of time can cancel it
    const left = () => Math.floor(g.timeoutS - (Date.now() - t0) / 1000);
    const sub = await g.exec(
      [
        "build-run",
        // `root`: a host whose jobs run as root of their own VM (build-run --root would add sudo, which it lacks)
        "--cap",
        ["linux", "root", ...(g.caps ?? []).filter((c) => c !== "linux" && c !== "root")].join(","),
        // a detached job is class background by default (after every other job, one per owner): a run's gate is
        // normal work, like the change gates the queue already takes
        "--class",
        "normal",
        "--label",
        `kit-boxgate-${g.product}`,
        "--project",
        g.product,
        // RAM: learned by the queue per label (the local box's limit is a cap, not a need)
        ...(g.memGb ? ["--mem", String(g.memGb)] : []),
        "--cpus",
        "4",
        "--timeout",
        String(Math.max(60, left())),
        "--in",
        input,
        "--detach",
        "--",
        `bun ${home}/host/autopilot/src/sandbox/remote-job.ts in`,
      ],
      { cwd: tmp, timeoutS: 600 },
    );
    job = /^j[0-9a-f]{8,}$/m.exec(sub.stdout)?.[0] ?? "";
    if (sub.code !== 0 || !job) return { none: `not queued (build-run exit ${sub.code}): ${tail(sub.stderr)}` };
    const rf = join(tmp, "result.json");
    const wait = (s: number) =>
      g.exec(["build-run", "wait", job, "--no-back", "--result-file", rf], { cwd: tmp, timeoutS: Math.max(30, s) });
    // a queue that does not start the job within a third of the phase (at most QUEUE_WAIT_S) is a busy queue: the
    // local box runs it instead with the rest of the time (the host is the overflow, not the first choice)
    let w = await wait(Math.min(QUEUE_WAIT_S, Math.floor(g.timeoutS / 3)));
    if (w.code === 124 && left() > 0) {
      const st = await g.exec(["build-run", "status", job, "--json"], { cwd: tmp, timeoutS: 60 });
      let state = "";
      try {
        state = String((JSON.parse(st.stdout) as { state?: string }).state ?? "");
      } catch {}
      if (state === "queued" || state === "") {
        await g.exec(["build-run", "cancel", job], { cwd: tmp, timeoutS: 120 });
        return {
          none: `the build queue did not start the job within ${Math.min(QUEUE_WAIT_S, Math.floor(g.timeoutS / 3))} s (canceled)`,
          job,
        };
      }
      w = await wait(left());
    }
    if (w.code === 124 || left() <= 0) {
      await g.exec(["build-run", "cancel", job], { cwd: tmp, timeoutS: 120 });
      return { none: `no verdict within the phase's ${g.timeoutS} s (canceled)`, job };
    }
    let info: { host?: string; exit?: number; state?: string; reason?: string } = {};
    try {
      info = JSON.parse(readFileSync(rf, "utf8"));
    } catch {}
    if (w.code !== 0)
      return {
        none: `the job ended without running the wrapper (exit ${w.code}, ${info.state ?? "?"}: ${tail(info.reason ?? w.stderr)})`,
        job,
      };
    const outDir = join(tmp, "out");
    const get = await g.exec(["build-run", "get", job, outDir], { cwd: tmp, timeoutS: 600 });
    if (get.code !== 0) return { none: `cannot fetch the job's output (exit ${get.code})`, job };
    const res = checkResult(readSmall(join(outDir, "result.json"), 64 * 1024), plan);
    if ("none" in res) return { ...res, job };
    // the bundle: the same checks as a local box's (no link, regular, single link, capped), into a private dir
    const { takeBundle } = await import("./contained.ts");
    const bundle = takeBundle(outDir, g.into);
    return {
      code: res.code,
      stdout: readSmall(join(outDir, "stdout.txt"), MAX_OUTPUT),
      stderr: readSmall(join(outDir, "stderr.txt"), MAX_OUTPUT),
      bundle,
      job,
      host: info.host ?? "?",
      secs: Math.round((Date.now() - t0) / 1000),
      note: "",
    };
  } catch (e) {
    return { none: `the build-queue path failed: ${(e as Error).message.slice(0, 300)}`, ...(job ? { job } : {}) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const tail = (s: string) => s.trim().split("\n").slice(-2).join(" ").slice(-300);

/** A text file the job wrote, at most `max` bytes, never through a link ("" when missing or odd). */
function readSmall(path: string, max: number): string {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return "";
      const buf = Buffer.alloc(Math.min(st.size, max));
      const n = readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}
